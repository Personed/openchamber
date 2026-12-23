# OpenChamber 2.12 on Vertra Cloud

The existing Vertra app follows `main` with automatic deployments. It has 2,048 MB of RAM. GitHub Actions builds the fork's web UI, server, CLI and SDK. The version in this folder's package.json applies to the Vertra build. Keep `ELECTRON_SKIP_BINARY_DOWNLOAD=1` and the private `OPENCHAMBER_UI_PASSWORD` in Vertra. The launcher refuses to expose the server without a password.

## Publish a build

1. Push the source to a branch named `release/vertra-<version>`. The [Vertra web release workflow](https://github.com/Personed/openchamber/actions/workflows/vertra.yml) builds on Ubuntu. It checks the native OpenCode CLI, opens a terminal, verifies authentication and restores a fixture. Only the publish job on a release branch has write access. It stores the tested archive in a separate commit on `vertra-build/<run>-<attempt>`. Keep the branch for each deployed version.
2. Copy the package commit and SHA-256 from the run summary to `vertracloud.config`. Use a fresh runtime directory for the new build and the same directory for START. Commit only the config and release instructions after the build. The PR checks the archive digest, compares the embedded source commit against the merge candidate and boots it again. Rebuild after any source change.
3. Take a snapshot of the existing app before merging. Merge once checks pass. The host downloads the pinned archive, verifies it, installs the locked runtime dependencies and starts Bun in the foreground. Check the version at `/health` and both readiness indicators in the Vertra logs. To roll back the code, redeploy the previous successful version from Rollbacks. Restoring a whole Vertra snapshot also rolls back user data.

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
bun /app/deploy/vertra-0d3f7e8f6340/backup.mjs restore ARCHIVE.tar.gz "$HOME/recovered"
```

## Watch the service

Every five minutes the foreground process checks OpenCode readiness and runs a short command inside a real PTY. A failure shortens the interval to 30 seconds. The log contains only the version and status of each component. OpenChamber's managed lifecycle handles OpenCode restarts.

Local workflow agents share one to four slots according to available container memory. Already running agents keep their slots. After a service restart, an interrupted local conversation gets a 60-second grace period. Recovery requires the same unfinished user message in recent history, no active work and a checkpoint less than 24 hours old. Completed, stopped, archived, child and workflow-owned sessions never get a new prompt from this check. Workflows use their own saved execution state.
