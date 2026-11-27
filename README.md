# qwen-web-egress

Runs chat.qwen.ai API calls from inside a headless Chromium page. The page's anti-bot script signs each call, so Qwen treats it as the web chat.

The server keeps one page per account. It does not sign in or store tokens: the caller sends its own `Authorization` header.

## Run

```sh
docker run -p 8790:8790 ghcr.io/theslopmachine/qwen-web-egress:latest
```

The browser goes out through `HTTPS_PROXY` when it is set. The proxy URL may carry credentials.

## API

`POST /fetch` with a JSON body:

| Field | Meaning |
|---|---|
| `account` | Key of the page to use. Each account gets its own page and cookies. |
| `method` | HTTP method. |
| `path` | Path on chat.qwen.ai. It must start with `/api/`. |
| `headers` | Request headers, such as `authorization` and `content-type`. |
| `body` | Request body as a string. |
| `detach` | `true` answers `202` at once and runs the call in the background. |

The answer carries the status, content type and body of chat.qwen.ai, streamed as it arrives. A failure of the server itself answers with the `x-egress-error` header and `{"error": {"code", "message"}}`:

| Code | Status | Meaning |
|---|---|---|
| `risk_challenge` | 429 | The page shows a captcha. The next call opens a fresh page. |
| `timeout` | 504 | chat.qwen.ai sent no response headers in 45 seconds. |
| `page_unavailable` | 503 | chat.qwen.ai did not load. |
| `fetch_failed`, `page_failed` | 502 | The fetch or the page broke. |
| `bad_request` | 400 | The request body is wrong. |

`GET /health` answers `200` once the browser runs.

## Release

Push a `v*` tag. The workflow publishes `ghcr.io/<owner>/qwen-web-egress:<tag>` for amd64 and arm64 and writes the digest to the run summary.
