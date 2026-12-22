# Standing Preview provision

The operator requests the checked commit on `main`. A mirror update, a pull request and a merge start no deployment.
Only products pinned to this version of the action and its workflow use this contract.
Other versions retain their own triggers. Direct products do not use this action.

## Product prerequisites

1. Prove that the Preview project contains only synthetic records.
   Check an independent `preview` root and one existing `preview/standing-preview` child with a dedicated writable endpoint.
   Keep Production and Preview credentials separate. Remove any competing integration only with the project owner's approval.
2. Set the `preview-provision` GitHub environment to admit only `main`.
   Set the repository variable `PREVIEW_OPERATOR_ID` to the trusted operator's numeric GitHub account ID.
   Only that account can dispatch or rerun a write, including cleanup.
   If the workflow skips preparation, a job without credentials fails the request and reports the dispatch requirements.
   The environment secret `OP_PREVIEW_SERVICE_ACCOUNT_TOKEN` reads only the product's `<repo>-ci-preview` Environment.
   That Environment holds the project-scoped `NEON_PREVIEW_API_KEY` and `VERCEL_PREVIEW_TOKEN`.
   The product's `scripts/secrets/environments.json` maps the Environment name to its ID.
3. Check Vercel Authentication, fork protection, manual promotion and the absence of custom environments.
   In `vercel.json`, set `git.deploymentEnabled["**"]` to false and declare the `main` rule.
   Disable every other Git deployment. Keep the standing mirror as a Git update only.
4. Keep the identifiers in `scripts/preview/provision.json` in the product.
   The schema uses the keys below. The fixtures in `provision.test.mjs` give synthetic examples.
5. Copy `guard.mjs` to `scripts/preview/database-guard.mjs`. Run the guard before the build.
   Require `PREVIEW_MIGRATED_COMMIT` to match the exact standing commit. The provisioner runs the migration before the build.
6. Copy `trusted-workflow.yml` to `.github/workflows/preview-provision.yml`.
   Replace each placeholder with the same reviewed commit of this repository.
   The provisioner compares the copies before API access.

| Key | Value |
| --- | --- |
| `schema`, `repo` | The number 1 and the full GitHub repository name. |
| `migrationLockKey` | The product's advisory lock key as a decimal string. |
| `vercel` | The project ID, team ID, project name and native standing hostname under `project`, `team`, `name` and `standingHost`. |
| `neon` | The Preview `project`, `root` with `branch` and `endpoint` IDs, `hostSuffix`, `database` and `role`. |
| `variables` | The `pooled` and `direct` lists of database variable names. |

## Migration isolation

