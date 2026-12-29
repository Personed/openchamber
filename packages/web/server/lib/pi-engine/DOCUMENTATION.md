# Pi Engine (`packages/web/server/lib/pi-engine`)

In-process agent runtime backed by `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, and `@earendil-works/pi-agent-core`. Exposes an ephemeral loopback HTTP and SSE surface compatible with `@opencode/client` and `@opencode/schema` so shared UI components and server features operate without spawning an external OpenCode binary.

## Architecture

- `contracts.ts` — wire-compatible ID generation (`nextEngineId`), directory/location resolution (`buildLocationInfo`), and `SessionRecord` serialization (`toWireSessionInfo`).
- `opencode-provider.ts` — wraps `@earendil-works/pi-ai`'s `opencode` provider so OpenCode Zen zero-cost free models resolve with `"public"` without requiring `OPENCODE_API_KEY`, while gating paid OpenCode models on an explicit API key or credential.
- `events.ts` — `PiEventHub` subscribing to Pi `AgentSession` events (`message_update`, `tool_execution_*`, `compaction_end`, `agent_settled`) and translating them into `@opencode/client` SSE wire events (`server.connected` greeting, monotonic `durable.seq`, `bash` -> `shell`, `find` -> `glob`).
- `models-and-auth.ts` — `PiModelsAndAuthRuntime` wrapping `ModelRuntime` and `AuthStorage` for `/api/provider*`, `/api/model*`, `/api/integration*`, `/api/credential*`, `/api/experimental/generate/text`, and `/api/experimental/generate/decisions`. Anonymous free OpenCode models carry `settings: { apiKey: "public" }` so `small-model` filtering continues to skip unauthenticated Zen slots while primary chat sessions can select and run free models immediately.
- `session-projection.ts` — projects Pi `SessionEntry[]` and `PiBlobStore` binary attachments into paginated `SessionMessageInfo` lists.
- `permissions-and-forms.ts` — `PiPermissionsAndForms` providing a Pi `ExtensionFactory` that enforces saved and session permission rules on `tool_call`, exposes an interactive `question` tool bridged to `/api/session/:id/form`, and registers custom OpenChamber server tools.
- `session-runtime.ts` — `PiSessionRuntime` managing persistent `.jsonl` Pi transcripts, session lifecycle (`create`, `fork`, `move`, `revert`, `compact`, `interrupt`, `shell`, `prompt`, `inbox`), git diffs, and failure failover hooks.
- `resources.ts` — workspace endpoints (`/api/agent*`, `/api/skill*`, `/api/command`, `/api/config*`, `/api/mcp*`, `/api/fs/*`, `/api/vcs*`, `/api/shell*`, `/api/location*`, `/api/project*`).
- `server.ts` — `startPiEngineServer` composing the Express router on `127.0.0.1:0`.
