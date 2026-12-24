# OpenChamber 2.12 on Vertra Cloud

The existing Vertra application follows `vertra-live` in `Personed/openchamber`.
It has 2,048 MB of RAM. Keep `ELECTRON_SKIP_BINARY_DOWNLOAD=1` and the private
`OPENCHAMBER_UI_PASSWORD` in Vertra. The launcher requires a password.

## Publish a build

Merge a tested PR to `main`. The [Vertra workflow](https://github.com/Personed/openchamber/actions/workflows/vertra.yml) builds the web UI, server, CLI and SDK. The version comes from this directory's package.json. The source commit identifies the exact build, so later commits can keep the same version. Run the workflow on `main` to retry. PRs and manual runs on other branches cannot publish.

The Linux runner installs the packaged app into a fresh directory before it tests the native OpenCode CLI, a real terminal, authentication and backup recovery. Only the serialized publish job has write access. It checks the running release and skips stale builds. The four files it commits to `vertra-live` are the release manifest, two launch scripts and the tested archive. The Vertra webhook delivers those files together. No Vertra key goes into GitHub.

Vertra keeps the commands saved in the dashboard. Set them once in Settings → General, with Bun 1.4, package.json as the main file, and automatic deploy following `vertra-live`.

```sh
# Build
sh /app/deploy/production/install.sh
# Start
sh /app/deploy/production/launch.sh
```

The first cutover requires a healthy baseline on `vertra-live`. Seed it from the previous tested package, link the branch, and ensure its files have arrived before changing the dashboard commands. The baseline for this fork is 2.12.1 from source `5af61350f0ddc4b5fbcf4dd26e4ea0fda9aab206`. Only that build can pass the health check without a revision. Keep a private snapshot before any change to the data layout.

## Branch rules

The [main](../../.github/rulesets/main.json) and [vertra-live](../../.github/rulesets/vertra-live.json)
rulesets describe the GitHub settings for this fork. Committing these files
alone does not change the rules in Settings → Rules → Rulesets. Update an
existing ruleset in place. Check the workflow names and source before activation.

Require a current PR with resolved conversations on `main`. Require GitHub
Actions as the source for `type-check`, `lint`, `changed-gate`, `tests`, `build`,
`OpenChamber CI` (including the behavior matrix), `pr-intake`, `pr-review`,
`label-merge-conflict` and `Vertra release verification`.
Keep force pushes and deletion blocked on both branches.

On `vertra-live` require linear history and `Vertra release verification` from
GitHub Actions. Leave the PR and up-to-date requirements off for that branch.
The publisher pushes each candidate to a new `vertra-candidate/<uuid>` ref,
records the tested package's status against that exact commit and advances
`vertra-live` only if the previous tip still matches. It uses the same procedure
for a forward restore of the previous healthy tree. Vertra tracks only
`vertra-live`. If a runner stops during staging, inspect the temporary ref
and the run before cleaning up the ref. Do not point the service at it.

## Recovery

The host checks the archive digest, installs the frozen dependencies into the inactive runtime directory and switches the `active` file only on success. Reserve `/app/deploy/production` for these files. Project data stays in `/app/openchamber-home`. A restart can briefly interrupt requests.

The workflow expects two consecutive healthy responses from [the public service](https://openchamber.sp1.vertraweb.app/health), ten seconds apart. It checks the version, source commit and both OpenCode flags. After ten minutes without confirmation it pushes the previous release tree as a new commit, checks recovery and reports the failed rollout. A concurrent change to the deployment branch prevents an automatic overwrite.

If the host stops receiving pushes, a runner stops during a rollout, or the preflight check detects a mismatch, compare the release manifest on `vertra-live` with `/health`. Check Vertra's Activities and Rollbacks tabs. Restore the last working code on the host if needed and reconcile the branch with that release before retrying. A whole snapshot restore also rolls back user data.

To refresh the runtime lock after a dependency or version change, run these commands from the checkout root after installing the workspace dependencies.

```sh
stage=$(mktemp -d)
node deploy/vertra/stage.mjs "$stage" --manifests
(cd "$stage" && bun install)
cp "$stage/bun.lock" deploy/vertra/bun.lock
```

## Restore projects

The service keeps its existing home at `/app/openchamber-home`. Project archives include `workspaces` and registered project directories under non-hidden folders of that home. They include uncommitted changes, Git history and local project secrets. The archive omits `node_modules`, symlink targets and host settings. Keep archives private. Local copies share the same disk as the application. Use a Vertra snapshot for a full recovery of the service, including OpenCode data.

The first check runs 20 seconds after startup and repeats every 15 minutes. A nonempty workspace gets a backup every six hours. The server checks the archive before keeping the latest three. Each compressed copy has a 512 MiB limit and leaves at least 256 MiB of reported disk space free at the start of the operation. A write failure leaves earlier copies available. Check the Vertra logs for `backup=verified`, `backup=not-due-or-empty` or `backup=failed`.

In the OpenChamber terminal, list the copies and restore one into a new directory. Replace the example archive name with a filename from the list. Inspect the restored files before copying them back. The command verifies the checksum and refuses an existing destination.

```sh
ls -lt "$HOME/.project-backups"
bun "/app/deploy/production/$(cat /app/deploy/production/active)/backup.mjs" restore ARCHIVE.tar.gz "$HOME/recovered"
```

## Watch the service

Every five minutes the foreground process checks OpenCode readiness and runs a short command inside a real PTY. A failure shortens the interval to 30 seconds. The log contains only the version and status of each component. OpenChamber's managed lifecycle handles OpenCode restarts.

Local workflow agents share one to four slots according to available container memory. Already running agents keep their slots. After a service restart, an interrupted local conversation gets a 60-second grace period. Recovery requires the same unfinished user message in recent history, no active work and a checkpoint less than 24 hours old. Completed, stopped, archived, child and workflow-owned sessions never get a new prompt from this check. Workflows use their own saved execution state.
