'use strict';

// chat.qwen.ai answers API calls from its own page: the page's anti-bot
// script signs every fetch. This server keeps one headless Chromium page per
// account on chat.qwen.ai and runs each API call as a fetch inside that
// page, streaming the answer back. See README.md for the HTTP API.

const http = require('http');
const { chromium } = require('playwright-core');

const PORT = Number(process.env.PORT || 8790);
const BASE = 'https://chat.qwen.ai';
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
// The page needs this long to load and arm its anti-bot script.
const PAGE_READY_TIMEOUT_MS = 90000;
// A fetch without response headers after this long is stuck: the page shows
// a challenge or upstream hangs.
const HEAD_TIMEOUT_MS = 45000;
// Sessions unused this long close and free their memory.
const SESSION_IDLE_MS = 30 * 60 * 1000;
// The anti-bot slider lives in a frame from the punish URL or in the page.
const CHALLENGE_URL_PATTERN = /punish|captcha|_____tmd_____/i;
const CHALLENGE_TEXT_PATTERN = /slide to verify|drag the slider|滑动|验证/i;

const log = (level, message, fields) =>
  process.stdout.write(JSON.stringify({ time: new Date().toISOString(), level, message, ...fields }) + '\n');

// Reports whether the page shows a challenge, with what the page shows.
async function inspectChallenge(page) {
  const frames = page.frames().map((frame) => frame.url());
  const text = await page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
  const challenged = frames.some((url) => CHALLENGE_URL_PATTERN.test(url)) || CHALLENGE_TEXT_PATTERN.test(text);
  return { challenged, frames: frames.slice(0, 8), text: text.replace(/\s+/g, ' ').slice(0, 300) };
}

// HTTPS_PROXY may carry credentials, which Chromium takes as separate fields.
function environmentProxy() {
  const value = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (!value) return undefined;
  const url = new URL(value);
  return {
    server: url.protocol + '//' + url.host,
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
}

let browserPromise = null;

function launchBrowser() {
  if (browserPromise) return browserPromise;
  const proxy = environmentProxy();
  browserPromise = chromium
    .launch({
      headless: true,
      proxy,
      args: ['--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage'],
    })
    .then(
      (browser) => {
        browser.on('disconnected', () => {
          log('warn', 'browser disconnected', {});
          browserPromise = null;
          sessions.clear();
        });
        log('info', 'browser started', { proxy: Boolean(proxy) });
        return browser;
      },
      (error) => {
        browserPromise = null;
        throw error;
      },
    );
  return browserPromise;
}

// account -> {ready: Promise<session>, session, lastUsed}
// session = {context, page, streams, retired}
const sessions = new Map();

async function openSession(account) {
  const browser = await launchBrowser();
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1366, height: 900 } });
  try {
    const streams = new Map();
    await context.exposeBinding('__egressEvent', (_source, id, kind, value) => {
      const handler = streams.get(id);
      if (handler) handler(kind, value);
    });
    const page = await context.newPage();
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT_MS });
    await page.waitForFunction(() => Boolean(window.__baxia__ && window.AWSC), null, { timeout: PAGE_READY_TIMEOUT_MS });
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    log('info', 'session opened', { account_hash: hashOf(account) });
    return { context, page, streams, retired: false };
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

function session(account) {
  let entry = sessions.get(account);
  if (!entry) {
    entry = { ready: openSession(account), lastUsed: Date.now(), session: null };
    sessions.set(account, entry);
    entry.ready.then(
      (opened) => { entry.session = opened; },
      () => { if (sessions.get(account) === entry) sessions.delete(account); },
    );
  }
  entry.lastUsed = Date.now();
  return entry.ready;
}

function closeIfDrained(current) {
  if (!current.retired || current.streams.size > 0) return;
  current.context.close().catch((error) => log('warn', 'session close failed', { error: String(error && error.message) }));
}

// Takes a session out of use: the next call opens a fresh page. Calls still
// running on it finish first, then its context closes.
function retireSession(account, current, reason) {
  const entry = sessions.get(account);
  if (entry && entry.session === current) sessions.delete(account);
  if (current.retired) return;
  current.retired = true;
  log('info', 'session retired', { account_hash: hashOf(account), reason, running: current.streams.size });
  closeIfDrained(current);
}

// Logs name accounts by a short hash, never by the account itself.
function hashOf(text) {
  let hash = 0;
  for (const character of String(text)) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return hash.toString(16);
}

setInterval(() => {
  const now = Date.now();
  for (const [account, entry] of sessions) {
    if (entry.session && now - entry.lastUsed > SESSION_IDLE_MS) retireSession(account, entry.session, 'idle');
  }
}, 60000).unref();

// Runs inside the page. Events go back through the exposed binding.
async function fetchInPage({ id, request }) {
  const controller = new AbortController();
  window.__egressControllers = window.__egressControllers || {};
  window.__egressControllers[id] = controller;
  try {
    const response = await fetch(request.path, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      credentials: 'include',
      signal: controller.signal,
    });
    await window.__egressEvent(id, 'head', { status: response.status, contentType: response.headers.get('content-type') || '' });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await window.__egressEvent(id, 'chunk', decoder.decode(value, { stream: true }));
    }
    const tail = decoder.decode();
    if (tail) await window.__egressEvent(id, 'chunk', tail);
    await window.__egressEvent(id, 'end', null);
  } catch (error) {
    await window.__egressEvent(id, 'error', String((error && error.message) || error));
  } finally {
    delete window.__egressControllers[id];
  }
}

