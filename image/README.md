# Workbench image

Run `bash image/scripts/workbench-image.sh build` to build the image.
Run `bash image/scripts/workbench-image.sh test` to test the image scripts.

The name of each run of `build-image.yml` holds its type: `weekly`, `release` or `trial`.
Each run that made a version uploads the artifact `build-record`, whose `build-record.json` gives the version, the type, whether `latest` moved, the digio-skills commit and the commit of this repo.
The weekly update of the pins in [AGENTS.md](../AGENTS.md) reads the two, because the GitHub API returns neither the step summary nor the inputs of a run.

`image/references/tools.tsv` lists the tools of the image, and `image/scripts/tools.sh` reads it.
A build installs the newest version of each tool from the channel that installs it.
That channel is the APT candidate of a Debian package, the npm registry, or the release that an installer or a feature reads.
An upstream release that the channel does not have yet is not the newest version.

The build writes `/opt/digio/tools/installed.tsv` into the image: the version of each tool, and the build's version tag.
`tools.sh apply` writes the line of each tool that it installs.
It fails a tool that is older than the version that it resolved from the channel.
The devcontainer CLI installs the features after the Dockerfile, and the image's last feature, `tools-record`, writes their lines.
A feature keeps no note of the version that it resolved, so `tools-record` compares each with its channel at that time.

To read the version of a tool in an image that you do not run, read the log of its build. The build record holds no tool version.
`gh run view <id> -R digio-nz/.github --log | grep "codex present"` prints the version of `codex`.

The image self-test and the image check of the Build image workflow run `tools.sh check --record`.
The image check runs the pushed `linux/amd64` build with docker, and checks its user and home before its tools. Only then does `latest` move.
The check fails a tool that is missing, that another build recorded, or whose version is not the recorded one.
A release after the build does not fail the check, because an image is a snapshot. digio-machines pins the image tag.
The form of the tag is in the [versioning brief](https://github.com/digio-nz/digio-michelin/blob/main/briefs/versioning.md) of digio-michelin.

PyYAML (`python3-yaml`) is a base package of the Dockerfile, not a row, because it is a library with no command to probe.
libEGL (`libegl1`) is a base package for the same reason. The NVIDIA Vulkan driver loads it, and a Linux host can pass that driver into the container.

The `postgresql` row installs the Postgres server and client from the PGDG apt repository, because Ubuntu 24.04 ships an older major than Neon runs.
`tools.sh` compares the fingerprint of the signing key with its pinned fingerprint before it adds the repository.
The image holds no cluster. A product makes its own cluster with `initdb`, in a folder that the user owns.

`image/references/versions.tsv` holds the organisation's versions. The [README](../README.md) says what reads it.
The `nodejs` row installs the newest release of its Node major from NodeSource, and the image self-test fails when `node --version` shows a different major.
A row with the version `org`, such as `playwright`, installs the exact version that `versions.tsv` gives for its command.

`PLAYWRIGHT_BROWSERS_PATH` is `/opt/playwright`, which holds the Chromium build of the image's `playwright`.
Each user can write the folder, because a dev container tool can change the uid of the user.
Each product uses the Playwright version that `versions.tsv` gives, so the image's build serves each product.

The devcontainer commands run `image/scripts/post-create.sh` and `image/scripts/post-start.sh`.
Outside a Codespace on this repository, they run from a checkout of it at `~/.digio/github`, which each start pulls.
They use Michelin at `~/.digio/michelin` and the installed digio-skills clone at `~/.digio/skills`.
When a content checkout has local changes or is off `main`, `post-start.sh` logs its path and the reason.
The script skips that checkout's pull and installers, continues the other start steps, and exits 1.
The git hooks are the image's own copy of `hooks/`; `image/scripts/git-hooks.sh` fails a start when no pre-push hook is in effect.
`DIGIO_SKILLS_ROOT` selects a different skills checkout.

The image holds [skills-manager-cli](https://github.com/xingkongliang/skills-manager) in `/usr/local/bin`.
The Dockerfile pins its version and the checksum of its release asset.
The installer in digio-skills fetches the pinned submodules and links `factory` for Claude Code and Codex.
It uses its own link script. The CLI in the image does not manage these links.

The image holds [tailcat](https://github.com/tailscale/tailcat) in `/usr/local/bin`, which links two machines that share no tailnet.
The two ends of a link need the same version, so `image/references/tailcat.tsv` pins the version and the checksum of the linux amd64 release archive.
The Dockerfile installs from that file. `base/pkgs/tailcat.nix` of digio-nz/digio-machines reads the same file through the flake input `digio-github`, so a machine gets a new release when that input moves.
That file needs the row names `version` and `amd64`.

The image holds a single-user [nix](https://nix.dev/manual/nix/latest/), so an agent can check a flake before a commit.
The Dockerfile pins its release and the checksum of its tarball, and the tarball stays in the image.
`nix-setup.sh` installs it into `/nix` for the user at the build.
`post-start.sh` runs the script again at each start, because a volume at `/nix` can be empty or can hold the nix of an older image.
The script also gives `/nix` to the user when a dev container tool has changed the uid of the user.
A host that mounts a volume at `/nix` keeps the store across a restart. With no volume, a restart empties the store.
`node-auth-token.sh` gives nix the `GH_TOKEN`, which a private input of a flake needs.

Each image build makes a new `/etc/machine-id`.
`machine-id.sh` saves the id of the first start in the home, and `workbench-start.sh` runs it at each start to put that id back.
A program that keys its identity on the machine id then stays the same machine across an image update.
