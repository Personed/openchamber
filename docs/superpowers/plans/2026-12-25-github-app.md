# GitHub App project import Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax.

**Goal:** Create and authorize a read-only GitHub App and import its permitted repos via Add Project.

**Architecture:** Independent server-only App auth, protected storage, authorized catalog, managed Git clone path, settings and picker. Shared existing project registration and source control account identity remain intact.

**Tech Stack:** TypeScript, Express, React, Vitest, GitHub REST/manifest OAuth, managed Git transport, Bun.

**Spec:** docs/superpowers/specs/2026-12-25-github-app-design.md

## Global constraints
No new dependency, no writes by this App to GitHub repositories, no live account changes during implementation. Preserve existing UI and source-control behavior. No token in URLs, logs, API responses, or project files. Work in isolated checkout; branch/PR authorized, no merge or deployment. Root AGENTS and matching project skills govern. Tests first.

## Review focus
- Replayed callback or another logged-in session must not consume a transaction.
- Revocation after listing must block clone before credentials are leased.
- Stale requests after runtime switch must not register a project on another runtime.
- Existing destination and untrusted repo commands must remain untouched.
- Secret storage failure and remote rate limit cannot appear as a successful empty list.

### Task 1: App registration/authentication (setup agent)
- [ ] Red tests for one-time transaction, HTTPS origin, owner session, callback and refresh.
- [ ] Implement app-api, app-setup, app-routes under server GitHub module and narrow bootstrap wiring. Manifest read contents and metadata, no write or webhooks. Expose getAccessToken and status/connect/complete/disconnect routes to neighboring tasks.
- [ ] Green tests for expiry/replay/wrong session; no secrets projected. Document actual deployment boundaries.

### Task 2: Grant storage (security agent)
- [ ] Red tests on unavailable storage, restart, corrupt record and deletion.
- [ ] Implement app-credentials storage contract agreed with setup; use existing vault/key pattern or explicit in-memory reconnect when unavailable. No app PEM, no plaintext fallback or sync/export.
- [ ] Green tests; review integrated permission boundaries.

### Task 3: Authorized catalog (catalog agent)
- [ ] Red tests for paging, installation/user intersection, revocation, distinct error; only IDs+display metadata.
- [ ] Implement app-catalog with installation and repo pages; fresh resolveAuthorizedRepository for import. Use fixed GitHub API, no arbitrary URLs/redirects, no fallback to broad account.
- [ ] Green catalog/route tests.

### Task 4: Clone/import (import agent)
- [ ] Red tests for verified repository IDs, revoked grant, existing directory, token leaks, partial failure.
- [ ] Integrate via existing Git managed clone lifecycle and exact path broker. Fresh authorization at execution. Credential must only be used for read import; no generic user substitution or implicit push permission.
- [ ] Green tests with disposable real Git fixture; normal clone regression.

### Task 5: Add Project (picker agent)
- [ ] Red tests for list/search/select, distinct states, cancel/runtime change, register only when clone succeeds.
- [ ] Extract source navigation from oversized dialog, add GitHub picker/hook; preserve local and URL. GitHub shown by default when connected, no action until user chooses Add. 17 locale keys, mobile/desktop.
- [ ] Green UI tests and visual evidence.

### Task 6: Settings and end-to-end (QA agent)
- [ ] Red tests for setup/authorization status and explicit user controls.
- [ ] Implement Settings App section using setup routes; manifest form with no secrets exposed, connect/manage/disconnect, clear storage availability; coordinate central locale imports.
- [ ] Run actual browser entry points with fixture, screenshot without account secrets. Test no auto-trust or accidental clone; report real GitHub verification as pending until approved.

### Integration and handoff (lead)
- [ ] Review all modules, fix cross-module contract mismatches, run exact-tree focused tests and check:changed/lint/type/build/full tests where available. Separate full suite failures.
- [ ] Independent review and remediate findings. Document external validation gaps. PR template and exact-head checks, explicit Vertra workflow dispatch if ordinary feature PR is path-filtered. No merge/deploy.
