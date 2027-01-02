# Preview ready

This action selects a ready pull request of a Direct product for the standing Preview.
It moves the branch `standing-preview` to the files of the pull request, one time for each selection, and waits for the Vercel build.
The decision tells you whether the action wrote a commit, reused a build or excluded the change.
The action does not check the deployed page.
Before you share a link, check the address, the served commit, the page and the sign-in.

## Caller

The product adds `.github/workflows/preview-ready.yml`. The action refuses each other path and each branch other than `main`.

```yaml
name: Preview ready
run-name: Preview ${{ inputs.request-id }}

on:
  workflow_dispatch:
    inputs:
      pr-number:
        description: The pull request to select
        required: true
        type: string
      expected-head:
        description: Full commit of the pull request
        required: true
        type: string
      request-id:
        description: New lowercase UUID
        required: true
        type: string
      failed-run-id:
        description: The run whose build failed, for a retry
        required: false
        type: string

permissions: {}

jobs:
  request:
    runs-on: ubuntu-latest
    timeout-minutes: 120
    concurrency:
      group: preview-ready-${{ github.repository }}
      cancel-in-progress: false
    permissions:
      actions: read
      contents: write
      pull-requests: read
      statuses: read
    steps:
      - name: Validate the Preview request
        shell: bash
        env:
          REQUEST_ID: ${{ inputs.request-id }}
          EXPECTED_HEAD: ${{ inputs.expected-head }}
        run: |
          fail() { echo "::error::$1" >&2; exit 2; }
          [[ $GITHUB_EVENT_NAME == workflow_dispatch && $GITHUB_REF == refs/heads/main ]] ||
            fail "Preview requires workflow_dispatch on main"
          [[ $REQUEST_ID =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]] ||
            fail "request-id must be a lowercase UUID"
          [[ $EXPECTED_HEAD =~ ^[a-f0-9]{40}$ ]] ||
            fail "Set expected-head to a full commit ID"
      - uses: digio-nz/.github/.github/actions/preview-ready@<full commit>
        with:
          github-token: ${{ github.token }}
          pr-number: ${{ inputs.pr-number }}
          expected-head: ${{ inputs.expected-head }}
          request-id: ${{ inputs.request-id }}
          failed-run-id: ${{ inputs.failed-run-id }}
```

- Put `concurrency` on the job. Keep the existing group name when changing a caller.
- Do not check out the pull request in this job. The action reads it through the GitHub API and runs none of its code.
- Give the job no secret. The action refuses a token other than the built-in token.

## Inputs

| Input | Required | What it is |
| --- | --- | --- |
| `github-token` | yes | The built-in token of the job. |
| `pr-number` | yes | The pull request to select. For an event, it must be the pull request of the event. |
| `expected-head` | for explicit PR requests | The full commit ID of the current head. Leave it empty for restoration. |
| `request-id` | for explicit requests | A new lowercase UUID. Use the same value in the run name. |
| `restore-main` | no | The full commit ID of checked main for an approved manual restoration. |
| `initial-tip` | no | Full commit ID of a confirmed existing deployment before the first selection. |
| `failed-run-id` | no | For a dispatch only, the run whose build failed. |

Only a repository writer can dispatch an explicit request on `main`.
The action checks the head again before the write.
Callers that omit both new inputs keep the earlier event and retry rules.

## Outputs

| Output | What it is |
| --- | --- |
| `decision` | `write`, `reuse`, `excluded` or `discarded`. |
| `reason` | Why the action selected nothing. |
| `outcome` | `written` or `not-written`. Empty if the run wrote no outcome. |
| `pr`, `head` | The selected pull request and its source commit. The pull request can differ from `pr-number`. |
| `tip` | The intended standing commit. |
| `expires-at` | The end of the reservation, in UTC. |

## What a selection needs

The action reads the rules from the current commit of `main`, and not from the pull request.

- The pull request is open, ready, from the same repository and into `main`. Its source is not `main`, `standing-preview` or a merge queue branch.
- `.digio.json` declares the Direct path and at least one required check.
- Each required check is a job of that name in `.github/workflows/ci.yml`. The newest `pull_request` run of the head commit must pass it.
  Each required job must check its checkout against the PR head before testing. Name that step `Verify source <full head SHA>`.
  The action waits 30 minutes for the checks. A pull request that changes `ci.yml` cannot prove itself, so the action refuses it.
- If `agentReview` is `required`, a repository writer has a comment with the two lines `Reviewed-commit: <full head SHA>` and `Verdict: pass`.
  A writer's comment with another verdict, or with more than one value, stops the request.
