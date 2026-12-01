# Deploy check

This action checks a deployed host of a Gated product from outside, the way a user reaches it.
A release runs it two times: on the staged deployment's own `*.vercel.app` host before the promotion, and on the Production domain after it.
The [release brief](https://github.com/digio-nz/digio-michelin/blob/main/briefs/release.md#protected-deployments) owns the rules for the bypass secret. [`release-lib`](../release-lib/README.md) says how the actions get their secrets.

## Inputs

| Input | Required | What it is |
| --- | --- | --- |
| `host` | yes | The staged deployment's own host, `<name>.vercel.app`, or the Production domain. For the staged deployment, give the `deployment-host` output of `production-build`. |
| `deployment-id` | no | The deployment that a `*.vercel.app` host must be. The release gives the `deployment-id` output of `production-build`, so that it checks the deployment that it promotes. |
| `expected-commit` | yes | The commit that the host must serve. |
| `vercel-org-id` | yes | The Vercel team id, `team_...`. |
| `vercel-project-id` | yes | The Vercel project id, `prj_...`. |
| `product-check` | no | An executable file in `working-directory` that runs the product's own checks. |
| `attempts` | no | How many times to run the checks, 20 seconds apart, before the step fails. The default is 1. Use 5 for the domain after a promotion. |
| `working-directory` | no | The directory that the product check runs in, relative to the workspace. The default is the workspace. |
| `environments-file` | no | The map of 1Password Environments, relative to the workspace. See `release-lib`. |

Secrets, for a `*.vercel.app` host only: `VERCEL_PROMOTE_TOKEN` from `<repo>-ci-release` and `VERCEL_AUTOMATION_BYPASS_SECRET` from `<repo>-ci-maintenance`.
A custom domain gets neither.

## The bypass secret

Vercel Authentication protects a staged deployment. The bypass secret passes it.

1. The action asks the Vercel API for the deployment at the host. The deployment must be of `vercel-project-id`, and its URL or one of its aliases must be the host. When `deployment-id` is set, the deployment must be that one. If not, the check fails, names the host and sends nothing to it.
2. The action starts a proxy on `127.0.0.1`. The proxy is the only code that holds the secret.
   It sends each request to `https://<host>` only, with the header `x-vercel-protection-bypass`, and follows no redirect.
   It removes a bypass header that a caller sends.
   It replaces the secret with `<bypass secret>` in each response that it returns.
3. The shared checks and the product check reach the host through the proxy, at `DEPLOY_ORIGIN`. Neither gets the secret or the Vercel token.

The action never sends the secret to a host that is not `*.vercel.app`. If the secret is set for a custom domain, the check stops before any request.
No command argument holds the secret.

## What it checks

1. Vercel serves `/`: the response has `server: Vercel` and an `x-vercel-id` header.
2. `/api/healthz` answers HTTP 200 with `"ok": true`.
3. `/api/healthz` reports `expected-commit` as `build.commit`.
4. The product check exits 0.

## The product check

A product puts its own checks in an executable file. Examples are the sign-in redirect, the security headers and a store id.
The action runs the file with these variables:

| Variable | Value |
| --- | --- |
| `DEPLOY_ORIGIN` | The proxy, `http://127.0.0.1:<port>`. Send each request to the host through it. |
| `DEPLOY_HOST` | The host. A redirect from the host names it, not the proxy. |
| `DEPLOY_TARGET` | `deployment` for a `*.vercel.app` host, `domain` for a custom domain. |
| `EXPECTED_COMMIT` | The commit that the host must serve. |

The file must not send a request to `DEPLOY_HOST` directly, except a check of TLS, which needs no secret.
It has a maximum of 300 seconds.

Keep the product check in the checkout of `main`, the default working directory.
A rollback to an older commit then runs the current check.
If the check needs a file of the released source, it reads the file from the checkout of the released commit.

## Use in a scheduled job

A scheduled job that sends the bypass secret must first run the host check:

```sh
VERCEL_TOKEN=... VERCEL_ORG_ID=team_... VERCEL_PROJECT_ID=prj_... \
  node .github/actions/deploy-check/deploy-check.mjs host <name>.vercel.app
```

Exit 0 prints `deployment_id=` and `target=`. Exit 1 names the host, and the job must then send nothing.
After exit 0, send the secret from a header file, never in an argument, and mask it in the output.
To run all the checks, use `deploy-check.mjs check <host>` with the same variables as the action.

## Proof

`deploy-check.test.mjs` uses a fake Vercel API and a local server in place of the host.
It proves that no request reaches a host that the API does not name, and that a custom domain gets no bypass header.
It does not prove live Vercel behaviour.

```sh
node --test .github/actions/deploy-check/deploy-check.test.mjs
```

Exit codes: 0 success, 1 a finding, 2 invalid usage or configuration, 3 an external API failure.
