# GitHub App managed agent autonomy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax.

**Goal:** Engineer a managed, per-project autonomous GitHub development flow without blanket approval or publishing on protected branches.

**Architecture:** Extend explicit App grant profiles; add owner-controlled project policy; expose operation-only Git transport and narrow PR/issue/CI API; add real server-side agent entry; surface opt-in and limitations in Settings. The old read-only App path remains.

**Tech Stack:** TypeScript, Express, Zod, React, Bun/Vitest, existing managed Git and agent control runtime, GitHub REST API.

**Spec:** docs/superpowers/specs/2026-12-25-github-agent-autonomy-design.md

## Global constraints
New stacked feature branch based on PR #9 exact revision 3037b36. No merge/deploy, no live App registration, no actual GitHub project changes as part of tests. No deps or product code comments, preserve prior UI and 17-locale parity, file size ratchet. No broad Auto or ordinary OAuth fallback, no bearer token leaked to agent. Explicit trusted-owner/host rules limitation.

## Review focus
- Old read-only grant cannot silently become a write grant after reload or refresh.
- Session spoof/revoked policy/changed repository cannot reach credential mint or write.
- Local Git config/branch/refspec/sensitive history must not widen push scope.
- Partial CI or stale SHA must never be presented as current green; ambiguous API create must not duplicate.
- Global tool permission mode cannot override managed policy or enable automatic merge/deploy.

### Task 1: App auth profiles
- [ ] Write failing tests for old grant, explicit mode+GitHub approval, permission extras, owner/coordinates, grant epoch refresh vs reconnect. Implement `GitHubAppMode`, `GitHubAppProfile`, `getAgentGrantIdentity`, catalog `authorizeRepository` profile with explicit identity; retain initial read-only path. Run setup/catalog/credentials tests green.
### Task 2: Policy
- [ ] Test owner gate, explicit CAS enable/revoke, certified import marker/common repo identity, drift and wrong session. Implement `createGithubAppAgentPolicy`, `authorizeSession({sessionId,directory})`, `revalidateSession(snapshot)` and browser-only `/autonomy` routes; no token stored. Return safe policy metadata and dedicated branch. Green tests and read-only import regression.
### Task 3: Git operation
- [ ] Red tests for shared/dirty folder, wrong branch, unsafe history, wrong ref, stale policy and broker leaks. Implement `createGithubAppAgentGit` with prepare/push using pin+private snapshot+exact token; no force, tag, delete, workflows, raw shell arguments. Green tests against real disposable Git fixtures; accurate error/result/audit.
### Task 4: PR/issue/CI
- [ ] Red tests for guarded draft PR, exact assigned ref, issue ownership, duplicate/ambiguous write, CI SHA stale/partial. Implement `createGithubAppAgentResources.execute` with durable idempotency, fixed API paths and operation profiles. Green tests and no fallback/secret outputs.
### Task 5: Owner UI
- [ ] Red tests for read default, explicit Development consent, pending and rejected permissions, per-project enable/revoke with safety attestations. Add settings UI preserving current behavior, actual project grant, no auto setting changes; translations 17. Green focused UI tests and synthetic browser proof where available.
### Task 6: Agent integration
- [ ] Red tests for actual managed `github.*` tool actions, no caller directory/repo override, denied forged/revoked/unsupported action. Wire through real agent runtime, server-owned session resolver and proposed Git/PR/CI service. Preserve old flows. Document exact support for scheduled worktree retention and CI polling/wake boundaries. Green tool→broker fixture tests.
### Integration lead
- [ ] Review all contracts, security and user-facing scope, run combined focused and full CI/behavior gates, package smoke, independent review. Open stacked draft PR with exact head and proofs; no live production changes. Follow CI through verified result.
