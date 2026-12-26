# OpenChamber 2.12 on Vertra Cloud

The existing Vertra application follows `vertra-live` in `Personed/openchamber`.
It has 2,048 MB of RAM. Keep `ELECTRON_SKIP_BINARY_DOWNLOAD=1` and the private
`OPENCHAMBER_UI_PASSWORD` in Vertra. The launcher requires a password.

## Publish a build

Merge a tested PR to `main`. The [Vertra workflow](https://github.com/Personed/openchamber/actions/workflows/vertra.yml) builds the web UI, server, CLI and SDK. The version comes from this directory's package.json. The source commit identifies the exact build, so later commits can keep the same version. Every pull request including a stacked change exercises packaging. For a push or manual run on `main` the release workflow also calls the full review suite on the same commit. The changed-file gate compares against the source recorded on `vertra-live`, including intervening commits from skipped releases. Publishing waits for both the package smoke and those checks. A skipped, failed or cancelled dependency stops promotion. Run the workflow on `main` to retry. PRs and manual runs on other branches cannot publish.

The Linux runner installs the packaged app into a fresh directory before it tests the native OpenCode CLI, a real terminal, authentication and backup recovery. Only the serialized publish job has write access. It checks the running release and skips stale builds. The four files it commits to `vertra-live` are the release manifest, two launch scripts and the tested archive. The Vertra webhook delivers those files together. No Vertra key goes into GitHub.

Vertra keeps the commands saved in the dashboard. Set them once in Settings → General, with Bun 1.4, package.json as the main file, and automatic deploy following `vertra-live`.

```sh
# Build
sh /app/deploy/production/install.sh
# Start
sh /app/deploy/production/launch.sh
```

The first cutover requires a healthy baseline on `vertra-live`. Seed it from the previous tested package, link the branch, and ensure its files have arrived before changing the dashboard commands. The baseline for this fork is 2.12.1 from source `5af61350f0ddc4b5fbcf4dd26e4ea0fda9aab206`. Only that build can pass the health check without a revision. Keep a private snapshot before any change to the data layout.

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

## Update OpenCode

The launcher seeds the native OpenCode CLI from the tested package into
`/app/openchamber-home/.openchamber-vertra/bin/opencode` once. Later releases keep
that executable. In Settings → OpenChamber → About, choose the OpenCode update
and then Reload. The Vertra updater downloads the exact Linux x64 baseline
package corresponding to the latest stable OpenCode 2 release from npm,
verifies its published SHA-512 integrity and executable version, and atomically
replaces the persistent executable. A failed download, invalid archive or
version check does not change the current binary. It does not perform a global
package-manager install or rebuild the OpenChamber UI on the host. Reload
restarts the managed OpenCode server with the new binary.

The runtime archive still contains the initial pinned binary for new
installations. OpenChamber release rollback does not downgrade a separately
updated OpenCode; the OpenCode version is managed independently.

## GitHub App project import

The private, read-only GitHub App integration is configured in Settings →
Integrations → GitHub. It is separate from the existing GitHub account used
for pushing changes and pull requests. A private App can be installed only
on its owning GitHub user or organization; choose the repositories explicitly.
The Add Project picker lists only repositories authorized to both the App and
its signed-in GitHub user. Import requires a fresh authorization check and a
short-lived token scoped to the selected repository. Existing clones remain on
the server after disconnecting the App.

Before enabling the App in a hosted instance, set
`OPENCHAMBER_GITHUB_APP_ORIGIN=https://openchamber.sp1.vertraweb.app` (use the
actual canonical HTTPS address for another instance). GitHub callbacks use
that origin. Keep the existing password-protected browser session. If TLS
terminates at a non-loopback reverse proxy, configure
`OPENCHAMBER_TRUSTED_PROXIES` using only the verified proxy address or its
provider-documented narrow range; never trust arbitrary client forwarding
headers or all addresses. The setup refuses untrusted requests and bearer
clients; use the direct HTTPS browser for initial registration.

Registration and authorization require the existing protected vault. For a
headless host, follow [Plugin secrets on a server](../../packages/web/README.md#plugin-secrets-on-a-server): mount a dedicated random 32-byte key encoded as 64
hexadecimal characters, readable only by the service user (mode `0400`),
outside the OpenChamber data directory. Set `OPENCHAMBER_PLUGIN_KEY_FILE` to
that file's absolute path, not the key itself. Persist the key separately
from the encrypted vault and retain it across releases. Do not commit the key
or put it in project archives. If a suitable mount or trusted proxy cannot be
verified, the App setup remains unavailable rather than storing credentials
as plaintext or weakening authentication. These requirements must be verified
on Vertra before registering a real App; no secret is provisioned by the
release workflow. A shared service UID is not isolation from arbitrary host
processes. Whole-host snapshots can contain both encrypted data and key, and
project archives can contain private cloned code: keep backups private.

## Managed GitHub development

GitHub App import remains read-only unless the owner explicitly switches the
App to Development access on GitHub and authorizes the new permissions. An
existing private App's installation owner must approve permission changes on
GitHub; the OpenChamber form does not grant remote permissions by itself.
Development grants request Contents, Pull requests and Issues write, plus
Checks, Commit statuses, Actions and Metadata read. They do not grant admin,
secrets, workflow write, release or deployment operations through the managed
tool. Reauthorizing rotates the local grant epoch, so old project approvals
need to be renewed. The vault and HTTPS prerequisites above still apply.

In project settings, opt in only for a certified imported repository. Review
the exact account, repository visibility and default branch shown by the UI.
The approval is per project; disabling it ends future managed operations
without deleting the local checkout. Work is restricted to a dedicated
worktree and a server-generated `openchamber/agent-…` branch. Configure GitHub
rules so default, production, release and other sensitive refs cannot be
changed or bypassed by the App or its authorizing account. The managed push
refuses any active rule on its assigned branch as well as protected branches;
if broad rules cover the agent namespace, it fails closed instead of bypassing
them. Do not weaken production protections to make a push succeed.

The `openchamber_github` agent tool provides typed branch preparation, explicit
file commit, push of the pinned commit to its assigned branch, draft PR and
agent-owned issue operations, and CI observation for the exact published
head. The commit action requires a configured local Git identity, a clean
index and explicit regular or deleted tracked file paths. It refuses workflow
and common credential filenames, content filters, symlinks and gitlinks. Push
checks the outgoing history (including reverted sensitive-path changes),
related history and LFS pointers; it refuses unverifiable protection. This
is not a general content-based secret scanner. It has no merge, force push, ref delete, workflow dispatch/rerun,
secrets, tag or deploy operation. The existing OpenCode permission mode is
unchanged; approvals for unrelated code execution and other tools still
apply. For scheduled jobs, use an isolated worktree and retain it (`runInWorktree`
true and `cleanupWorktree` false). A pending CI check can use the existing
persistent timer wait to return and read the exact head again. App-specific
PR event wake is not implemented; this is polling rather than a guaranteed
immediate event-driven resume. Scheduled due times missed while the server
is down are not automatically replayed.

Important: ordinary branch pushes, PRs or comments can trigger repository
workflows configured elsewhere. Review those workflows, avoid secrets or
privileged runners for untrusted agent branches, and require trusted-ref
approval for deployments. The attestations in project settings record the
owner's review; they do not independently prove GitHub rules or downstream
workflow safety. The managed tool mediates its own actions and keeps tokens
out of agent tool arguments/results and checkout remotes. It is not a sandbox
for arbitrary same-UID shell processes; a different user or isolated external
credential broker, no ambient owner credentials and verified GitHub rules are
required for a hostile-agent security boundary. Before enabling real writes
on Vertra, verify the protected key/proxy and run a separately authorized
private disposable-repository pilot, including revoked access and failed-then-
passing CI, without using a real customer or deployment repository.

## Restore projects

The service keeps its existing home at `/app/openchamber-home`. Project archives include `workspaces` and registered project directories under non-hidden folders of that home. They include uncommitted changes, Git history and local project secrets. The archive omits `node_modules`, symlink targets and host settings. Keep archives private. Local copies share the same disk as the application. Use a Vertra snapshot for a full recovery of the service, including OpenCode data.

The first check runs 20 seconds after startup and repeats every 15 minutes. A nonempty workspace gets a backup every six hours. The server checks the archive before keeping the latest three. Each compressed copy has a 512 MiB limit and leaves at least 256 MiB of reported disk space free at the start of the operation. A write failure leaves earlier copies available. Check the Vertra logs for `backup=verified`, `backup=not-due-or-empty` or `backup=failed`.

In the OpenChamber terminal, list the copies and restore one into a new directory. Replace the example archive name with a filename from the list. Inspect the restored files before copying them back. The command verifies the checksum and refuses an existing destination.

```sh
ls -lt "$HOME/.project-backups"
bun "/app/deploy/production/$(cat /app/deploy/production/active)/backup.mjs" restore ARCHIVE.tar.gz "$HOME/recovered"
```

### Restoring a GitHub App checkout

Restore places imported projects under `.recovered-github/repo-ID/checkout`
in the new directory. This also applies to older backups. The original
checkout history and edits in the copy remain available for
inspection. An old import marker cannot authorize a different folder.

1. Keep the restored copy separate. Use Add Project with the authorized
   installation to import a clean copy on the replacement host.
2. Compare the old commit, local branches and working tree with the new
   checkout. Review untracked files separately. Reapply the selected changes,
   preserving any unpublished commits and checking for conflicts.
3. Run the project's tests and verify the remote before approving development
   again. Keep the recovered directory until the work has been verified.
   Leave the fresh checkout's Git metadata and import marker in place.

## Watch the service

Every five minutes the foreground process checks OpenCode readiness and runs a short command inside a real PTY. A failure shortens the interval to 30 seconds. The log contains only the version and status of each component. OpenChamber's managed lifecycle handles OpenCode restarts.

Local workflow agents share one to four slots according to available container memory. Already running agents keep their slots. After a service restart, an interrupted local conversation gets a 60-second grace period. Recovery requires the same unfinished user message in recent history, no active work and a checkpoint less than 24 hours old. Completed, stopped, archived, child and workflow-owned sessions never get a new prompt from this check. Workflows use their own saved execution state.