function sendError(response, status, code, message) {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const body = JSON.stringify({ error: { code, message } });
  response.writeHead(status, { 'content-type': 'application/json', 'x-egress-error': code });
  response.end(body);
}

// Stands in for the HTTP response of a detached call: only a failure logs.
function detachedResponse(account, path) {
  return {
    headersSent: false,
    writeHead(status) {
      this.headersSent = true;
      if (status >= 400) log('warn', 'detached fetch failed', { account_hash: hashOf(account), path, status });
    },
    write() {},
    end() {},
    destroy() {},
    on() {},
  };
}

let nextId = 0;

async function handleFetch(response, input) {
  const account = typeof input.account === 'string' ? input.account : '';
  const path = typeof input.path === 'string' ? input.path : '';
  if (account === '' || !path.startsWith('/api/')) {
    sendError(response, 400, 'bad_request', 'account and an /api/ path are required');
    return;
  }
  if (input.detach === true) {
    response.writeHead(202, { 'content-type': 'application/json' });
    response.end('{"status":"accepted"}');
    response = detachedResponse(account, path);
  }
  let current;
  try {
    current = await session(account);
  } catch (error) {
    log('error', 'session failed', { account_hash: hashOf(account), error: String(error && error.message) });
    sendError(response, 503, 'page_unavailable', 'chat.qwen.ai did not load: ' + String(error && error.message));
    return;
  }
  const id = 'r' + ++nextId;
  let finished = false;
  let headReceived = false;
  const abort = () => current.page.evaluate((target) => {
    const controller = window.__egressControllers && window.__egressControllers[target];
    if (controller) controller.abort();
  }, id).catch(() => {});
  const finish = () => {
    finished = true;
    clearTimeout(headTimer);
    current.streams.delete(id);
    closeIfDrained(current);
  };
  // A stuck page is not reused: the next call opens a fresh one.
  const headTimer = setTimeout(async () => {
    if (headReceived || finished) return;
    finished = true;
    const inspection = await inspectChallenge(current.page);
    log('warn', 'fetch stuck', { account_hash: hashOf(account), path, ...inspection });
    await abort();
    retireSession(account, current, inspection.challenged ? 'challenge' : 'stuck');
    finish();
    if (inspection.challenged) {
      sendError(response, 429, 'risk_challenge', 'chat.qwen.ai asked for a captcha');
    } else {
      sendError(response, 504, 'timeout', 'chat.qwen.ai sent no response headers');
    }
  }, HEAD_TIMEOUT_MS);

  current.streams.set(id, (kind, value) => {
    if (finished) return;
    if (kind === 'head') {
      headReceived = true;
      clearTimeout(headTimer);
      const headers = { 'x-egress': 'page' };
      if (value.contentType) headers['content-type'] = value.contentType;
      response.writeHead(value.status, headers);
    } else if (kind === 'chunk') {
      response.write(value);
    } else if (kind === 'end') {
      finish();
      response.end();
    } else if (kind === 'error') {
      finish();
      sendError(response, 502, 'fetch_failed', value);
    }
  });
  // A client that closes the connection early stops the fetch.
  response.on('close', () => {
    if (!finished) {
      abort();
      finish();
    }
  });
  const pageRequest = {
    method: typeof input.method === 'string' ? input.method : 'GET',
    path,
    headers: input.headers && typeof input.headers === 'object' ? input.headers : {},
    body: typeof input.body === 'string' ? input.body : undefined,
  };
  current.page.evaluate(fetchInPage, { id, request: pageRequest }).catch((error) => {
    if (finished) return;
    log('warn', 'page evaluate failed', { error: String(error && error.message) });
    retireSession(account, current, 'page_failed');
    finish();
    sendError(response, 502, 'page_failed', String(error && error.message));
  });
}

const server = http.createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    launchBrowser().then(
      () => { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"status":"ok"}'); },
      (error) => sendError(response, 503, 'browser_unavailable', String(error && error.message)),
    );
    return;
  }
  if (request.method !== 'POST' || request.url !== '/fetch') {
    sendError(response, 404, 'not_found', 'unknown route');
    return;
  }
  const parts = [];
  let size = 0;
  request.on('data', (part) => {
    size += part.length;
    if (size > MAX_REQUEST_BYTES) {
      sendError(response, 413, 'too_large', 'request body too large');
      request.destroy();
      return;
    }
    parts.push(part);
  });
  request.on('end', () => {
    if (response.headersSent) return;
    let input;
    try {
      input = JSON.parse(Buffer.concat(parts).toString('utf8'));
    } catch (error) {
      sendError(response, 400, 'bad_request', 'body is not JSON');
      return;
    }
    handleFetch(response, input).catch((error) => {
      log('error', 'fetch handler failed', { error: String(error && error.message) });
      sendError(response, 500, 'internal', String(error && error.message));
    });
  });
});

server.listen(PORT, '0.0.0.0', () => log('info', 'listening', { port: PORT }));
launchBrowser().catch((error) => log('error', 'browser failed to start', { error: String(error && error.message) }));

const shutdown = async () => {
  server.close();
  if (browserPromise) await browserPromise.then((browser) => browser.close()).catch(() => {});
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
