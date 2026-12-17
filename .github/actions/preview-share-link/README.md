# Preview share link

This action gives the test bench a short-lived share link for one Preview deployment of a Gated product, and takes it back after the run.
A share link opens Vercel Authentication for that one deployment. It opens no other Preview and no Production deployment.
The test bench reads the link from the link vault. The [bench README](../../../bench/README.md) says how.

It has two modes:

- `mint` makes a link with a `ttl` through [`PATCH /aliases/{id}/protection-bypass`](https://vercel.com/docs/rest-api/aliases/update-the-protection-bypass-for-a-url), and writes it to the link vault.
- `revoke` reads the link from the vault, revokes it with `regenerate: false`, and deletes the item.

## Inputs

| Input | Required | What it is |
| --- | --- | --- |
| `mode` | yes | `mint` or `revoke`. |
| `deployment-id` | yes | The Preview deployment, `dpl_...`. A deployment id never changes, so the link opens that build only. |
| `expected-commit` | for `mint` | The commit that the Preview must report. |
| `ttl` | for `mint` | How long the link works, in seconds, from 60 to 86400. |
| `vercel-org-id` | yes | The Vercel team id, `team_...`. |
| `vercel-project-id` | yes | The product's Vercel project id, `prj_...`. |
| `link-vault` | yes | The 1Password vault of share links. |
| `link-item` | yes | The item of the link in that vault. |
| `environments-file` | no | The map of 1Password Environments, relative to the workspace. See [`release-lib`](../release-lib/README.md). |

After `mint`, the outputs are `preview-host`, the Preview's own `<host>.vercel.app`, and `expires-at`. Neither holds the link.

The step sets two values in its environment:

- `OP_SERVICE_ACCOUNT_TOKEN`: the token that reads `<repo>-ci-preview`. The action reads `VERCEL_PREVIEW_TOKEN` from it, as `preview-provision` does.
- `OP_LINK_WRITER_TOKEN`: the token of the service account that writes the link vault.

## What it guarantees

`mint` refuses, names each field that differs and makes no link, if one of these is not true:

- The deployment is `deployment-id` and is of `vercel-project-id`.
- Its target is Preview, and it has no custom environment. The action always refuses a Production deployment.
- Each commit that it reports is `expected-commit`, and it reports at least one.
- It is `READY`, and its URL is a `*.vercel.app` host.
- The vault holds no item named `link-item`. One link at a time exists.

`mint` also refuses a missing `ttl` before any call, because without a `ttl` Vercel makes a link that never expires.

The API page documents no body for the 200 response.
The action reads the fields that Vercel's own [Terraform provider](https://github.com/vercel/terraform-provider-vercel) reads: `protectionBypass`, a map from each secret to its `scope` and `expires`.
If the response holds no single `shareable-link` entry, the action fails with the HTTP status and writes nothing.
An entry with no `expires`, or an `expires` after the `ttl`, does not expire in time.
For that entry, the action revokes the link, fails with the HTTP status and writes nothing.

The link is `https://<deployment URL>/?_vercel_share=<secret>`, the form that the provider builds.
If the vault write fails, the action revokes the new link.
A mint request can fail in transport, or get a 5xx answer or an answer that is not JSON.
Then the action cannot know whether Vercel made a link.
It then fails and asks for a manual revoke. After a 4xx answer, Vercel made no link, so the action fails with that answer only.

`revoke` refuses an item whose `deployment-id` field is another deployment, and a deployment of another project.
If the item's `expires-at` is more than 5 minutes in the past, the link no longer works.
Then `revoke` deletes the item and calls no Vercel API.

If the Vercel API names no such deployment, `revoke` fails and the item stays. Check the deployment, then delete the item by hand.
`revoke` deletes the item only after the response no longer lists the link. If the revoke is not proved, the item stays, so that a rerun can revoke the link.

The action prints no link, secret or token. In both modes, it masks the secret and the link in the job's log.
When `op` fails, the error names its exit code and the first line of its error output. The action replaces the link, the secret and any `_vercel_share` value in that line before it prints it.
No command argument holds the link: the action gives the item to `op` on stdin, through a pipe.
`op` reads a template on stdin only from a pipe. Node gives a child a socket, so the action passes the item through `cat`, and the self-test checks that `op` gets a pipe.
`op` gets the writer token only. The Vercel token goes to the Vercel API only.

## The item

| Field | Holds |
| --- | --- |
| `credential` | The link, a concealed field. The bench reads `op://<link vault>/<link item>/credential`. |
| `deployment-id` | The Preview deployment of the link. |
| `expires-at` | The time that the link stops working, in ISO 8601. |

## The caller's setup

A product calls the action from a workflow on `main` that checks out no PR code. Give these in names only:

- The job runs in the GitHub environment `preview-provision`, which allows `main` only.
  Add the secret `OP_TESTBENCH_LINK_WRITER_TOKEN` beside `OP_PREVIEW_SERVICE_ACCOUNT_TOKEN`.
- A vault for expiring Preview links. Only share it when each workflow can change all the links in it.
- A writer service account that can read, write and delete items only in that vault.
- A read-only account for the bench. Keep the bench credentials in a separate vault that the writer cannot open.
- `VERCEL_PREVIEW_TOKEN` in `<repo>-ci-preview`, which `preview-provision` already uses.

```yaml
- uses: digio-nz/.github/.github/actions/preview-share-link@<commit>
  env:
    OP_SERVICE_ACCOUNT_TOKEN: ${{ secrets.OP_PREVIEW_SERVICE_ACCOUNT_TOKEN }}
    OP_LINK_WRITER_TOKEN: ${{ secrets.OP_TESTBENCH_LINK_WRITER_TOKEN }}
  with:
    mode: mint
    deployment-id: dpl_...
    expected-commit: ${{ inputs.sha }}
    ttl: "14400"
    vercel-org-id: ${{ env.VERCEL_ORG_ID }}
    vercel-project-id: ${{ env.VERCEL_PROJECT_ID }}
    link-vault: <link-vault>
    link-item: <repo>.bench
```

For a shared vault, prefix the item with the repository name in the workflow.
Use `<repo>.<link-item>` for custom names too. A prefix prevents name collisions. It does not restrict access.

Before the action, the job checks out `main` and installs Node 24 or later and the 1Password CLI, as `release-lib` says.
Run `revoke` with the same `deployment-id`, `link-vault` and `link-item` after the bench run.
Give the workflow a `concurrency` group for each `link-item`, so that one mint and its revoke run at a time.

## Proof

`share-link.test.mjs` uses a fake Vercel API and a fake vault. It proves these:

- The allowed path makes one link with the `ttl` and writes it on stdin.
- A Production deployment, another project, another commit, a deployment that is not ready and a missing or wrong `ttl` each get no link.
- A response with no link, two links or a link that outlives the `ttl` fails with the HTTP status.
- A revoke that the response does not prove keeps the item.
- No log line and no `op` argument holds the secret.
- A failed vault write names the first line of `op`'s error, with the link and the secret withheld.

It does not prove live behaviour. The live steps of phase 4 of #86 prove these:

- the 200 body, and a deployment id as the `{id}` of the API
- the `op` CLI with the item on stdin, `--reveal` and the writer service account

```sh
node --test '.github/actions/preview-share-link/*.test.mjs'
```

Exit codes: 0 success, 1 a finding, 2 invalid usage or configuration, 3 an external API failure.
