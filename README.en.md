# Flagship

[中文](README.md) | [English](README.en.md)

Flagship is a macOS desktop app that organizes several [Claude Code](https://docs.claude.com/en/docs/claude-code) sessions into a software team: a development cockpit where multiple agents collaborate on one project.

You talk to the project through a single entry point. Behind it, agents with clearly separated roles handle requirement discussion, task breakdown, coding and merging. In the app you watch progress, answer questions and make decisions, without switching between a pile of terminals.

> Currently macOS only. The app UI and the Chinese docs are the primary language; this English README is a translation of [README.md](README.md).

## How it works

A project is made of several roles. Each role is a background Claude Code session launched and managed by Flagship:

| Role | Responsibility |
|---|---|
| **triage** | Triages user input and app events and routes them to the right session; does no substantive work itself |
| **architect** | Requirement discussion, maintains requirement docs, architecture decisions, breaks work into tasks |
| **worker** | Implements tasks in its own git worktree on a task branch; grouped into H / M / L tiers and dispatched by task difficulty |
| **reviewer** | Merges task branches into the main work branch in the integration directory, runs the full checks before merging, and sends back anything that fails |
| **task-manager** | Handles simple management commands on the board (adjust priority, rename, cancel, etc.) and can create small, clearly specified tasks |

```mermaid
flowchart LR
  U[User] -->|main entry| T[triage]
  T --> A[architect]
  A -->|task_create| B[(Task board)]
  B -->|app dispatches by rules| W[worker × N]
  W -->|merge_request| R[reviewer]
  R -->|merge| D[Main work branch]
  A <-->|discussion / questions| U
```

Roles collaborate through the MCP server built into Flagship. The main tools are:

- **Tasks**: `todo → in_progress → review → merged`, with dependencies, suspension, pausing, execution time windows, and difficulty levels 1–5. The app automatically dispatches tasks to idle workers of a suitable tier; no manual assignment needed.
- **Discussions**: questions that need your decision become discussions; multiple-choice questions are rendered as clickable forms. A discussion can be bound to a document in the repository, and is committed when settled.
- **Roadmap phases**: group tasks into phases and track planned completion versus unplanned insertions; phases can advance automatically once exit criteria are met.
- **Monitor**: a monitoring session. It runs a watch script continuously and hands throttled batches of output to an agent, which creates tasks or notifies you when something needs attention.
- **Scheduled tasks (scheduler)**: generate tasks on a cron schedule.
- **Memory**: each role has its own memory file recording persistent instructions and preferences; you can view and edit it in the app.

## Main features

- **Multiple projects and windows**: each window opens one project. Projects keep running in the background after the window is closed; the overview window summarizes pending discussions, running tasks and problems across all projects.
- **Main entry timeline**: search, filter, reply to a message, @-mention sessions / discussions / tasks / phases / repo files, call skills with `/`, paste images.
- **Session management**: view each session's terminal (read-only by default, can switch to intervention mode), the model actually in use, and context usage. Idle projects hibernate automatically and wake on demand; when a token limit is hit, work is suspended and resumes when the quota recovers.
- **Model Profiles and Model Providers**: define Providers (official Claude, third-party compatible endpoints, proxies, etc.) and Profile slots globally; a project only references one Profile. Profiles can switch automatically based on the network environment.
- **Status window**: the Cost page parses each session's transcript and reports token usage and equivalent cost by project / agent / task, with a live consumption curve.
- **Self-update and hot update**: when the main branch moves forward, the app builds, installs and restarts automatically. Releases that only touch the frontend are hot-updated: windows reload their UI in place without affecting running sessions.
- **Agents operating Flagship**: the architect can modify project configuration, sessions, workers and so on through MCP. Every change first enters a pending-confirmation queue and only runs after you approve it.
- **Cross-project communication**: architects of different projects can ask questions or request tasks from each other, relayed by the app.
- **Mobile remote** (optional): check progress, answer discussions and send messages from a phone, via a self-hosted relay service and a PWA.

## Requirements

- macOS (Apple Silicon or Intel)
- Node `22.16.0` and Yarn `4.18.1` (pinned in `package.json`). [Volta](https://volta.sh/) is recommended: once installed, it selects these versions from `package.json` automatically. Without Volta, you can install Node 22.16.0 yourself and enable Yarn 4.18.1 via corepack, then replace `volta run yarn` with `yarn` in the commands below
- An installed and logged-in [Claude Code](https://docs.claude.com/en/docs/claude-code) CLI (`claude`). Flagship uses it to launch the role sessions; the project cannot run without it
- Xcode Command Line Tools (native modules such as `node-pty` are recompiled during install): `xcode-select --install`

## Known limitations

- **macOS only**: windows, the system keychain (used to encrypt secrets), code signing and self-update all depend on macOS. There is currently no build for other platforms.
- **Chinese UI**: the interface text is not yet localized (i18n is a separate project).
- **Depends on the local Claude Code login**: log in to `claude` in a terminal first, or configure the matching Model Provider in the app.
- **Uses Claude Code quota**: every role session consumes quota, and larger projects consume more; the status window helps you keep an eye on it.

## Build and run from source

```bash
git clone <repository-url> flagship
cd flagship
volta run yarn install      # install dependencies; postinstall configures git hooks (.githooks)
volta run yarn dev          # start the app in development mode
```

Common commands:

```bash
volta run yarn lint         # ESLint (errors must be 0)
volta run yarn typecheck    # TypeScript type check
volta run yarn test         # Vitest unit tests
volta run yarn e2e          # Playwright + Electron end-to-end smoke test (builds first)
volta run yarn build        # build into out/
```

Before submitting, run `lint` / `typecheck` / `test` yourself; if you changed `src/renderer/` or `src/preload/`, also run `e2e`.

### Packaging and installing (maintainer workflow)

Packaged installers and the local install script depend on the maintainer's machine setup (code-signing certificate, release remotes, and a sensitive-word list kept outside the repository). Contributors usually do not need to run them:

```bash
bash scripts/install-local.sh [<git-ref>]   # build the given ref (default main) in a temporary worktree and install Flagship.app
bash scripts/release.sh [patch|minor|major|<x.y.z>] [--dry-run] [--no-push]
```

- Without a signing certificate, the build falls back to ad-hoc signing. The result runs on your own machine but cannot be distributed to others.
- `release.sh` creates a release branch from `main`, merges `develop` into it, bumps the version, runs all checks, then fast-forwards `main`, creates the tag, syncs `develop`, and finally pushes to each remote. See the "release process" section of [CLAUDE.md](CLAUDE.md) for details. Code-signing configuration is described in [docs/signing.md](docs/signing.md).

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for development conventions, check commands and commit guidelines.

## License

This project is released under the [MIT License](LICENSE).

## Directory layout

```
src/
  main/        Electron main process: project and session management, MCP server, dispatch engine, git, cost statistics, self-update, etc.
  preload/     preload script (the bridge between the main process and the UI)
  renderer/    React UI
  shared/      types and logic shared by the main process and the UI
tests/         Vitest unit tests
e2e/           Playwright end-to-end tests
scripts/       release, install, hot-update, signing, git hook scripts, etc.
mobile/        mobile remote PWA
relay/         mobile remote relay service (zero-dependency single Node file)
resources/     packaging resources such as icons
docs/
  requirements/  requirement and design documents
  signing.md     code-signing notes
```

## Documentation

Requirement and design documents live in [`docs/requirements/`](docs/requirements/) (in Chinese):

- [overview.md](docs/requirements/overview.md): overall requirements and core concepts
- [roadmap.md](docs/requirements/roadmap.md): roadmap, phase summaries, decision index
- [dispatch.md](docs/requirements/dispatch.md): task levels and dispatch rules
- [discussions.md](docs/requirements/discussions.md) / [discussion-repo.md](docs/requirements/discussion-repo.md): discussions, question forms, binding discussions to repository files
- [phases.md](docs/requirements/phases.md): roadmap phases
- [model-profiles.md](docs/requirements/model-profiles.md): Model Profiles and Model Providers
- [worker-identity.md](docs/requirements/worker-identity.md): worker numbers and display names
- [agent-control.md](docs/requirements/agent-control.md): tools and confirmation protocol for agents operating Flagship
- [cross-project.md](docs/requirements/cross-project.md): cross-project communication
- [mobile.md](docs/requirements/mobile.md): mobile remote
- [project-archive.md](docs/requirements/project-archive.md): project archiving
- [open-source.md](docs/requirements/open-source.md): open-source decisions
