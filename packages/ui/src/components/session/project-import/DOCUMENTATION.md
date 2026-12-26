# Projects from OpenCode and GitHub in Add project

## Ownership

The Add project dialog owns the "From OpenCode" entry and the single "Clone
repository" place, which contains both the GitHub App repository picker and the
repository URL clone flow. OpenCode supplies its project list; this module turns
it into repositories worth offering. Adding them is the dialog's ordinary batch
add. VS Code uses workspace folders and does not show the entry, and neither
does the folder choice of Move session.

## Invariants

- Only an open Add project dialog reads the list. Startup, sidebar updates and a
  closed dialog perform no discovery.
- Only git repositories are offered. Configured projects, filesystem roots,
  managed chats, duplicates, anything under a hidden, temporary or system folder
  and folders whose availability cannot be confirmed are left out.
- Nothing is added without the person selecting it, and the entry shows only
  while there is something to offer. An empty or failed read hides it; the next
  opening reads again.
- Runtime changes reject late results.
- Availability probes use the client's filesystem batch and start no OpenCode
  locations, so discovering candidates cannot initialize disposable directories.

## GitHub App import

The Add project dialog has one "Clone repository" place. While the GitHub App is
connected, that place shows a source switch between "From GitHub" and
"Repository URL" and opens on "From GitHub". The GitHub source lists the App's
authorized repositories; the URL source is the ordinary clone flow for any Git
remote. Without a connected App the place is the URL clone flow alone, with no
GitHub source switch or empty GitHub screen. A paired or non-owner runtime shows
the direct-browser requirement in Settings, without requesting the repository
catalog from Add project. It is absent from VS Code workspace selection and Move
session. The server is the source of truth for installation and repository
metadata. The open dialog requests one page at a time; search covers loaded
repositories and one account at a time, and refresh discards prior access. A
failed page is not an empty catalog. Closing the picker or changing runtime
invalidates late responses.

Selecting a repository does not clone it. Explicit Clone & add sends only its
installation and repository IDs; the server validates access and returns the
checkout path. The usual project registration and session draft flow then runs.
A checkout left after an interrupted registration can be added on retry, without
a new clone. GitHub App read access does not configure a push identity or grant
OpenCode trust.

## Decisions

### Why the GitHub picker shares one "Clone repository" place and not a second place

Both entries add a remote repository, so two top-level places ("Clone repository"
and "From GitHub") made the dialog ask the person to choose between the same
outcome twice. The GitHub source is a way to fill in the remote with read-only App
access, while the URL source remains the way to clone any other remote or choose
its destination and identity. Keeping both inside one place exposes the App's
catalog when it exists and leaves the URL flow when it does not, without an empty
GitHub screen or a second navigation item. The picker is shown only while the App
is connected because a setup prompt belongs in Settings → Integrations, not in the
Add project list.

### Why a filtered list and not everything OpenCode knows

`project.list` holds every folder OpenCode ever started in: one machine carried
804 records, of which 45 still existed, including home, OpenCode's own config,
VS Code storage and archived isolated spaces. OpenCode's own app shows only the
projects a client used and keeps that list on the client, so the server's list
says where OpenCode ran, not what the person works on. Requiring a repository
outside machine folders leaves the real projects.

### Why a place in the dialog and not a one-time import

Adding everything in one click put that whole list in the sidebar, and a banner
inside the folder list pushed the folders down until dismissed for good. A
selectable list costs nothing while unused, so it needs no dismissal, no
completion flag and no special saving path.
