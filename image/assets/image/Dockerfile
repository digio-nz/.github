# The workbench image: the environment of each worker sandbox, each Codespace, each dev container at a desk and each
# local run. The tools come from references/tools.tsv through scripts/tools.sh, and this file names none of them.
# The build context is image/ (devcontainer.json beside this file).
FROM mcr.microsoft.com/devcontainers/base:ubuntu-24.04

ARG USERNAME=vscode
ENV DEBIAN_FRONTEND=noninteractive

# The base packages that no person runs; tools.sh holds this list as BASE_PACKAGES, and tools.sh lint holds this line to it.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates build-essential gnupg libegl1 python3-pip python3-venv python3-yaml \
 && rm -rf /var/lib/apt/lists/*

# skills-manager-cli links the skills of a preset into each agent's skills folder. tools.tsv takes only latest, and this
# version is pinned with the checksum of each architecture's release asset, so the install is here.
RUN case "$(dpkg --print-architecture)" in \
      amd64) asset=skills-manager-cli-Linux-x64 sum=3be08b67e1ca1b035e948848242412ed7ff5b592a3c82cfb9e3728eede8b2a6a ;; \
      arm64) asset=skills-manager-cli-Linux-arm64 sum=02d89fffb94a0b5b9b55bfb7165d7c58bd45ae284e7ea579be01b144eca91c66 ;; \
      *) echo "skills-manager-cli: no pinned release for $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /usr/local/bin/skills-manager-cli "https://github.com/xingkongliang/skills-manager/releases/download/v1.44.0/$asset" \
 && echo "$sum  /usr/local/bin/skills-manager-cli" | sha256sum -c - \
 && chmod 0755 /usr/local/bin/skills-manager-cli

# tailcat links two machines that share no tailnet, and the two ends of a link need the same version. tools.tsv takes
# only latest, and this release is pinned with the checksum of each architecture's archive, so the install is here. The
# pin is the same as on each machine (digio-nz/digio-machines base/pkgs/tailcat.nix).
ARG TAILCAT_VERSION=0.8.0
RUN case "$(dpkg --print-architecture)" in \
      amd64) asset=linux_amd64 sum=46a243659c28249f42702ecad4af136a388d5c8f7a77a7eaaa77f98495d5ba61 ;; \
      arm64) asset=linux_arm64 sum=15146751ae42730c93fa13ebf609c462c8d167bcfda0b67f8f9c337eb4981e99 ;; \
      *) echo "tailcat: no pinned release for $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /tmp/tailcat.tar.gz "https://github.com/tailscale/tailcat/releases/download/v$TAILCAT_VERSION/tailcat_${TAILCAT_VERSION}_$asset.tar.gz" \
 && echo "$sum  /tmp/tailcat.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/tailcat.tar.gz -C /usr/local/bin --no-same-owner tailcat \
 && rm /tmp/tailcat.tar.gz \
 && test "$(tailcat version)" = "v$TAILCAT_VERSION"

# nix checks a flake, such as the machines of digio-nz/digio-machines. tools.tsv takes only latest, and this release is
# pinned with the checksum of each architecture's tarball, so the install is here. The tarball stays in the image:
# nix-setup.sh installs it for the user below, and again at a start into a volume at /nix that does not hold it.
RUN case "$(dpkg --print-architecture)" in \
      amd64) system=x86_64-linux sum=c4d1aed088f62aa729823cffa3269e880de6ce6102fecb8909f2821eedb2f2eb ;; \
      arm64) system=aarch64-linux sum=ee696971de946d311699f6dd639cccc8c6734aec9a061b8e205de0ce6515e5ae ;; \
      *) echo "nix: no pinned release for $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac \
 && mkdir -p /opt/digio/nix \
 && curl -fsSL -o /opt/digio/nix/nix.tar.xz "https://releases.nixos.org/nix/nix-2.36.0/nix-2.36.0-$system.tar.xz" \
 && echo "$sum  /opt/digio/nix/nix.tar.xz" | sha256sum -c - \
 && tar -xJOf /opt/digio/nix/nix.tar.xz --wildcards '*/install' | sed -n 's/^nix="\(.*\)"$/\1/p' > /opt/digio/nix/store-path \
 && test -s /opt/digio/nix/store-path \
 && install -d -o "$USERNAME" -g "$USERNAME" /nix \
 && ln -s /nix/var/nix/gcroots/workbench-nix/bin/nix /usr/local/bin/nix
COPY assets/image/nix.conf /etc/nix/nix.conf
COPY scripts/nix-setup.sh scripts/machine-id.sh /usr/local/bin/
RUN chmod 0755 /usr/local/bin/nix-setup.sh /usr/local/bin/machine-id.sh

