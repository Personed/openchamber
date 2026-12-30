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
- `markdown-resources.ts` — markdown frontmatter parsing and resource file collection for agents, commands, and skills.
- `mcp-probe.ts` — MCP server config collection and stdio/HTTP probing for `/api/mcp` and `/api/experimental/mcp/:name/(connect|disconnect)`.
- `file-watch.ts` — `PiFileWatchRuntime` handling `/api/experimental/file/(watch|unwatch)` and emitting `filesystem.changed` events.
- `shell-jobs.ts` — `ShellJobsRuntime` managing foreground/background shell jobs, `/api/shell*`, and `/api/experimental/job*`.
- `snapshots.ts` — git-tree snapshot capture, diffing, and file restoration for turn diffs and `commitRevert`.
- `execute-tool.ts` — `runExecuteScript` implementing the `execute` code-mode tool with `tools.*` and `tools.opencode.worktree_list`.
- `patch-tool.ts` — `patch` tool applying unified/context patches inside the session workspace.
- `subagent-tool.ts` — `subagent` tool spawning child Pi sessions and streaming progress.
- `webfetch-tool.ts` — `webfetch` tool fetching an http(s) URL as markdown (default), plain text, or raw HTML, with timeout and response-size caps; permission rules gate it by URL through `permissions-and-forms.ts`.
- `server.ts` — `startPiEngineServer` composing the Express router on `127.0.0.1:0`.

## OpenCode 2 wire compatibility

- `/api/info` reports `version: 2.6.6` (`PI_COMPAT_OPENCODE_VERSION`) so the UI enables its OpenCode 2 paths; the real Pi version is in `piVersion`.
- Prompts are sent to the model as typed. Session instructions reach the system prompt through the `before_agent_start` extension hook, and the session id reaches the provider as `x-opencode-session-id` through `before_provider_headers`. Text attachments are appended to the prompt text.
- Every prompt emits `session.inbox.enqueued`, and `session.inbox.delivered` when it starts or steers. The user bubble comes from the delivered event. User and assistant metadata are persisted as `openchamber-user-meta` and `openchamber-assistant-meta` entries and replayed by the projection.
- Compaction start, end and failure share one event id so the UI shows a single compaction message.
- Permission rules from `permission` in the config layers and `OPENCODE_CONFIG_CONTENT` are applied before session and saved rules.
