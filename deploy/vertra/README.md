# Vertra Cloud bootstrap

The first deployment installs the published OpenChamber 2.11.2 web package. It corresponds to upstream source commit `8cab50514951bc64afa8215c029426ea51f373c2`; the fork initially changed only deployment files. Bun installs the web-only runtime and does not compile Vite on the host. The runtime reads the UI password from `OPENCHAMBER_UI_PASSWORD` and keeps its home under `/app/openchamber-home`.

Set `ELECTRON_SKIP_BINARY_DOWNLOAD=1` in Vertra's environment before deploying to avoid repairing the desktop Electron binary during the root workspace install. No web features are removed. Use the foreground command in `vertracloud.config`; the default daemon exits its launcher and is unsuitable for a container process supervisor.

This is a bootstrap package, not a source build of future fork changes. When application source changes, build the web and SDK packages from the intended main commit in GitHub Actions on a runner with sufficient memory, then deploy the resulting package (with the matching SDK and a frozen lockfile). Do not claim this pinned upstream package contains subsequent fork changes.

Verification: the original full build exceeded 3.8 GiB of sampled process-tree RSS in a Linux sandbox and was killed. A warm install of the pinned web runtime completed under 100 MiB sampled RSS. A foreground smoke returned 200 for `/health` and `/`, and 401 for an unauthenticated session endpoint. The sandbox denies abstract Unix sockets, so managed OpenCode startup was not established. Vertra compatibility and active-agent resource use remain to be tested.
