# Release library

This folder holds the code that the Gated release actions share.
It is not an action. The README of each action owns that action's inputs.

| Action | Step of the release |
| --- | --- |
| [`release-proof`](../release-proof/README.md) | Prove the commit. |
| [`production-build`](../production-build/README.md) | Build the commit as a staged Production deployment. |
| [`migrate-locked`](../migrate-locked/README.md) | Migrate the Production database. |
| [`deploy-check`](../deploy-check/README.md) | Check the staged deployment, and later the domain. |
| [`promote-production`](../promote-production/README.md) | Move the domain to the staged deployment. |
| [`slack-report`](../slack-report/README.md) | Tell the release channel of the published release. |

The [release brief](https://github.com/digio-nz/digio-michelin/blob/main/briefs/release.md#the-gated-path) sets the order of the steps.
The product's release workflow prepares and publishes its own notes.

## Secrets

`with-secrets.sh` gives a script the values that it needs from the product's 1Password Environments, and no other value.

- `<repo>-ci-release` holds `VERCEL_PROMOTE_TOKEN` and `PRODUCTION_DATABASE_URL_UNPOOLED`.
- `<repo>-ci-maintenance` holds `VERCEL_AUTOMATION_BYPASS_SECRET`, `RELEASE_SLACK_TOKEN` and `RELEASE_SLACK_CHANNEL`.

The step that uses an action sets `OP_SERVICE_ACCOUNT_TOKEN`, the token of a service account that reads both Environments.
The input `environments-file` names the product's map of Environment names to ids. The default is `scripts/secrets/environments.json`, under `environments`.
The wrapper runs `op run` for each Environment, then removes the 1Password token and each Environment value that the script did not ask for.
A value that the step's own environment holds does not count. The value must come from 1Password.

With no `OP_SERVICE_ACCOUNT_TOKEN`, the wrapper reads each value from the environment under the script's name, for example `VERCEL_TOKEN`.
Use this to run a script by hand.

## A product's release workflow

Each action is a composite action. Pin it to a commit on `main` of this repository:

```yaml
- uses: digio-nz/.github/.github/actions/promote-production@<commit>
  env:
    OP_SERVICE_ACCOUNT_TOKEN: ${{ secrets.OP_RELEASE_SERVICE_ACCOUNT_TOKEN }}
  with:
    deployment-id: ${{ steps.build.outputs.deployment-id }}
    vercel-org-id: ${{ env.VERCEL_ORG_ID }}
    vercel-project-id: ${{ env.VERCEL_PROJECT_ID }}
    production-domain: ${{ env.PRODUCTION_DOMAIN }}
```

The job must check out the product's `main` first, so that the map of Environments is in the workspace.
Each script needs Node 24 or later on the runner. Install it with `actions/setup-node` from the product's `.nvmrc`.

## Proof

`with-secrets.test.mjs` runs the wrapper with a stub `op`.
`wiring.test.mjs` runs the step of each `action.yml` with a stub `op` and a stub `node`. It proves which inputs and which secrets reach each script.
It needs `python3` with PyYAML.

```sh
node --test '.github/actions/release-lib/*.test.mjs'
```
