# Release proof

This action proves that a commit of `main` can go to Production. It is the first step of a Gated release.
It reads no deployment and writes nothing.
The [release brief](https://github.com/digio-nz/digio-michelin/blob/main/briefs/release.md#the-gated-path) sets what a proof is. [`release-lib`](../release-lib/README.md) says how the actions get their secrets.

## Inputs

| Input | Required | What it is |
| --- | --- | --- |
| `sha` | no | The commit to prove. If it is empty, the action selects the newest proven commit of `main`. |
| `vercel-org-id` | yes | The Vercel team id, `team_...`. |
| `vercel-project-id` | yes | The Vercel project id, `prj_...`. |
| `full-suite-workflow` | yes | The file name of the product's full-suite workflow, for example `nightly.yml`. |
| `required-jobs` | yes | The jobs that each qualifying full-suite run must pass, one name on each line. |
| `dispatch-jobs` | no | The other jobs that a manual full-suite run must pass, one name on each line. |
| `ci-workflow` | no | The file name of the CI workflow. The default is `ci.yml`. |
| `environments-file` | no | The map of 1Password Environments. See `release-lib`. |
| `github-token` | no | The default is `github.token`. The job needs `actions: read` and `contents: read`. |

Secret: `VERCEL_PROMOTE_TOKEN` from `<repo>-ci-release`.

Outputs: `sha`, the proven commit, and `run-id`, the full-suite run that proved it.

## What it checks

1. The commit is in the history of `main`.
2. The newest CI run of the commit succeeded. It must be a `merge_group` run, or a `push` run on `main`, of `ci-workflow` from this repository.
3. A full-suite run of the commit qualifies. It must be a run of `full-suite-workflow` on `main`, from this repository, through `schedule` or `workflow_dispatch`, and it must succeed.
   Each job in `required-jobs` must succeed in it.
   A `workflow_dispatch` run must also pass `Full suite proof` and each job in `dispatch-jobs`.
   A job name that has no job counts as a failure.
4. No Production variable whose name starts with `DATABASE_` comes from a Vercel integration.
   An integration that writes Production and Preview variables can point Production at the data of a Preview.

When `sha` is empty, the action reads the full-suite runs of `main`, newest first, one page at a time. It takes the first run whose commit passes steps 1 to 3, then does step 4.

## Refusals

A refusal is one line on stderr, `[release-proof] REFUSED [<condition>] <what it found>`.
The conditions are `input`, `main-history`, `ci-green`, `full-suite` and `production-env`.

Exit codes: 0 success, 1 a finding, 2 invalid usage or configuration, 3 an external API failure. An API failure does not print the response.

## Proof

`release-proof.test.mjs` uses fake GitHub and Vercel APIs. It does not prove live behaviour.

```sh
node --test .github/actions/release-proof/release-proof.test.mjs
```
