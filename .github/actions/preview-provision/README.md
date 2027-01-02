# Standing Preview provision

The requester can build the standing Preview of the checked commit on `main`.
A change to the mirror, a pull request and a merge start no deployment.
Each product adopts the workflow, driver and provisioner together at one reviewed commit.
A product on an earlier commit keeps that version's triggers and result format until it adopts this contract.
Direct products do not use this action.

## Product prerequisites

1. Prove that the Preview project contains only synthetic records.
   Check an independent `preview` root and one existing `preview/standing-preview` child with a dedicated writable endpoint.
   Keep Production and Preview credentials separate. Remove any competing integration only with the project owner's approval.
2. Set the `preview-provision` GitHub environment to admit only `main`.
   Set the repository variable `PREVIEW_REQUESTER_ID` to the requester's positive decimal GitHub account ID.
   For branch cleanup, set `PREVIEW_OPERATOR_ID` to a different GitHub account ID.
   Cleanup requires two positive decimal IDs without leading zeros.
   A missing, invalid or identical operator ID disables cleanup and leaves standing builds available.
   Neither permission allows recovery or a Production release.

   The environment secret `OP_PREVIEW_SERVICE_ACCOUNT_TOKEN` reads only the product's `<repo>-ci-preview` Environment.
   That Environment holds the project-scoped `NEON_PREVIEW_API_KEY` and `VERCEL_PREVIEW_TOKEN`.
   The product's `scripts/secrets/environments.json` maps the Environment name to its ID.
3. Check Vercel Authentication, fork protection, manual promotion and the absence of custom environments.
   In `vercel.json`, set `git.deploymentEnabled["**"]` to false and declare the `main` rule.
   Disable every other Git deployment. Keep the standing mirror in Git only.
4. Keep the identifiers in `scripts/preview/provision.json` in the product.
   The schema uses the keys below. The fixtures in `provision.test.mjs` give synthetic examples.
5. Copy `guard.mjs` to `scripts/preview/database-guard.mjs`. Run the guard before the build.
   Stop the build unless `PREVIEW_MIGRATED_COMMIT` matches the exact standing commit. The provisioner runs the migration before the build.
6. Copy `trusted-workflow.yml` to `.github/workflows/preview-provision.yml`.
   Replace exactly three placeholders with the same full commit of this repository.
   The driver and both provision steps must use that commit.
   For a link or test, the operator compares the product workflow with that template before dispatch.
   The provisioner checks the workflow and guard against its own version before provider access.
7. Set `deploymentPath` to `gated` in the product's `.digio.json`.
   Declare the job names in `requiredChecks` as a nonempty list of distinct strings.
   Use one name per job without outer whitespace or control characters.
   The operator reads the checks at the selected commit and verifies each result there.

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
Only `digio-nz/fcdispatch` receives `FCD_MIGRATION_TARGET=preview`.
Only `digio-nz/he-mobility` receives `HEM_MIGRATION_TARGET=preview`.
A request cannot change the rehearsal command, the migration command or the check names.
The provisioner discards command output and removes the container before it verifies the final ledger.
If the lock connection fails or the run stops, the provisioner forces removal of the container.

## Request and result

Dispatch **Preview provision** on `main` with `target=standing-preview`, a unique lowercase UUID in `request_id` and the full `expected_commit`.
The run name is `Preview <request_id>`. One workflow at a time owns the product.
If GitHub replaces a pending run, select the commit again. A replacement has its own request and evidence.

The driver checks the account, exact target and selected commit before any job can read provider credentials.
The action repeats the check for its operation before it reads the Preview Environment.
Only the original account can rerun the workflow.
Rerun all jobs so that the driver checks the new `run_attempt`.
If GitHub skips preparation after an authorization refusal, a job without credentials reports the failure.

