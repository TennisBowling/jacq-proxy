# jacq-proxy

An OpenAI-compatible proxy server for the Relace Jacq agent gateway. It exposes both `/v1/responses` (OpenAI Responses API) and `/v1/chat/completions` (Chat Completions API) backed by `wss://jacq.relace.run/ws` and `https://jacq.relace.run`.

## Features

- **OpenAI `/v1/responses` and `/v1/chat/completions`**: Works as a drop-in backend for Cursor, Cline, Open WebUI, LiteLLM, or the standard OpenAI SDKs.
- **Stateful Conversation Continuation**: Uses message prefix matching to continue existing Jacq tasks instead of creating redundant threads on every turn.
- **Custom Tool Pass-Through**: Translates OpenAI function definitions to Jacq tools (`client.register`), catches remote tool calls from the agent, and routes results back into the agent loop.
- **Reasoning Controls**: Translates `reasoning_effort` (`low`, `medium`, `high`) to Jacq's backend thinking configuration.
- **Official Client Fingerprinting**: Sends official client headers (`X-Jacq-Client-Version`, `X-Jacq-Desktop-Scheme`, etc.).

## Setup

```bash
git clone https://github.com/tennisbowling/jacq-proxy.git
cd jacq-proxy
npm install
```

## Windows login (no Jacq app needed)

The proxy implements Jacq’s browser PKCE flow itself. It supports native Windows, PowerShell, and WSL; no macOS/Linux Jacq install and no administrator access are required.

```powershell
npm install
npm run login
npm start
```

`npm run login` temporarily registers a per-user `jacq://` callback handler under `HKCU` (including when launched from WSL), opens the Relace sign-in page, exchanges the authorization code using the current official Jacq client version, validates the session, then restores the previous protocol handler. The token is encrypted with Windows DPAPI for the current user.

If protocol registration is blocked by policy, use `npm run login -- --manual` and paste the final `jacq://callback?...` URL back into the terminal.

## Running

```bash
# Option 1: Using environment variables
export JACQ_API_KEY="rlc-YOUR_KEY" # Optional if already logged into ~/.jacq/config.json
node index.mjs

# Option 2: Custom port
PORT=8000 node index.mjs
```

## Endpoints

- `POST /v1/responses` - OpenAI Responses API (streaming & non-streaming)
- `POST /v1/chat/completions` - OpenAI Chat Completions API (streaming & non-streaming)
- `GET /v1/models` - Lists available models from Jacq
- `GET /v1/usage` - Inspects account usage and remaining quota

## Quick Example (Python)

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:8000/v1",
    api_key="rlc-YOUR_KEY",
)

response = client.chat.completions.create(
    model="claude-3-7-sonnet",
    messages=[
        {"role": "user", "content": "Explain raft consensus in two sentences."}
    ],
    extra_body={"reasoning_effort": "high"},
    stream=True,
)

for chunk in response:
    if chunk.choices and chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="")
```
