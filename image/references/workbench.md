# The workbench

From the workbench image code: where the workbench runs, where a repo goes, and the facts of a Codespace.

The workbench is the dev container that runs the workbench image, and it is the same machine wherever it runs.
The image is `ghcr.io/digio-nz/workbench`, published for amd64 only.
GitHub Codespaces, VS Code, Cursor, T3 Code and the devcontainer CLI all read the same `.devcontainer/devcontainer.json` at the root of digio-nz/.github.
The image build reads `image/assets/image/devcontainer.json`.

## Where it runs

| Host | Engine | When |
| --- | --- | --- |
| NixOS (msi) | Docker Engine, from a systemd unit of digio-nz/digio-machines | always on: the T3 workbench |
| GitHub Codespaces | GitHub's VM | away from the desk, or for a clean instance |

The config does not change between hosts. Inside, the container is Linux on each host.

From a terminal at a desk:

```sh
npm i -g @devcontainers/cli
devcontainer up --workspace-folder .
devcontainer exec --workspace-folder . zsh
```

## Released image selection

Each consumer selects one explicit `YYYY.MM.DD-N-release` image tag from a successful Build image release of `main`.
A `trial` tests a build and is not a release selection.
`latest` moves after successful weekly and release builds; it is not a stable selection.

| Consumer | Selection |
| --- | --- |
| Codespace or desk container | The `image` field in its devcontainer config, such as `ghcr.io/digio-nz/workbench:YYYY.MM.DD-N-release`. |
| Always-on container | Its container launcher selects `ghcr.io/digio-nz/workbench:YYYY.MM.DD-N-release`. |

Replace `YYYY.MM.DD-N-release` with an actual successful release tag.
The devcontainer config selects that release tag.
One image serves every agent.

To upgrade the image:

1. Publish a trial from the proposed image change and read its checks.
2. After the change merges, publish a release from `main` through `workbench-image.sh publish`.
3. Read the successful run's version and image check.
4. Replace the selected tag with that released version.
5. Recreate or rebuild the container from the new selection.

A tools rebuild publishes another tag; it does not replace a running container or an explicit selection.
A stop and start uses the same container image.
To roll back, select the previous release tag and recreate the container.
The runtime starts HumanLayer with `HUMANLAYER_DISABLE_SELF_UPDATE=1` to keep its CLI at the image's built version.
That runtime setting is not an npm version pin.


## Start-up

The dev container standard runs two scripts, in its `postCreateCommand` and `postStartCommand` slots.
A Codespace on digio-nz/.github runs them from its own checkout.
The image's `CMD` runs them from a digio-nz/.github checkout at `~/.digio/github`, which each start pulls.

- The dev container runs `scripts/post-create.sh` once after it creates the container.
  It clones digio-michelin to `~/.digio/michelin` if missing and runs `git-hooks.sh`.
  It sets up npm auth with `npm-auth.sh` and `node-auth-token.sh`.
  Where `DIGIO_HISTORY_DATABASE_URL` is unset, it writes `DATABASE_URL` to `~/devs/digio-history/.env.local` from `op://workbench/DIGIO_HISTORY_DATABASE_URL/credential`, once, if that file is missing. It prints a `WARN:` line when `op` cannot read the value.
- A workbench with the file `~/.config/digio/op-workbench` has a 1Password service account. `workbench-start.sh` runs itself once more inside `op run` with `/opt/digio/workbench-op.env`, a file of names and references. The start scripts, T3 and each agent then have each value in their environment, and no value is in a file. `op run` hides a value that a process prints whole. An attempt fails when the 45-second test of `op run` fails, or when `op run` ends before it starts the command. After 3 failed attempts T3 starts with no values, and `post-start.sh` ends with a `FAIL: workbench:` line. A shell that T3 did not start reads `GH_TOKEN` and the packages token from the vault through `node-auth-token.sh`. A Codespace has no such file and keeps its own sign-in.
- `scripts/post-start.sh` runs next, and at each start after that.
  It joins the tailnet with `tailnet-start.sh` and runs `git-hooks.sh`.

  The key of the join is `TS_AUTH_KEY`. A workbench with a 1Password service account has no such variable, and reads `op://workbench/TS_AUTH_KEY_WORKBENCH/credential`.
  A Codespace with neither fails the join, and `post-start.sh` continues. Another container with neither stays off the tailnet.
  The script gives no key to a node that is on the tailnet. So a container that keeps `/var/lib/tailscale` in a volume keeps its node, and needs the key once.

  A plain container run has no Tailscale daemon, so the script starts one. Without `/dev/net/tun`, the daemon uses userspace networking, which serves pages and Tailscale SSH.

  If no Git identity is set, it sets `digbycampbell` with `96467498+digbycampbell@users.noreply.github.com`.
  It pulls digio-michelin and clones or pulls `~/.digio/skills`.

  An existing content clone must be clean and on `main`.
  Otherwise the script prints `FAIL:` with its path and the reason.
  It skips that clone's pull and installers, runs the other start steps, and exits 1.
  A Michelin checkout behind `origin/main` after the pull also gets a `WARN:` line.
  A missing Michelin clone prints `FAIL:` and fails the start.

  It calls `lib/install-skills.sh apply factory` from the installed skills clone.
  It calls `scripts/install-briefs.sh apply --quiet` from the Michelin clone.
  The skills installer also installs the packages of the skills.

  The start installs the session export hook and starts the session export sweep.
  It does not start the HumanLayer daemon.
  To make the workbench an online HumanLayer host, run `humanlayer login`, then `humanlayer-daemon.sh start`.

