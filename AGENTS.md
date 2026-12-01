# .github: agent brief

This public repo holds the org issue forms, the PR template, the shared workflows and actions, the git hooks, the workbench image and the test bench.

## Stack

- Bash, Node and Python scripts, GitHub Actions workflows and composite actions, and a Dockerfile. The workflows run on GitHub's hosted runners.
- Check a change with the self-test of the part that you change. The [README](README.md) lists them, and the `check-*.yml` workflows run them on a PR.

## Merge

- A change reaches `main` through a PR.
- Merge with a merge commit.
- No ruleset requires a check.

## Approval

- Digby's yes, for that step: a run of `build-image.yml`. A run of `main` moves the `latest` tag of the image that each workbench uses.
- No approval: a commit, a branch, a PR.

## Rules

- The repo is public. Put no secret, no private repo detail beyond a repo name, no machine detail and no private data in it.
- Other repos call `package-release.yml` at `@main`, so a merge changes it at once.
- `discipline.yml` stays advisory: each gate continues on error, except no-secret and the setup steps.
- Pin each action to a commit in `discipline.yml`. `selftest-workflow.sh` checks this.

## Design

- EGM artifact directory: .dev/docs. EGM writes its briefs, drafts and reports there, and git ignores the folder. Only an approved design goes to `docs/designs/`, with a row in `docs/designs/SITEMAP.md`.
- A design here is public. It names a repo and no other private detail.

## Read

| Read | When |
| --- | --- |
| [`README.md`](README.md) | Before you change a part that other repos use. |
| [`image/README.md`](image/README.md) | Before you change the workbench image, `hooks/` or `lib/`. |
| [`bench/README.md`](bench/README.md) | Before you change the test bench. |
| [`.github/actions/preview-provision/README.md`](.github/actions/preview-provision/README.md) | Before you change Preview provisioning. |
| [`docs/designs/SITEMAP.md`](docs/designs/SITEMAP.md) | Before you change a shared action or workflow that has a design. |
