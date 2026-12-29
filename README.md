# digio-nz/.github

This public repository holds the org PR template and shared workflows.
GitHub uses `.github/pull_request_template.md` when a repo has no local template.
File new work in Linear or in Linear local, as [Issues](https://github.com/digio-nz/digio-michelin/blob/main/templates/issues.md) of digio-michelin says.
The org has no GitHub issue form.

The org Discipline ruleset runs `.github/workflows/discipline.yml` on product repositories.
Its gates run on GitHub's hosted runners, and it pins every action to a commit.
Discipline is advisory: every gate continues on error, so a failed gate does not block the merge.
The exception is no-secret: a commit that adds a credential-shaped value still fails Discipline and blocks the merge.
The setup steps (read the PR, checkout, install Node, fetch the range) also block, so a broken setup shows red rather than a false pass.
Failed gates show as warnings, in the job summary and in a sticky PR comment that each run updates.
This repository runs the gate self-tests on a hosted runner through `check-discipline.yml`.

`image/references/versions.tsv` is the organisation's version of each shared tool: the Node major, and the exact versions of Playwright, Next.js, React and TypeScript.
It standardises the tools, so that a workbench, a machine, CI and each product environment run the same version.
The same version in each place matters more than a new version, so the places move together and a delay is acceptable.
The workbench image installs Node and Playwright from it, and digio-machines reads its Node row.
The `tool-versions` maintenance job of [digio-maintenance](https://github.com/digio-nz/digio-maintenance) moves the file and each product together.

`image/` holds the workbench image: every dev container and Codespace runs it, and `build-image.yml` builds it.
Its tools are in `image/references/tools.tsv`. It checks against `main` of digio-skills, and the build record of each run names the commit.
The image bakes in `hooks/`, the git hooks. `check-workspace.yml` tests `image/` and `hooks/`.
`check-scripts.yml` runs ShellCheck on each shell script, with the settings of `.shellcheckrc`.

`bench/` holds the test bench: the container `test-browser`, with one browser that a person watches, and the container `test-agent`, which drives that browser. Its [README](bench/README.md) states its parts and limits, and `check-bench.yml` builds and tests it.

The shared packages call `digio-nz/.github/.github/workflows/package-release.yml@main`.
A repo whose package is in a subfolder sets the input `path` to that folder.
The workflow calls the package release action from this repository.

`DIGIO_SKILLS_READ_TOKEN` supplies Contents read access to `digio-skills` for checkout only.

Direct products can pin [Preview ready](.github/actions/preview-ready/README.md) to request a standing build for a ready pull request.

Gated products pin `.github/actions/preview-provision`, which owns Preview provisioning and cleanup. Its [README](.github/actions/preview-provision/README.md) states the contract. Product identifiers stay in the products.

Gated products also pin one action for each step of a manual release:

| Action | Step |
| --- | --- |
| [`release-proof`](.github/actions/release-proof/README.md) | Proves the commit. |
| [`production-build`](.github/actions/production-build/README.md) | Builds the proven commit as a staged Production deployment. |
| [`migrate-locked`](.github/actions/migrate-locked/README.md) | Migrates the Production database under an advisory lock. Preview builds fetch and run the same script. |
| [`deploy-check`](.github/actions/deploy-check/README.md) | Checks the staged deployment before the promotion, with the job's OIDC token, and the domain after it. |
| [`promote-production`](.github/actions/promote-production/README.md) | Moves the domain to the staged deployment. |
| [`slack-report`](.github/actions/slack-report/README.md) | Tells the release channel of the published release. |

The README of each action states its inputs. [`release-lib`](.github/actions/release-lib/README.md) holds the code that they share, and says how they read the 1Password Environments.

Run the offline checks:

```sh
node --test .github/actions/preview-ready/ready.test.mjs
node --test .github/actions/preview-provision/{provision,migration}.test.mjs
node --test '.github/actions/production-build/*.test.mjs'
node --test '.github/actions/release-lib/*.test.mjs'
node --test .github/actions/release-proof/release-proof.test.mjs
node --test .github/actions/migrate-locked/migrate-locked.test.mjs
node --test .github/actions/deploy-check/deploy-check.test.mjs
node --test .github/actions/promote-production/promote-production.test.mjs
node --test .github/actions/slack-report/slack-report.test.mjs
bash .github/actions/discipline/gates-selftest.sh
bash .github/actions/discipline/no-secret/secret-guard-selftest.sh
bash .github/actions/discipline/selftest-workflow.sh .github/workflows/discipline.yml
bash .github/actions/package-release/release-selftest.sh
```

The gate tests use Bash, Git, Node, npm, Python with PyYAML, and Actionlint.
The package release tests use local repositories and registry stubs.
The Gated release tests use stub APIs. The wiring test in `release-lib` needs Python with PyYAML.

The container test of `preview-provision` needs Docker and the Node image. Its check workflow runs it.
The database test of `migrate-locked` needs a disposable Postgres, and only its check workflow runs it.
The check workflows run the tests on pull requests that change these actions or workflows.
