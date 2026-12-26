# .github: agent brief

This public repo holds the org PR template, the shared workflows and actions, the git hooks, the workbench image and the test bench.

## Stack

- Bash, Node and Python scripts, GitHub Actions workflows and composite actions, and a Dockerfile. The workflows run on GitHub's hosted runners.
- Check a change with the self-test of the part that you change. The [README](README.md) lists them, and the `check-*.yml` workflows run them on a PR.

## Merge

- This repo adopts `.digio.json`. Read the route, checks and review requirements at the current commit of `origin/main`.
- A change reaches `main` through a PR.
- Merge with a merge commit.
- No ruleset requires a check.

## Approval

- Digby's yes, for that step: a run of `build-image.yml`. A run of `main` moves the `latest` tag of the image that each workbench uses.
- No approval: a commit, a branch, a PR.
- No yes: the agent merges the PRs of steps 2 and 5 of the weekly update of the pins.

## Rules

- The repo is public. Put no secret, no private repo detail beyond a repo name, no machine detail and no private data in it.
- Other repos call `package-release.yml` at `@main`, so a merge changes it at once.
- `discipline.yml` stays advisory: each gate continues on error, except no-secret and the setup steps.
- Pin each action to a commit in `discipline.yml`. `selftest-workflow.sh` checks this.

## Weekly update of the pins

Two scheduled tasks of T3 Code start the steps of `.github` in the digio-os process `processes/factory/dependency-updates.md`.
The run is the newest `Build image` run of `main` that is not a trial: its name ends in its type, and a trial's type is `trial`.
Each run that made a version uploads the artifact `build-record` ([image README](image/README.md)).

- List the runs: `gh run list -R digio-nz/.github --workflow build-image.yml --branch main --json databaseId,displayTitle,status,conclusion,createdAt`.
- Read the build record of a run: `gh run download <id> -R digio-nz/.github -n build-record`, then `build-record.json`.
- Compare two tags as versions: the day first, then the number of the build as a number.

Before the build:

1. If the run failed, stop with an error.
   If not, move each plugin commit of `image/assets/image/claude-managed-settings.json` to its newest release, or to its `main` when it has no release.
   Check that the plugin version changes with the commit.
   If the version stays the same, Claude Code keeps the old copy and the startup check fails.
   Move the `tailcat` release in `image/references/tailcat.tsv`, and each other download that the Dockerfile pins with a checksum (nix and the Skills Manager CLI), with their checksums.
   Run the self-test of each changed part, and put back a pin that fails.
   Open one PR on the branch `chore-weekly-pins` with a line for each pin, or change the open PR of the week before. When no pin moved, open no PR.
2. Merge the PR when its checks pass, before the scheduled time of the build: the `cron` of `build-image.yml`. A PR that is too late for the build stays open.

After the build:

4. If the thread of the task already reports the run, end.
   If no run started after the scheduled time of this week, or the run is not complete, end with `waiting`, and book one more run of the task a few hours later with the T3 tool `schedule_task`.
   A day after the scheduled time, tell Digby that no run started, and book no more.
   If the run failed, tell Digby which run, and move no tag.
   If its build record says `latest_moved: true`, take its version.
   Record the run and what the task did in the thread.
5. If the tag of `.devcontainer/devcontainer.json` is older than the version, move it on the branch `chore-image-tag`, and merge the PR when its checks pass.
   The PR names the run, the old tag and the new tag.

digio-machines holds step 6 in its AGENTS.md; no other repo holds a step.
The `tool-versions` maintenance job of digio-maintenance moves `image/references/versions.tsv`, and these steps do not.

## Read

| Read | When |
| --- | --- |
| [`README.md`](README.md) | Before you change a part that other repos use. |
| [`image/README.md`](image/README.md) | Before you change the workbench image or `hooks/`. |
| [`bench/README.md`](bench/README.md) | Before you change the test bench. |
| [`.github/actions/preview-provision/README.md`](.github/actions/preview-provision/README.md) | Before you change Preview provisioning. |
| [`.github/actions/release-lib/README.md`](.github/actions/release-lib/README.md) | Before you change `release-proof`, `production-build`, `migrate-locked`, `deploy-check`, `promote-production`, `slack-report` or `release-lib`. Then read the README of that action. |