- `scripts/vercel-ignore.sh` of `main` does not exclude the change.

For the exclusion, the action runs `bash vercel-ignore.sh --classify <source branch>`, with each changed path on standard input and a NUL after each path. A rename gives both paths.
Exit 0 with the output `skip` excludes the change. Exit 1 with the output `build` continues. Each other result stops the request.

GitHub lists a maximum of 300 files in a comparison. At that limit, the action does not exclude the change.

Immediately before the write, the action reads all of these again. If an input changed, it writes nothing.

## Restore checked main

For restoration, make `expected-head` optional in the caller.
Pass `restore-main` to the validation step and the action.
Check for a full commit ID in exactly one of `expected-head` and `restore-main`.
Keep the UUID check for both requests.

Set `queue: max` in the job concurrency group when you enable restoration.
The default queue lets a restoration cancel a pending correction before the action checks the reservation.
Leave `restore-main` empty for a pull request retry.
A dependent test must never start a restoration.

1. Get separate approval for the exact commit and build.
2. Wait until the current review releases the address.
3. Dispatch the caller on `main` as a repository writer.
   Set `pr-number` to the merged pull request and `restore-main` to the full commit ID on main.
4. Check the recorded tree, live assignment, served commit and sign-in before resuming dependent tests.

The action checks the merged pull request and the merge queue jobs for the exact commit before selection and before writing.
The caller and current main must still match that commit.
A restoration uses the same branch history and deployment records as a normal selection.
The merged pull request holds no reservation. A repeat can reuse the deployment.
After a confirmed build failure, use a new UUID, the same approved commit and pull request, and `failed-run-id`.

## An existing branch

If the standing branch predates the workflow, reconcile the branch history and live assignment with the repository owner.
Check for active builds and reviews. Stop if any operation remains unresolved.
Pin the confirmed commit as a literal `initial-tip` in the trusted caller on `main`.
Never take this value from a pull request or a dispatch input.

Without a selection record, the action requires that exact tip and a successful deployment status.
The first selection creates a child commit even when the trees match. It never treats the old deployment as a review.
A recorded selection takes precedence over the pin. Remove the pin after the first successful selection.
If the records expire and someone restores the old commit, a remaining pin would let the workflow accept it again.

## The write

- For a new branch, the action makes a distinct commit with the source tree and the source commit as its parent.
- If it exists, the action makes one commit with the source tree, the source author and the current tip as its only parent.
  GitHub compares the current tip with the expected tip during the write. The action never forces a push and never deletes a branch.
- The action reuses a recorded selection only when the current tip has the source tree and its build passed.

The first selection reserves the address for two hours. A correction or a repeat keeps that time.
A return to draft or a closure ends the reservation, also if the pull request is ready again.
An explicit request for another pull request fails. It names the holder and the expiry.
Only earlier callers can select a correction for the holder during a competing request.

## Records

Each selection publishes two artifacts of the run, which GitHub keeps for up to 90 days.

| Artifact | File | When |
| --- | --- | --- |
| `preview-intent-<runId>-<attempt>` | `intent.json` | Before the write, or before a reuse. |
| `preview-outcome-<runId>-<attempt>` | `outcome.json` | After the action read the branch again, and before it waits for the build. |

Both files have these keys. Only `outcome.json` has `outcome`.

| Key | What it is |
| --- | --- |
| `repository` | The owner and the name. |
| `runId`, `attempt`, `pr` | Numbers. |
| `requestId` | The UUID for an explicit request. Earlier records omit it. |
| `workflowSha` | The commit that supplied the caller. |
| `decision` | `write` or `reuse`. Reuse needs a completed outcome before the reservation changes. |
| `base` | The commit of `main` whose rules the action used. |
| `head`, `tree` | The source commit and its tree. |
| `priorTip` | The tip before the write that made `tip`, or `null` if that write created the branch. A reuse keeps this value. |
| `tip` | The intended tip. In an outcome of `not-written`, the tip at selection or refusal, or `null`. |
| `expiresAt` | The end of the reservation, in UTC. |
| `outcome` | `written`: the branch was at the intended tip. `not-written`: this run moved nothing. |

An intent without an outcome means that the result of that run is not known.
To use a record, check that its run is a run of `preview-ready.yml` from `pull_request_target`, or from `workflow_dispatch` on `main`. Another workflow can upload an artifact with the same name.
A run can fail after it published `written`, because the build failed or because the request was for a different pull request. Read the record, and not the conclusion of the run.

### Explicit request results

