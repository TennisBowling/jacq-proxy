# jacq-proxy

An OpenAI- and OpenRouter-compatible HTTP proxy for the Relace Jacq agent gateway.

It supports the OpenAI Responses and Chat Completions APIs in its default mode. Start it with `--openrouter` when a client expects OpenRouter's Chat Completions request, response, streaming, error, reasoning, and usage shapes.

## Features

- **Two compatibility modes**: the existing OpenAI-compatible behavior remains the default, while `--openrouter` switches `/v1/chat/completions` to OpenRouter semantics.
- **OpenRouter model discovery in every mode**: `/v1/models` and `/models` always return the current `data`, `total_count`, and `links` envelope with OpenRouter-style model records.
- **Stateful continuation**: exact message-prefix matching reuses the same Jacq task instead of rebuilding a conversation for every turn.
- **Reasoning controls**: accepts `reasoning_effort`, `reasoning.effort`, token budgets, `enabled`, `exclude`, `include_reasoning`, and supported pro-thinking controls.
- **Reasoning round trips**: preserves `reasoning`, `reasoning_content`, and ordered `reasoning_details` when assistant messages are sent back on later turns.
- **Detailed usage**: returns OpenRouter-style cache, reasoning-token, BYOK, and upstream-cost accounting.
- **Function tools**: converts requested external functions to OpenRouter `tool_calls` and accepts matching tool-result messages on the next turn.
- **Current Jacq transport**: creates tasks over HTTP and streams their per-task WebSocket feeds using the current desktop client fingerprint.

## Setup

```bash
git clone https://github.com/tennisbowling/jacq-proxy.git
cd jacq-proxy
npm install
```

## Authentication

The proxy forwards the request's bearer token to Jacq. You can instead set `JACQ_API_KEY`, or log in once and let the proxy read the stored credential:

```bash
npm run login
```

The command prints an approval URL that you can open in any browser, including when the proxy is running on a remote server. After approving, paste the final `jacq://callback?code=...` target—or just its authorization code—back into the terminal. It also accepts a URL-encoded callback, copied JSON containing `code`, or text containing the callback.

Relace currently requires the `jacq://` callback and does not expose a polling or localhost device-login flow. The original `https://app.relace.ai/auth/device?...` approval-page URL is therefore not the result to paste. If the browser offers to open Jacq, copy that link/target instead; it contains the one-time code.

To open the printed URL automatically while keeping the copy/paste flow, run `npm run login -- --browser`. For local debugging only, `npm run login -- --native` temporarily registers a native callback helper and captures the redirect automatically on macOS, native Windows, PowerShell, and WSL.

The command exchanges and validates the one-time code. Credentials are stored in macOS Keychain or encrypted with Windows DPAPI for the current OS user.

## Running

Default OpenAI-compatible mode:

```bash
npm start
```

OpenRouter Chat Completions mode:

```bash
npm run start:openrouter
# equivalent: node index.mjs --openrouter
```

The default port is `8000`. Override it with `PORT`, for example:

```bash
PORT=9000 npm run start:openrouter
```

## Endpoints

- `POST /v1/chat/completions` — OpenAI style by default; OpenRouter style with `--openrouter`
- `POST /v1/responses` — OpenAI Responses API in both modes
- `GET /v1/models` and `GET /models` — OpenRouter model-list format in both modes
- `GET /v1/usage` — Jacq account usage and remaining quota

## OpenRouter example

Both reasoning spellings are accepted. The nested form is shown here:

```bash
curl http://localhost:8000/v1/chat/completions \
  -H "Authorization: Bearer $JACQ_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "Explain Raft in two sentences."}],
    "reasoning": {"effort": "high"},
    "stream": false
  }'
```

The shorthand is equivalent:

```json
{"reasoning_effort":"high"}
```

When continuing a reasoning response, send the assistant message back unchanged—including `reasoning_details`—before the next user or tool message. The proxy uses it for exact history matching and preserves the ordered details during replay:

```json
{
  "messages": [
    {"role": "user", "content": "What is 19 + 23?"},
    {
      "role": "assistant",
      "content": "42",
      "reasoning": "...",
      "reasoning_details": [{"type": "reasoning.text", "text": "...", "index": 0}]
    },
    {"role": "user", "content": "Check that result."}
  ]
}
```

Jacq retains hidden reasoning inside a reused task. Its current task feed does not always expose the plaintext reasoning itself; in that case the response contains `reasoning: null`, while `usage.completion_tokens_details.reasoning_tokens` still reports the hidden-token count. Use `reasoning.exclude: true` to omit reasoning fields explicitly.

Reasoning effort is translated to Jacq's `model_selection.thinking` settings for concrete models. Jacq's literal `auto` selection does not accept a thinking override, so auto-selected requests use the chosen model's server-side reasoning default.

## Tests

```bash
npm test
```