The image's `CMD` is `workbench-start.sh`, beside `humanlayer-daemon.sh` in `/usr/local/bin`. A dev container tool replaces `CMD`, so only a plain container run, such as the always-on one on msi, uses it.
It sets the same `containerEnv` and clones or pulls `~/.digio/github`.
It runs the same lifecycle from that clone in the background.
It runs `post-create.sh` until it succeeds once in the home, then `post-start.sh` at each start.
Then it execs T3.

Its log, `~/.local/state/digio-workbench/start.log`, ends with `start: exit N`.

On msi, `/workspaces/devs` is the host's `/data/devs`, and the home is a named volume.
A recreate keeps the repos, the logins, `~/.digio/github` and `~/.digio/michelin`.
So a change to the start-up scripts, to the briefs in digio-michelin or to digio-skills reaches a workbench at its next start, with no rebuild.

The image holds this repository's `hooks/` at `/opt/digio/michelin-hooks`, and its system gitconfig sets `core.hooksPath` to their shims, so each `git push` runs secret-guard.
`git-hooks.sh` fails the create or the start when no pre-push hook is in effect, and its message names the path.

On msi, the repos hold worktrees of the host too, and the workbench cannot see their folders.
`/usr/local/sbin/git` is `scripts/git-worktree-guard.sh`, which is before the real git on each PATH.
It makes `git worktree prune` delete only the dead records below the home and `/workspaces`, and name each record that it keeps.
T3 Code runs that command when it recreates a workspace, so the guard does not refuse it.
Every other command goes to the real git, `/usr/local/bin/git`.
The system gitconfig sets `gc.worktreePruneExpire` to `never`, because `git gc` prunes without the guard.
digio-machines builds the same script for msi, so a prune there keeps the records of the workbench.