COPY references/tools.tsv references/versions.tsv scripts/tools.sh /opt/digio/tools/
RUN chmod 0755 /opt/digio/tools/tools.sh

# One layer for each source group keeps each layer under VCR's limit of 2 GB. /usr/local is on the PATH of each user, so
# a sandbox whose user is not vscode finds each tool. Each build supplies its own id, so no tool layer comes from the
# cache, and installed.tsv records each tool's version with that id. The tools-record feature adds the feature rows.
ARG TOOLS_REFRESH
RUN test -n "$TOOLS_REFRESH"
RUN /opt/digio/tools/tools.sh apply --prefix /usr/local --sources apt --record /opt/digio/tools/installed.tsv --build "$TOOLS_REFRESH"
RUN /opt/digio/tools/tools.sh apply --prefix /usr/local --sources nodesource --record /opt/digio/tools/installed.tsv --build "$TOOLS_REFRESH"
RUN /opt/digio/tools/tools.sh apply --prefix /usr/local --sources npm --record /opt/digio/tools/installed.tsv --build "$TOOLS_REFRESH" \
 && npm cache clean --force
# agy would replace itself, also when apply reads its version; the image keeps the version that tools.sh installed.
ENV AGY_CLI_DISABLE_AUTO_UPDATE=1
RUN /opt/digio/tools/tools.sh apply --prefix /usr/local --sources installer,gh-release --record /opt/digio/tools/installed.tsv --build "$TOOLS_REFRESH"

# The browser of the image's playwright lives in the image, so container create does no download. A dev container tool
# can give the user another uid, so each user can write the folder.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
RUN playwright install --with-deps chromium \
 && chmod -R a+rwX /opt/playwright \
 && rm -rf /var/lib/apt/lists/*

# A person starts the HumanLayer daemon with this; no start-up script runs it.
COPY scripts/humanlayer-daemon.sh /usr/local/bin/humanlayer-daemon.sh
RUN chmod 0755 /usr/local/bin/humanlayer-daemon.sh

# The base image's shim reports success without systemd, which prevents daemon fallbacks.
COPY assets/image/systemctl /usr/local/bin/systemctl
RUN chmod 0755 /usr/local/bin/systemctl

# The git hooks of digio-nz/.github: every push in the image runs secret-guard, then the repo's own hook.
# workbench-image.sh and the Build image workflow copy hooks/ into image/.build/hooks.
# digio-skills worker-pipeline.ts names /opt/digio/michelin-hooks.
# Worker sandboxes override core.hooksPath via GIT_CONFIG_* to digio-skills worker-hooks, which
# call secret-guard themselves, so the two paths never both run on one push.
COPY .build/hooks/ /opt/digio/michelin-hooks/
RUN test -r /opt/digio/michelin-hooks/pre-push/secret-guard.sh \
 && chmod -R a+rX /opt/digio/michelin-hooks \
 && find /opt/digio/michelin-hooks -type f \( -name '*.sh' -o -path '*/shims/*' \) -exec chmod a+x {} + \
 && git config --system core.hooksPath /opt/digio/michelin-hooks/shims

# The settings that the image owns for each harness. A person cannot turn them off.
# Claude Code reads /etc/claude-code/managed-settings.json before a person's own settings: the Elephant Goldfish Model
# plugin at a pinned commit, the same pin as on each machine (digio-nz/digio-machines features/claude-code.nix), and the
# lint hook. Codex reads /etc/codex/requirements.toml: the same lint hook, as a managed hook.
# COPY --chmod also sets the mode of a folder that it makes, and a folder with mode 0444 cannot be entered.
COPY scripts/lint-hook.sh /opt/digio/hooks/lint-hook.sh
COPY assets/image/claude-managed-settings.json /etc/claude-code/managed-settings.json
COPY assets/image/codex-requirements.toml /etc/codex/requirements.toml
COPY assets/image/workbench-op.env /opt/digio/workbench-op.env
RUN chmod 0755 /opt/digio/hooks /etc/claude-code /etc/codex /opt/digio/hooks/lint-hook.sh \
 && chmod 0444 /etc/claude-code/managed-settings.json /etc/codex/requirements.toml

COPY scripts/workbench-start.sh /usr/local/bin/workbench-start.sh
RUN chmod 0755 /usr/local/bin/workbench-start.sh

USER ${USERNAME}
RUN nix-setup.sh
# The home does not depend on the runtime: a Vercel Sandbox runs no entrypoint and sets its own environment.
ENV HOME=/home/${USERNAME}
WORKDIR /workspaces
# A dev container tool replaces CMD and runs the start-up scripts from its own slots; a plain container run uses this.
CMD ["/usr/local/bin/workbench-start.sh"]
