# Idle maintenance

Settings → Sessions has two opt-in switches for a managed OpenCode server. Both
start off. The server watches completed turns even if no browser is connected.
Closing the server cancels the timers. VS Code has a different server.

- **Learn from recent chats** requires the Memory tool in General. After 30 quiet
  minutes it asks the conversation provider for one durable fact, preference or
  reference. The optional memory model in General applies when it belongs to
  that provider. Otherwise the last answer's model is used. There is no provider
  fallback or tool access. The daily organizer in `../agent-memory` still has
  its own switch, schedule and undo.
- **Compact idle sessions** asks OpenCode for a quiet native compaction. It
  respects the project's automatic compaction setting, recent context allowance,
  cache lifetime plus 30 seconds, and session warming. The last completed
  assistant step supplies the usage, including cache reads and writes. A missing
  window or model mismatch cancels the attempt. Leads retain their own policy.

| Window in use | Earliest idle time |
| --- | --- |
| Below 40% | Never |
| 40% to below 60% | 2 hours, only if usage is at least twice the retained tokens |
| 60% to below 75% | 30 minutes |
| 75% to below 85% | 10 minutes |
| 85% or more | 2 minutes |

These are minimum waits. When both switches apply, learning gets the original
turn first, so the combined pass waits at least 30 minutes. Compaction always
requires more tokens in use than OpenCode keeps verbatim.

## Scheduling and interruption

`composition.ts` connects the local event stream and the existing activity,
trust, project, sync and archive services. One timer serves at most 128 recent
session IDs. No historical scan runs on startup. Disconnects and changes to
maintenance settings discard pending timers. An active session, permission,
form, background job, queue, workflow, goal or scheduled task defers work.
Failed reads skip work. New activity cancels generation. Recheck the source
turn, archive overlay, inbox, running shells, trust, model and account before
committing a result. Credential changes clear the timers. If the answer has
a credential ID it must still be active. The project compaction rules are
checked again inside the archive queue.

The two tasks and daily organizer share one slot. After OpenCode accepts a
compaction, the server waits for matching start and finish events. Admission
alone is recorded as queued. A missing outcome becomes unknown after 30 minutes.
A new user turn never triggers a session-wide abort.

## Data and recovery

Only configured projects qualify for learning. The extractor considers up to
64 recent records and 12,000 characters of conversation text since the last
pass. A provider, account or model switch stops the scan. It skips attachments,
synthetic messages, tool output and reasoning.
Credential and injection filters are best effort. Excerpts can contain private
project information and are sent to the session provider. A prediction must
cite an exact user phrase. A matching existing title or near duplicate wins
over the proposed memory. Global suggestions wait for approval in History.

The local `idle-maintenance.json` journal holds up to 48 attempts, source
session and turn IDs, status, target and pending global proposals. It stores
no transcript. A durable intent records the target before save or undo. After
interruption, the next read reconciles the entry ID with the memory store.
The shared rolling 24-hour allowance defaults to 6 attempts,
adjustable from 1 to 24. Reservation precedes provider work, so failures and
empty results consume an attempt. The allowance survives a restart. A corrupt
journal blocks new runs. The daily organizer has a separate budget.

`GET /api/idle-maintenance` lists recent activity. A JSON POST to
`/api/idle-maintenance/:id/:action` accepts `approve`, `dismiss` or `undo`.
Undo removes only the entry created by that run if it is still unchanged.
Compact summaries follow OpenCode's native history semantics.

Run `bun x vitest run server/lib/idle-maintenance` from `packages/web`.