After success, `preview-result-<runId>-<attempt>` contains `result.json`.
It gives `repository`, `runId`, `attempt`, `requestId`, `pr`, `head`, `decision`, `tip` and `reason`.
The field `replay` is true when the action returns an earlier decision.
Use `selectedRunId` and `selectedAttempt` to find the original intent and outcome.
For an exclusion, both values and the tip are null. The reason explains the exclusion.

If the dispatch response is lost, find the run by its exact name on `main`.
Do not dispatch the same UUID again. Multiple runs with one UUID make recovery ambiguous.

For a repeated UUID, the action checks that the pull request still has the requested head.
It returns the recorded selection or exclusion without another branch write or reservation.
It proves no current address assignment. Check the live deployment before using a link.
For a correction or a confirmed failed build, send a new UUID and the current head.

## Recovery

If the response is missing, find the original run. Do not send another request.
For each new explicit request, use a new UUID, the pull request number and the current head.
For an approved restoration, use the merged pull request number and the approved main commit instead of the head.
Omit `failed-run-id` unless the build failed or Vercel skipped it.

| Failure | What to do |
| --- | --- |
| A check, a review or an input failed | Correct it. Send a new request. |
| Another pull request holds the address | Wait for the time in the message, or return that pull request to draft. Send a new request. |
| The build failed or Vercel skipped it | Send a new request with the `failed-run-id` in the message. |
| A run stopped before its outcome | Stop for reconciliation. A missing outcome blocks the next write. |
| GitHub refused the write | Read the message. Do not add permissions. The built-in token cannot write a change of a workflow file. |
| The build has no known outcome | Read the deployment in Vercel. Wait for a definite result before a new request. |

The message `Unresolved operation` names a branch or a run that no record explains. Examples are a manual push, an expired record and [a branch that predates the workflow](#an-existing-branch).
Stop new requests. Check the live assignment, outstanding builds, branch history and the trusted run records.

Do not delete the branch or force a push. If the records cannot prove the current tip, keep the existing deployment path.
Compare the tip, parent and tree with the intent and the deployed commit.
Ask the repository owner to resolve any gap. A pin cannot override a missing outcome.
If no applicable records remain after reconciliation, follow [An existing branch](#an-existing-branch).

### Return to automatic selection

Restore the earlier triggers on the selector that reads both record formats.
Omit `expected-head` and `request-id` in the automatic caller.
Change the approved caller hash for the exact workflow before use.
After an explicit intent, an earlier selector rejects the extra key even when the write failed.

## Options not taken

### Automatic branch builds with draft pull requests

An author can share unfinished work early.
Vercel can build a push before a draft exists, and again while the draft stays open.
Draft status alone cannot control Git builds. The trusted workflow checks the ready state for each selected commit.

### The trigger in a repository brief or declaration

An agent can read a rule in `AGENTS.md`. Automation can read a field in `.digio.json`.
Neither file controls which pushes Vercel builds.
The workflow already reads the deployment path and the required checks. No other tool needs a second declaration of the trigger.

### A separate operator for builds

An exclusive writer can limit who starts a billable build.
A separate account or GitHub App adds an identity and credentials to maintain.
Existing writers can request a Preview.
Another writer can advance the branch, so a reviewer checks the served revision before accepting the result.

### A host that polls GitHub for ready pull requests

A host with write access can advance the standing branch.
Polling depends on the availability of that host. A poll can miss a change of state between two checks.
The explicit request names the commit, and GitHub checks it against the live pull request.

### An automatic build for each ready pull request

A reviewer can open a hosted build without a request. The build can show hosting faults before merge.
Each eligible correction can start a build, also when a local test answers the question of the reviewer.
Request a hosted build when a check needs the host.
If no matching deployment exists, the first reviewer waits for the build.
A merge still waits for each required hosted check on the final revision.

## Limits

- The action has no check of a migration rehearsal. Do not adopt it for a product whose Preview build migrates a shared database.
- The build result is the commit status `Vercel` of the account `vercel[bot]`. That status does not name the branch of the deployment.
  Each write has a distinct commit. The project slug must match the repository name. The operator checks the deployment identifier and branch before sharing a link.
- By default, GitHub keeps one pending job in a concurrency group. A newer request cancels an older pending one. The canceled request needs a dispatch.
- The tests do not prove that Vercel builds a push of the built-in token, or that GitHub accepts `updateRefs` from that token. The first trial must prove both.

## Proof

`ready.test.mjs` uses a fake GitHub that reads and writes a real local Git repository. It needs Git, Bash and Python with PyYAML.

```sh
node --test .github/actions/preview-ready/ready.test.mjs
```
