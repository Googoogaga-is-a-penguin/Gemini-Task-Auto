# Gemini Task Guardian

A local **Playwright** automation tool with a built-in **Web Dashboard** (`http://127.0.0.1:8765`) and **Live DOM Inspector**. It monitors your `gemini.google.com` session list for tasks waiting on an **Allow** confirmation, switches to the session automatically, and either:

1. **AI Safety Review & Steering (`mode: "review"`, default)** — Sends the pending confirmation card and recent conversation context to an LLM reviewer API first to judge whether the operation is genuinely safe, then:
   - **`approve`**: clicks **Allow** so Gemini continues uninterrupted (subject to `max_auto_approve_risk`),
   - **`steer`**: cancels the risky action and sends a steering prompt into the Gemini chat input to redirect the task safely, or
   - **`reject`**: leaves the action unapproved for human review (also the fail-safe default on any API error).
2. **Direct Auto-Allow (`mode: "direct"`)** — Automatically clicks **Allow** on pending confirmations without making an LLM API call.

## Local Web Dashboard

Launch the local dashboard after signing in:

```bash
gemini-guardian web
# Open http://127.0.0.1:8765
```

Dashboard tabs:
- **Overview & Sessions**: Start/Pause the watcher, trigger an immediate poll, view discovered Gemini sessions (with attention badges) and jump to any session, inspect any pending confirmation card + AI verdict, or manually Approve / Cancel / Send a Steering Prompt.
- **Live DOM Inspector**: Captures real sidebar links, visible buttons (regular DOM + Shadow DOM), `data-test-id` / `aria-label` attributes, sibling buttons, and composer elements from your open Gemini tab so you can calibrate exact selectors if Google updates the UI.
- **Settings & Selectors**: Switch between `opencode_go` and `openai_compatible`, change models/URLs, edit custom safety rules, and save calibrated CSS selectors directly to `config.yaml`.
- **Audit Log**: Live view of every recorded decision from `logs/audit.jsonl`.

## Supported LLM API Providers

### 1. OpenCode Go Subscription (`provider: "opencode_go"`)
Uses your [OpenCode Go](https://opencode.ai/console/go) subscription key via OpenCode's OpenAI-compatible Chat Completions endpoint (`https://opencode.ai/zen/go/v1/chat/completions`), automatically sending a stable `x-opencode-session` header and normalizing bare model IDs (`kimi-k2.7-code`, `kimi-k2.6`, `deepseek-v4-pro`, `glm-5`, `minimax-m3`).

```yaml
llm:
  provider: "opencode_go"
  opencode_go:
    api_key: "${OPENCODE_GO_API_KEY}"   # Get from https://opencode.ai/auth
    base_url: "https://opencode.ai/zen/go/v1"
    model: "kimi-k2.7-code"
    session_id: "gemini-task-guardian-v1"
```

### 2. User-Provided OpenAI Chat Completions API (`provider: "openai_compatible"`)
Works with OpenAI or any OpenAI-compatible Chat Completions provider (OpenRouter, DeepSeek, Ollama, vLLM, etc.).

```yaml
llm:
  provider: "openai_compatible"
  openai_compatible:
    api_key: "${OPENAI_API_KEY}"
    base_url: "https://api.openai.com/v1"
    model: "gpt-4o-mini"
```

## Quick Start

```bash
python -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -e .
playwright install chromium

# 1. Generate config.yaml and .env
gemini-guardian init

# 2. Add OPENCODE_GO_API_KEY or OPENAI_API_KEY to .env, then test your API
gemini-guardian test-api

# 3. Sign in to gemini.google.com once (saves persistent profile)
gemini-guardian login

# 4. Launch the local Web Dashboard (or run CLI-only with `gemini-guardian run`)
gemini-guardian web
```

You can also attach to an existing Chrome browser launched with `--remote-debugging-port=9222`:

```bash
gemini-guardian web --cdp-url http://127.0.0.1:9222
```

## Calibrating Selectors Against Your Live Gemini DOM

If Gemini changes its DOM or uses different labels/badges in your locale:
1. Open the **Live DOM Inspector** tab in `http://127.0.0.1:8765` (or run `gemini-guardian inspect` in the terminal) while a Gemini task or confirmation card is open.
2. Copy the real `data-test-id` / CSS selector for the sidebar items, attention badges, or Allow/Cancel buttons into the **Settings & Selectors** tab (or `selectors:` in `config.yaml`).
3. Exact selectors in `selectors.allow_buttons` are always evaluated **before** label heuristics.

## Running Tests

```bash
PYTHONPATH=src python -m unittest discover -s tests -v
```

## License

[MIT](LICENSE)
