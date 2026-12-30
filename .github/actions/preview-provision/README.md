# Preview provision

This action provisions Previews for Gated products only. The [release brief](https://github.com/digio-nz/digio-michelin/blob/main/briefs/release.md#deployment-paths) assigns the paths. Direct products do not use it.

The action creates or reuses `preview/<git branch>` under a product's synthetic root, writes branch-scoped Preview database variables and requests a Preview deployment of the exact SHA. When the PR closes, it deletes that branch's Neon branch, branch-scoped Preview variables and Preview deployments. It never writes or deletes a Production resource, resets a branch or promotes a deployment.

## What a product holds

| File | Contents |
| --- | --- |
| `scripts/preview/provision.json` | Product identifiers: repository, Vercel project, Neon project, root branch and endpoint, host class, database, role and variable names. |
| `scripts/preview/database-guard.mjs` | A byte-identical copy of `guard.mjs`. The Vercel build runs it before migration. |
| `.github/workflows/preview-provision.yml` | A copy of `trusted-workflow.yml`. Only the action pin can differ. The same workflow provisions and cleans up. |
| `scripts/secrets/environments.json` | The id of the 1Password Environment `<repo>-ci-preview`, under `environments`. The repository name is the `<repo>`. |
| `.github/workflows/ci.yml` | The workflow named `CI`. Its successful runs prove a commit. |
| `.github/workflows/standing-preview.yml` | The workflow named `Standing Preview`, for a product with a standing Preview. |
| `vercel.json` | `git.deploymentEnabled` has `"**": false`, `main` as `true` or `false`, and no other enabled branch. |

Keep product identifiers in the product. This repository is public.

The provisioner compares these files with its own commit before any API request, and fails on a difference. To change the guard or workflow, change them here, then change the product's copies and pin in one PR.

## When a Preview deploys

PR Previews build only on manual request (`pr:<number>`), never automatically on a PR `CI` run. Standing Preview builds when `Standing Preview` completes after a push to `main`. A failed, cancelled or fork CI run deploys nothing.

| Wake-up | Selector | CI proof that the provisioner requires |
| --- | --- | --- |
| A `Standing Preview` run completes after a push to `main` | `standing-preview` | A `merge_group` or `push` run for the current `main` |
| A manual dispatch | `pr:<number>` or `standing-preview` | A `pull_request` run for the current PR head, or the standing proof |

A manual `pr:<number>` dispatch deploys the PR's current head commit (including for a draft PR) once CI passes, creating or reusing `preview/<git branch>`. A later push does not rebuild automatically; dispatch `pr:<number>` again to build the new head.

The workflow name only starts the workflow. The provisioner reads the runs for the exact SHA through the GitHub API before any write. A qualifying run has the path `.github/workflows/ci.yml`, the conclusion `success`, the selected event, and this repository as its head repository. If no run qualifies, the provisioner stops with a finding.

A pull_request CI run uses the PR's own workflow file. Proof from a same-repository PR therefore depends on the trust in people who can push branches.

For ordinary requests, the provisioner looks for a deployment that it made earlier. It lists the project's deployments for the SHA and branch, then reads each one back. It reuses a deployment in `QUEUED`, `INITIALIZING`, `BUILDING` or `READY` only if the deployment has all of these properties:

- It is not a Production deployment.
- Its `gitSource` names the same repository, branch and SHA.
- Its `meta` names this provisioner, the same Neon branch ID and the same endpoint host.

A deployment in `ERROR` or `CANCELED`, or with other values, is not reused, so a retry requests a new deployment. The provisioner does not cancel a deployment.

## When a Preview goes

The trusted workflow also wakes when a same-repository PR into `main` closes, merged or not. GitHub closes an open PR when its head branch is deleted, so the close also covers a deleted branch. The workflow passes the selector `branch:<git branch>` to `apply`.

The cleanup runs these steps in order:

1. It refuses `main`, `standing-preview`, a merge-queue branch, a ref alias and an invalid name before any API request.
2. It stops with a finding if the branch has an open PR into `main`, because that PR's Preview is in use.
3. It reads the Neon branches named `preview/<git branch>`, the Vercel variables scoped to the git branch and the Vercel deployments of the branch. It reads each deployment back and keeps only one whose `gitSource` names the branch.
4. The guard checks every planned deletion before the first delete request. It refuses the whole run if one Neon branch is the root, is `preview/standing-preview`, or is not a child of the root in the Preview project. It also refuses a variable that has no branch scope, another branch, a target other than Preview or an integration owner. It refuses a deployment of another branch, project or repository, a Production deployment and the current Production target.
5. It deletes the deployments, then the variables, then the Neon branch. It tries each deletion when another fails.
6. It compares Production before and after. Then it reads the inventory again for each failed deletion. A resource that is gone counts as deleted, so a rerun of a finished cleanup succeeds with no write.

If a resource stays, the run exits 1 and names each one with the error of its delete request. Rerun the failed job, or dispatch the workflow with `branch:<git branch>`.

`check branch:<git branch>` makes no write. It exits 1 and names each resource that remains.

A run that the job skips, such as the close of a fork PR, gets a concurrency group of its own. Automatic close cleanup and manual `pr:<number>` provisioning share the per-PR concurrency group `preview-provision-pr:<number>`, so closing a PR during provisioning queues cleanup after provisioning finishes. GitHub keeps only one pending run in a group. A later pending run for the same PR can therefore cancel a pending cleanup. That later run refuses the closed PR and fails, so a person sees it. Rerun the cancelled cleanup, or dispatch `branch:<git branch>`.

## Security boundaries

- The workflow runs reviewed `main` code on a GitHub-hosted runner. The protected job checks out no PR code and installs no dependencies.
- The cleanup wakes on `pull_request_target`, which runs the workflow file of the default branch with the default branch as its ref, so the main-only environment admits it. A `pull_request` run would use the PR's own workflow file. The cleanup reads only the branch name from the event, and it skips a fork PR and a PR into another base. It installs the 1Password CLI, and exposes its credentials only to this action.
- The GitHub environment `preview-provision` allows only `main`. It holds one secret, `OP_PREVIEW_SERVICE_ACCOUNT_TOKEN`, the token of a 1Password service account that reads only the Environment `<repo>-ci-preview`.
- That Environment holds `NEON_PREVIEW_API_KEY`, scoped to the product's Preview project, and `VERCEL_PREVIEW_TOKEN`, scoped to the product's Vercel project. `run.sh` reads both with `op run` for the one process of the provisioner, which does not get the 1Password token.
- A Vercel project token can affect Production. Trusted code and Preview-only requests enforce the boundary, not the token. Do not put either credential in application build variables.
- The guard is a safety check, not a security boundary. PR code can change its own copy. The boundary is that Preview credentials and data are synthetic.
- The provisioner refuses these sources: a fork, a merge-queue branch, a stale head, a head without CI proof and a standing branch that differs from `main`.
- The provisioner refuses these states: wrong ancestry, an integration-owned Preview variable, a database variable shared by Preview and Production, and an incomplete inventory.
- Any change to Production entries or the Production target stops the run. The provisioner never repairs state with a rollback.

## Commands

From a reviewed product checkout, with this repository beside it:

```sh
node ../.github/.github/actions/preview-provision/provision.mjs check pr:<number> --cli-auth
node ../.github/.github/actions/preview-provision/provision.mjs check standing-preview --cli-auth
node ../.github/.github/actions/preview-provision/provision.mjs check branch:<git branch> --cli-auth
node ../.github/.github/actions/preview-provision/provision.mjs list --cli-auth
node ../.github/.github/actions/preview-provision/provision.mjs test
```

`check` and `export` make no writes. For a PR or the standing Preview, they print the same metadata, and their output says `metadata-only`: they check ancestry, variable scopes and the endpoint marker, not sensitive URL values, rows or deployed connections. `apply` creates missing Preview infrastructure and requests a deployment. With `branch:<git branch>`, `apply` deletes that branch's Preview resources. Use `apply` only in the trusted workflow.

`test` compares the product's files with this commit, then runs the offline fixtures with the product's configuration.

Exit codes: 0 success, 1 a finding, 2 invalid usage or configuration, 3 an external API failure. `--cli-auth` uses the operator's `gh`, `neon` and `vercel` logins instead of named credentials. With no `OP_SERVICE_ACCOUNT_TOKEN`, the action reads `NEON_PREVIEW_API_KEY` and `VERCEL_PREVIEW_TOKEN` from its own environment.

## Prerequisites for a product

1. Prove the root's content without printing row values. An independent project and a branch name are not content proof. Record the comparison's coverage and negative control.
2. Review the product's change, and pin this action to a commit on this repository's `task-preview-v1`.
3. Create a Neon API key restricted to the Preview project and a Vercel token restricted to the product's project. Do not reuse a Production release token.
   Besides its reads and writes, the cleanup needs the Neon key to delete a branch, and the Vercel token to delete a project variable and a deployment.
4. Store both in the 1Password Environment `<repo>-ci-preview`, under the names `NEON_PREVIEW_API_KEY` and `VERCEL_PREVIEW_TOKEN`. Make a service account that reads only that Environment. Set its token as the secret `OP_PREVIEW_SERVICE_ACCOUNT_TOKEN` of the GitHub environment `preview-provision`, through stdin, never through arguments, files or logs.
5. Keep `PREVIEW_LOGIN_ENABLED` absent until database, signing-key and integration-credential separation are proven.

## Cutover

WARNING: Do not run the replacement beside the coupled Neon integration. Either writer can replace branch credentials, and reconnecting the Preview project as a Production source points Production at fake data.

Do these steps for one product at a time. The product's runbook names its values.

1. Record Production environment entries and values in memory, the Production target and alias, existing Neon branches and the integration connection. Print only metadata and comparison results.
2. Run the product's tests and `check`. A `check` that names an integration-owned variable is expected before step 4.
3. Publish the reviewed workflow and guard. Then read back the environment policy and secret names, without values.
4. Disconnect only this product's coupled Neon connection, not the organisation integration or another product's connection. Read back the connection and compare Production.
5. Remove only old Preview-scoped database entries, including branch overrides and generic entries. The provisioner refuses an entry shared with Production until a reviewed operation splits its scopes without changing the Production value. Keep Production entries, other Preview settings, branches and deployments.
6. Run **Preview provision** for an open same-repository PR, then for `standing-preview`.
7. Read back Neon ancestry, Vercel branch scopes, Production values and routes, and both deployed commits. Check that the guard ran before migration.
8. Repeat after a second PR push and a mirror from `main`, to prove future provisioning.

An older branch without the new `vercel.json` keeps automatic deployment until it merges `main`. After step 5 it has no Preview database variables, so its migration fails loudly.

Existing deployments keep their captured environments. Preserving them does not make their old database targets safe. Keep them protected and login-disabled, and do not use them for acceptance.

## Acceptance and recovery

`READY` is build evidence only. Before enabling login, prove separate signing keys and integration credentials, fake-only data and Vercel Authentication. Also prove native-host cookie boundaries, login and logout, and Production rejection of Preview credentials. Check that Production stayed on its original deployment throughout.

If provisioning fails, keep Preview login disabled and repair the Preview-only configuration. Do not reset the root, delete branches, reconnect the coupled integration, restore old Preview credentials or dispatch a Production release.

A lost branch-create response triggers a fresh inventory read, not a reset. Retries reuse a valid database branch. Ordinary requests reuse a live deployment of the same head. An adoption request always starts a fresh build, even on a retry.

If a later push edits a migration that already ran on `preview/<git branch>`, do not reset the seeded `preview` root or `preview/standing-preview`. Recover with the existing cleanup flow: close the PR and wait until the automatic cleanup run of **Preview provision** finishes green so `preview/<git branch>`, its branch-scoped variables and its Preview deployments are gone. Do not reopen the PR before cleanup completes, or cleanup refuses the open PR. Then reopen the PR and dispatch `pr:<number>` again (or push the commits to a new PR branch and close the old PR so cleanup deletes the old branch).

## Verify a PR before switching to standing builds

This version supports the existing PR and standing triggers.
Pin both actions to the same commit.
For a PR that changes only delivery files, the configured requester can dispatch from current main with `adoption=true` and `selector=pr:<number>`.
Set `PREVIEW_REQUESTER_ID` to the numeric GitHub ID of the requester.

Two jobs prepare the database driver and product dependencies without provider credentials.
The protected job checks the current PR, its required Check and the isolated endpoint.
It runs the migrations of main in a container under the release lock.
It checks the full migration history before it sets `PREVIEW_MIGRATED_COMMIT` for that PR branch.
The variable comment identifies the run that created it.
After the build, the action removes only its own variable.
It checks that the variable is gone and Production is unchanged, even if the delete response never arrives.
If a run stops before removal, check the branch, commit and variable scope.
With owner approval, remove only the matching marker before a retry.