At each start, `post-start.sh` calls `lib/install-skills.sh apply factory` of digio-skills.
The script fetches the pinned submodules before it links `factory` into `~/.claude/skills` and `~/.codex/skills`.
It sets the writing hook and installs the skill packages.
The links point into `~/.digio/skills`, the installed clone of digio-skills, which each start pulls.
`~/devs/digio-skills` is a working clone: the start does not read it or change it, so a branch there changes no agent.
The [selection table](https://github.com/digio-nz/digio-skills#selection) gives the categories and extra skills of each preset.

The link script sets the selected links before it removes stale links into the clone.
When the script fails, `post-start.sh` prints `FAIL: install-skills: preset factory failed`, and the start fails.

The session export needs the `DIGIO_HISTORY_DATABASE_URL` secret or `~/devs/digio-history/.env.local`; `post-start.sh` prints a `WARN:` line when it has neither.
The sweep loop runs `session-export-sweep.sh once` every 60 minutes.
It writes its log to `${XDG_STATE_HOME:-$HOME/.local/state}/digio-workbench/session-export-sweep.log`.

`DIGIO_SKILLS_ROOT` selects an installed clone other than `~/.digio/skills`.

Claude Code reads its managed settings from `/etc/claude-code/managed-settings.json` in the image.
The file turns on three plugins, each at a pinned commit, and a person cannot turn one off in a session:

- The [Elephant Goldfish Model](https://github.com/google/elephant-goldfish-model), the design method of the factory.
- [pstack](https://github.com/cursor/plugins/tree/main/pstack), the engineering workflow and principle skills of Lauren Tan.
- [Modern Web Guidance](https://github.com/GoogleChrome/modern-web-guidance), the web platform guides of the Chrome team. Its skill runs `npx modern-web-guidance@latest`, so the pin does not pin that tool.

The file also sets [`CLAUDE_CODE_SHELL`](https://code.claude.com/docs/en/env-vars) to `/bin/bash`, so the Bash tool runs bash when the login shell is zsh.
Agents write bash, and zsh splits words and expands globs in other ways.

The file sets [`attribution`](https://code.claude.com/docs/en/settings-reference#attribution) to empty values, so Claude Code adds no co-author line to a commit and no line about itself to a PR.

`assets/image/claude-managed-settings.json` is its source, and digio-machines reads that file at the revision of its flake input.

The EGM agents set no model, so each one runs on the model of the session that starts it.
At each start, `post-start.sh` runs `egm-design.sh apply` of digio-skills. It adds a hook to `~/.claude/settings.json` that gives an EGM agent Opus in place of Fable.

Claude Code installs a plugin of that file at the first session of a home, and it keeps that copy when the pin moves.
Its CLI cannot install a plugin of the managed scope.
At each start, `post-start.sh` runs `scripts/claude-plugins.sh`, which compares the commit of each copy in `~/.claude/plugins/installed_plugins.json` with its pin.
When each copy is at its pin, the script needs no network.
When a copy is missing or at another commit, the script starts Claude Code with `claude -p /reload-plugins`, a command that makes no model call.
This start moves each marketplace to its pin and installs a missing plugin; a home with no plugin needs two starts.
The script then runs `claude plugin update` for each copy at another commit.
The start fails and names each plugin that is not installed or not at its pin.
`claude plugin update` compares versions only, so a pin that moves to a commit with the same version also fails the start.
The image self-test runs the script in a home with no plugin.

Codex has no setting that installs a plugin.
At each start, `post-start.sh` runs `scripts/codex-plugins.sh`, which installs each plugin of that file for Codex in the home, at its pin.
The script then reads what a new Codex session gives the model, and the start fails when a plugin has no skill in it.

Antigravity (`agy`) also has no setting that installs a plugin, and it installs one only from a folder or an unpinned URL.
At each start, `scripts/agy-plugins.sh` keeps a clone of each marketplace of that file at its pin, in `~/.cache/digio/agent-plugins`, and installs the folder that the marketplace names for each plugin.
The start fails when `agy plugin list` does not show a plugin as on, with skills.

The same file gives Claude Code one hook, `scripts/lint-hook.sh`.
Codex gets the same hook from `/etc/codex/requirements.toml`, as a managed hook that needs no trust from a person.
After an agent edits a file, the hook checks it against the project's rules.
The agent gets each error at once.

It runs `ast-grep` when the project has an `sgconfig.yml`, for a file in any language.
It runs ESLint for a JavaScript or TypeScript file when the project has ESLint settings and installed packages.
It does nothing in a project with neither.

A project keeps its own rules.
A rule that a team writes is one YAML file for `ast-grep`, with a test file beside it.
ESLint holds the standard rules of the language and the framework.
`fallow` holds the health score, the hotspots and the boundaries of a TypeScript project.

## Where a repo goes

| Kind | Path | Why |
| --- | --- | --- |
| A repo you edit | `~/devs/<repo>`, which is `/workspaces/devs/<repo>` | A rebuild keeps it, and the path matches the machines. |
| The Codespace's own repo, digio-nz/.github | `/workspaces/.github`, linked as `~/devs/.github` | Codespaces clones it there, and VS Code opens it. |
| The factory's runtime copy of digio-michelin | `~/.digio/michelin` | Create clones it if missing. Start checks the branch and working tree before pulling. |
| The installed skills | `~/.digio/skills`, in the home | Start clones or pulls it, then links the skills of the `factory` preset from it. Do not edit it. |
| The working clone of digio-skills | `~/devs/digio-skills` | A repo you edit. No start-up script reads it. |

Do not edit the runtime copy.
To change digio-michelin, clone it to `~/devs/digio-michelin`, work on a branch, and open a PR.

## Codespaces facts

- Several can run at once; the limit is core-hours and storage, not a count.
  The digio-nz org is on the Enterprise plan, and the org billing page says who pays.
- A stopped Codespace costs only storage, which is cents.
  A running 4-core one costs about a dollar for a three-hour session.
  Work local at the desk and in a Codespace away from it.
- Stop and start keep the whole disk.
  A container rebuild keeps only `/workspaces` and clears the rest, `$HOME` too.
  Start links `~/devs` to `/workspaces/devs`, so the repos there survive a rebuild.
  A rebuild also clears `~/.ssh`, so start routes `git@github.com:` addresses over HTTPS with the Codespace's token.
  Deletion keeps nothing.
  Codespaces auto-delete after an idle period, 30 days by default.
- Start links `~/.humanlayer/riptide` and `~/.codex` to `/workspaces/.home`, so a rebuild keeps the HumanLayer and Codex logins.
  To cut access, sign out or revoke the login; a rebuild does not remove it.
  Leave `/workspaces/.home` out of any copy of `/workspaces`.
- Moving work to a machine is git: commit, push, pull.
- There is no GUI browser inside.
  Agents use headless Playwright; people use their local browser on a forwarded port.
- A Codespace pulls the published image. There is no Codespaces prebuild.
- A Codespace reads `TS_AUTH_KEY` and `DIGIO_HISTORY_DATABASE_URL` from the Codespaces secrets of the org, which only digio-nz/.github gets.
  1Password holds each value, and `scripts/codespace-secrets.sh` copies it to GitHub.
  Run the script after each rotation, with an `op` that reads both references and a gh login with the `admin:org` scope.

## Local models and heavy work

Docker on macOS cannot pass the GPU into a container.
So a local model runs natively on the host, and the container reaches it over the host network.
A Linux host can pass an NVIDIA GPU into the container. The host gives the driver, and the image gives the libEGL that the Vulkan part of the driver loads.
In a Codespace the model is also an endpoint somewhere else.
The model endpoint is configuration, never baked into the image.
CPU-heavy work runs inside the container at near native speed.

## Product repos

No product repo gets a `.devcontainer/`. A person works on a product repo in a Codespace from digio-nz/.github.
An app that deploys as a container keeps its own runtime Dockerfile, which describes the deployable rather than the environment.
