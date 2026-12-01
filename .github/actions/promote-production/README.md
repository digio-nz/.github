# Promote production

This action moves the Production domain of a Gated product to a staged Production deployment, without a rebuild.
It calls the Vercel REST API, because a project-scoped token cannot run the Vercel CLI.
The [release brief](https://github.com/digio-nz/digio-michelin/blob/main/briefs/release.md#the-gated-path) sets when the release promotes. [`release-lib`](../release-lib/README.md) says how the actions get their secrets.

## Inputs

| Input | Required | What it is |
| --- | --- | --- |
| `deployment-id` | yes | The staged deployment, `dpl_...`. `production-build` gives it as `deployment-id`. |
| `vercel-org-id` | yes | The Vercel team id, `team_...`. |
| `vercel-project-id` | yes | The Vercel project id, `prj_...`. |
| `production-domain` | yes | The Production domain. |
| `environments-file` | no | The map of 1Password Environments. See `release-lib`. |

Secret: `VERCEL_PROMOTE_TOKEN` from `<repo>-ci-release`.

## What it does

1. It reads the deployment. The deployment must be of this project, have the target `production`, be `READY`, and not be in a rolling release. `production-build` uses the same rule. If not, the action stops and writes nothing.
2. It requests the promotion. A conflict (HTTP 409) can mean that the deployment is already current, so step 3 decides.
3. It reads the project's Production target and the domain's alias every 5 seconds, for a maximum of 300 seconds. Both must name the deployment.
   If the alias is missing (HTTP 404), the action reads it again, as on a project's first promotion.
4. Whatever the result of steps 2 and 3, it sets `autoAssignCustomDomains` to `false` and reads it back. If the value is not `false`, it fails, so that a merge to `main` never takes the domain. If step 3 also failed, the error names both.

## Refusals

A refusal is one line on stderr, `[promote-production] REFUSED [<condition>] <what it found>`.
The conditions are `input`, `deployment`, `promotion` and `auto-assign`.

Exit codes: 0 success, 1 a finding, 2 invalid usage or configuration, 3 an external API failure. An API failure does not print the response.

## Proof

`promote-production.test.mjs` uses a fake Vercel API. It does not prove live behaviour.

```sh
node --test .github/actions/promote-production/promote-production.test.mjs
```
