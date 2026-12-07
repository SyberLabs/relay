# ChatGPT with Relay

Use your existing assistant to prepare wording, then return it to Relay's review record. These integrations do not accept drafts or send applications.

ChatGPT computer use can also work directly in a signed-in Relay tab. See [saved progress and recovery](PROGRESS.md) for the shared browser controls and optional page tools, including progress-only updates that preserve accepted wording. Actual tool support must be checked in the chosen assistant/browser; the local CLI is not a production connection.

## Prompt and file handoff

1. Select a job in Relay and open **Prepare this job for an assistant**.
2. Enter facts you have confirmed in **Facts to share for this draft**. This separate, unsaved text box does not select from your saved ledger. Choose **Prepare for ChatGPT**.
3. Review the downloaded prompt, then paste its contents or attach it to your chosen assistant. It contains only the selected job, visible draft and supplied facts.
4. Save the assistant's JSON response as `relay-result.json` (without Markdown fences), then choose **Load research or draft** in Relay.
5. Review the wording and facts. Save it or explicitly accept it in Relay. If the job changed, prepare a fresh handoff.

This is an explicit prompt/file integration, not a ChatGPT app installation, account connection, background sync or hosted MCP endpoint. It needs no API key in Relay. Your chosen assistant's account and data settings apply when you share the prompt. Loading checks draft format, job identity and version, not citations or factual accuracy. Workspace saves do not run the separate agent draft-log citation check. Check every claim before accepting exact text.

The equivalent local command is:

```sh
node integrations/relay.mjs chatgpt-prompt private-data/packet.json private-data/chatgpt-prompt.md
```

If your assistant returns plain text instead of JSON, save the text, then package it with the original packet:

```sh
node integrations/relay.mjs chatgpt-draft private-data/packet.json private-data/draft.txt private-data/chatgpt-result.json
```

The provider label records the selected workflow; it is not cryptographic proof of authorship.

## Verification

`node --test tests/assistant.test.mjs` covers prompt selection, output validation, job/version binding and overwrite refusal. The ChatGPT browser handoff has not been exercised in a signed-in browser. See the [release verification record](../docs/OPENAI-RELEASE.md).

A future [hosted ChatGPT plugin](https://developers.openai.com/apps-sdk/build/mcp-server/) would additionally need a deployed endpoint and authenticated, authorized access to Relay; this release does not provide one.

## Optional Relay-funded Agents API runtime

Relay can create an OpenAI Agents API session bound to the signed-in owner and a job (`/api/agents`, #183). That path is **off** unless `RELAY_AGENTS=live` with `RELAY_AGENTS_LIVE=1` and a Worker secret `OPENAI_API_KEY`. (The scripted `RELAY_AGENTS=memory` mode was removed in December 2026; tests inject the scripted runtime from `tests/fixtures/scripted-agent-runtime.ts`.) Live uses `environment.type: none` (no hosted sandbox, no `stream: true`, no webhooks). After create or `agent.session.input.tool_result`, Relay GETs the session until it is parked or terminal. `environment_connection` is refused. OpenAI currently stores session state in the United States and does not support Zero Data Retention. The agent may only call `relay_read_job`, `relay_request_answer`, `relay_prepare_application`, and `relay_record_progress`. It cannot verify facts, accept drafts, authorize send, or `begin`. Human Accept and the browser operative remain the send path. This is not the ChatGPT file handoff above and is not claimed in public copy until live is actually enabled.
