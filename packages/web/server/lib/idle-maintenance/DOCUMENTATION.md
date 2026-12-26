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

The 40% floor and both retention checks use actual usage. Once eligible, add
the growth since the previous successful turn to choose the wait, capped at
15 percentage points. Only the last eight records are considered. Missing usage,
a compaction, or an agent, model or credential switch cancels the projection.
Cache lifetime plus the margin remains a minimum. When both switches apply, learning gets the original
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
cite one of its own body lines. Every fact, even a single one, must match
a complete user line. Partial quotes can reverse a negation.
Filter repeated lines within the same scope and memory type, even under other
titles. A matching title or near duplicate still blocks insertion. When a proposal
repeats a fact and adds another under the same title, the server can append the
new line to its own unchanged project entry from this session. The journal must
still have a matching fingerprint. Global suggestions require approval in History
and can only create a new entry.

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
The 2.12.2 writer strips unknown fields on rollback. Context measurements and
undo metadata therefore live separately in `idle-maintenance-details.json`.
Commit details before the journal. Its list of run IDs is authoritative, so
an interrupted write cannot create an attempt or resurrect an evicted one.
Undo checks the latest fingerprint. It removes a new entry or restores only the
previous length and timestamp of a consolidated entry. Older history without a
fingerprint retains its original undo checks and cannot authorize consolidation.
Compact summaries follow OpenCode's native history semantics.

### Observed context reduction

A completed compaction carries the context before the request, the model limit
and the observed growth. The compactor's own usage measures the summary call.
Instead, match the first subsequent step by session, provider, model and step ID.
Its input plus cache reads and writes includes the new prompt. The history shows
the signed sum of before minus after for measured completions in the visible
journal. This is a change in context size, independent of billing. Unknown readings
stay blank, including after interruption or a server restart. Observation keeps
at most 48 pending samples in memory and adds no provider calls or polling.

Run `bun x vitest run server/lib/idle-maintenance` from `packages/web`.