The `driver` job installs the PostgreSQL client from [the action's lockfile](driver/package-lock.json).
The driver action selects its own Node version because it has no product checkout or repository permissions.
Jobs with a product checkout read the Node version from `.nvmrc`.
The two jobs with provider credentials download that job's artifact by ID.
They use this client for the ledger and lock. Neither job installs dependencies.

Only the rehearsal job can download private packages from the registry.
It installs the product dependencies with scripts disabled and archives them before rehearsal.
Execution receives the installed packages in a one-day archive.
The rehearsal container reads the checkout and the migration input. It shares the network of the disposable Postgres service.

For a new deployment, the provisioner unpacks the candidate and dependencies inside a separate container.
The container has read-only access to the two archives and the shared actions.
It runs as an unprivileged user without access to the runner's processes, home directory or Docker socket.

Under the lock, the provisioner gives `npm run db:migrate` the verified direct connection and the Preview settings.
The provisioner discards command output and removes the container before it verifies the final ledger.
If the lock connection fails or the run stops, the provisioner forces removal of the container.

## Request and result

Dispatch **Preview provision** on `main` with `target=standing-preview`, a unique lowercase UUID in `request_id` and the full `expected_commit`.
The run name is `Preview <request_id>`. One workflow at a time owns the product.
If GitHub replaces a pending run, select the commit again. A replacement has its own request and evidence.

The action verifies the exact commit of `main`, its mirror and a successful run of `.github/workflows/ci.yml` on that revision.
The run must come from the same repository's merge queue or a push or dispatch on `main`. Both `Check` and `E2E` must pass on that attempt.

1. Preparation reads the Vercel assignment, project protection, Neon ancestry, endpoint and existing deployments.
   It checks the provider's deployment metadata against the stored operation.
   A ready deployment with the requested identity must own the address. A running deployment gets time to finish.
   Neither path starts another build.
2. The workflow uploads `preview-intent.json` before execution. A failed upload prevents all writes.
   For a new build it also sends `migration-input.json` to a separate runner.
   This runner receives the revisions, deployment ID, endpoint ID and ordered ledger. It has disposable Postgres and no provider credentials.
3. The product command `npx --no-install tsx scripts/ci/migration-upgrade.ts --standing <input> <proof>` rehearses the upgrade.
   The proof identifies the revisions, deployment and endpoint. It includes `ledgerDigest` and `finalLedgerDigest`, the SHA-256 digests of the starting and final JSON arrays of ordered ledger pairs.
   Each pair contains a migration hash and decimal timestamp string.
   The runner must confirm `clean`, `upgrade` and `readsAndWrites`.
4. Execution rechecks that evidence under the [migration lock](../migrate-locked/README.md).
   It requires a matching assignment and ledger, or an empty database for a first deployment.
   Before releasing the lock it checks that the resulting ledger matches the final digest.
5. The provisioner scopes sensitive connection URLs and the plain `PREVIEW_DATABASE_HOST`, `PREVIEW_MIGRATED_COMMIT` and `PREVIEW_OPERATION` values to the standing Preview.
   It checks the scopes and markers before sending a single deployment request.
   The operation identifier binds the commit, workflow run, attempt and request to the provider record.
6. The action checks the deployment and address through the Vercel API. The operator checks the protected health endpoint and browser sign-in separately.

The workflow names each artifact `<name>-<run_id>-<run_attempt>`.
Read `preview-result.json` only from the matching `preview-result` artifact.
It contains `request_id`, `product`, `commit`, `run_id`, `run_attempt`, `deployment_id`, `decision` and `failed_step`.
The decision is `created`, `joined` or `reused`.
If execution publishes no result, a job without credentials reports the failed stage against the requested commit.
Missing evidence, a failed run or a non-null failed step prevents handoff.

## Reconciliation

The branch marker survives expiration of a workflow artifact.
If the provider has no matching record for a saved operation, stop. Check the operation against the provider inventory before authorizing any repair.
A timeout or lost response alone cannot confirm failure.
If a matching deployment reached an error or cancellation, a new request can build again.
If an address points elsewhere after the deadline, report the assignment and deployment. No automatic rollback changes the address.

## Retired branch cleanup

Use `list` to read the independent Neon, Vercel environment and Vercel deployment inventories.
Check every page, including resources without a counterpart on another provider.
A partial inventory stops cleanup. Preserve unidentified resources.

For one retired branch, dispatch the same workflow with `target=branch:<name>`, a fresh request ID and the current main commit.
The action verifies a closed pull request from this repository.
Before each deletion it checks again for an open pull request against any base and confirms resource ownership.
It protects the standing branch, Production, the root and unrelated entries.
It reads back each inventory after cleanup. Repeating a completed cleanup has no effect.

## Offline verification and read-only checks

Run the fixtures in this repository with Node and Python 3 with PyYAML.

```sh
node --test .github/actions/preview-provision/{provision,migration}.test.mjs
node --test .github/actions/migrate-locked/migrate-locked.test.mjs
```

The Preview Provision Self-Test also runs `migration.docker.test.mjs`.
It needs Docker and the Node image. It checks isolation with a product dependency that tests access to the runner.

From the reviewed product checkout, use the path to this action's `provision.mjs`.

```sh
node "$action/provision.mjs" test
node "$action/provision.mjs" list --cli-auth
node "$action/provision.mjs" check standing-preview --cli-auth
node "$action/provision.mjs" check "branch:<name>" --cli-auth
```

`test` checks the product copies and runs the offline suite against its configuration.
`check` and `export` read metadata only. They cannot prove a database connection or interactive sign-in.
`--cli-auth` uses the operator's existing CLI logins for reads only.
