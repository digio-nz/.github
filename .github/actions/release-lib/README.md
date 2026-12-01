# Release library

This folder holds the code that the Gated release actions share.
It is not an action. The README of each action owns that action's inputs.

| Action | Step of the release |
| --- | --- |
| [`release-proof`](../release-proof/README.md) | Prove the commit. |
| [`production-build`](../production-build/README.md) | Build the commit as a staged Production deployment. |
| [`migrate-locked`](../migrate-locked/README.md) | Migrate the Production database. Preview builds run the same script. |
| [`deploy-check`](../deploy-check/README.md) | Check the staged deployment, and later the domain. |
| [`promote-production`](../promote-production/README.md) | Move the domain to the staged deployment. |
| [`slack-report`](../slack-report/README.md) | Tell the release channel of the published release. |

[`preview-share-link`](../preview-share-link/README.md) is not a step of the release. It gives the test bench a short-lived link to one Preview, and uses this library too.

The [release brief](https://github.com/digio-nz/digio-michelin/blob/main/briefs/release.md#the-gated-path) sets the order of the steps.
The product's release workflow prepares and publishes its own notes.

## Secrets

`with-secrets.sh` gives a script the values that it needs from the product's 1Password Environments, and no other value.

- `<repo>-ci-release` holds `VERCEL_PROMOTE_TOKEN` and `PRODUCTION_DATABASE_URL_UNPOOLED`.
- `<repo>-ci-maintenance` holds `RELEASE_SLACK_TOKEN` and `RELEASE_SLACK_CHANNEL`.
- `<repo>-ci-preview` holds `VERCEL_PREVIEW_TOKEN`, which `preview-share-link` reads. `preview-provision` reads it with its own wrapper.

No Environment holds a bypass secret. `deploy-check` reaches a staged deployment with the job's GitHub OIDC token, and its README gives the setup.

The step that uses a release action sets `OP_SERVICE_ACCOUNT_TOKEN`, the token of a service account that reads `<repo>-ci-release` and `<repo>-ci-maintenance`.
The input `environments-file` names the product's map of Environment names to ids. The default is `scripts/secrets/environments.json`, under `environments`.

The wrapper runs `op run` with `printenv` for each value, so no other value of an Environment reaches the script.
Each value comes only from its own Environment. A value in the other Environment does not count.
For a name that the step asks for, a value in the step's own environment does not count either.
The wrapper removes the 1Password token before the script runs.

In GitHub Actions, the runner then masks each value in the job's log. It also masks the password inside a URL.

Outside GitHub Actions, with no `OP_SERVICE_ACCOUNT_TOKEN`, the wrapper reads each value from the environment under the script's name, for example `VERCEL_TOKEN`.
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

The release job needs `permissions: id-token: write` for `deploy-check`.
Before the first release action, the job does these steps:

1. Check out the product's `main`, so that the map of Environments is in the workspace.
2. Install Node 24 or later with `actions/setup-node`, from the product's `.nvmrc`.
3. Install the 1Password CLI with `1password/install-cli-action`, pinned to a commit.

In GitHub Actions, an empty `OP_SERVICE_ACCOUNT_TOKEN` stops the step. It usually means that the job has no `environment:` or that the secret name is wrong.

## Proof

`with-secrets.test.mjs` runs the wrapper with a stub `op`.
`wiring.test.mjs` runs the step of each `action.yml` with a stub `op` and a stub `node`. It proves which inputs and which secrets reach each script.
It needs `python3` with PyYAML.

```sh
node --test '.github/actions/release-lib/*.test.mjs'
```