The action verifies the exact commit of `main`, its mirror and a successful run of `.github/workflows/ci.yml` on that revision.
The run must come from the same repository's merge queue or a push or dispatch on `main`.
The provisioner reads `.digio.json` at that exact revision during preparation and again before writes.
Each required job must appear once and succeed with the same `run_id` and `run_attempt` for that commit.
For example, `["Check"]` requires one job. With `["Check", "E2E"]`, both jobs must pass.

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
   The runner must set `clean`, `upgrade` and `readsAndWrites` to `true`.

   For the Standing Preview, `readsAndWrites` covers only the candidate on the final schema.
   The runner still compares the migration history with the serving revision.
   The serving revision can stop working during the upgrade.
4. Execution rechecks that evidence under the [migration lock](../migrate-locked/README.md).
   It requires a matching assignment and ledger, or an empty database for a first deployment.
   Before releasing the lock it checks that the resulting ledger matches the final digest.
5. The provisioner scopes sensitive connection URLs and the plain `PREVIEW_DATABASE_HOST`, `PREVIEW_MIGRATED_COMMIT` and `PREVIEW_OPERATION` values to the standing Preview.
   It checks the scopes and markers before sending a single deployment request.
   The operation identifier links the commit, `run_id`, `run_attempt` and request to the provider record.
6. The action checks the deployment and address through the Vercel API.

A standalone request can start a billable build.
The build result contains no evidence of browser access or sign-in.
For a link or test, the operator checks the dependencies and browser availability before dispatch.
The operator checks the protected health endpoint and the commit that it serves.
The operator verifies browser sign-in before sharing a link or starting a test.

The workflow names each artifact `<name>-<run_id>-<run_attempt>`.
Read `preview-result.json` only from the matching `preview-result` artifact.
It contains `request_id`, `product`, `commit`, `action_commit`, `run_id`, `run_attempt`, `deployment_id`, `decision` and `failed_step`.

The `commit` field identifies the product revision.
The `action_commit` field identifies the shared action that ran.
The provisioner records that version in the intent and checks it again during execution.
The decision is `created`, `joined` or `reused`.

If execution publishes no result, a job without credentials reports the failed stage against the requested commit.
It uses the last available action commit, or `null` if no action reported a version.
The operator rejects a success with a missing or different action commit.
Missing evidence, a failed run or a non-null failed step prevents handoff.

## Reconciliation

The branch marker survives expiration of a workflow artifact.
If the provider has no matching record for a saved operation, stop. Check the operation against the provider inventory before authorizing any repair.
A timeout or lost response alone cannot prove failure.
An unresolved operation blocks each new write for the product, also a write for another commit.

If a matching deployment reached an error or cancellation, a new request can build again.
If an address points elsewhere after the deadline, report the assignment and deployment. No automatic rollback changes the address.

## Retired branch cleanup

Use `list` to read the independent Neon, Vercel environment and Vercel deployment inventories.
Check every page, including resources without a counterpart on another provider.
A partial inventory stops cleanup. Preserve unidentified resources.

Only the cleanup operator can dispatch the workflow with `target=branch:<name>` for one retired branch.
Use a fresh request ID and the current commit on `main`.

The action verifies a closed pull request from this repository.
Before each deletion it checks for an open pull request against any base, confirms resource ownership and verifies that `main` still matches the request.
It protects the standing branch, Production, the root and unrelated entries.
It reads back each inventory after cleanup. Repeating a completed cleanup has no effect.

## Options not taken

### A build for each merge

The standing address serves the latest merge when a test starts, if the build is complete.
Consecutive merges build intermediate revisions that nobody opens.
A build on request prevents those builds. The first reviewer waits for the build, and later requests reuse it.

### A separate account for each requesting machine

A separate account can limit who starts a billable build.
GitHub can record the same user for two machines. A second identity with its own credentials is necessary to tell them apart.
The workflow limits the permitted operation. A build request cannot authorize cleanup.

### A reusable workflow

A single call at a fixed commit decreases duplication.
Each product still needs a local workflow, and the shared workflow holds the jobs that use credentials.
Local jobs let each product review permission changes when it adopts a version.
The operator and the provisioner check the copy against the template.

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
