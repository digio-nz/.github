# Deploy check

This action checks a deployed host of a Gated product from outside, the way a user reaches it.
A release runs it two times: on the staged deployment's own `*.vercel.app` host before the promotion, and on the Production domain after it.
The [release brief](https://github.com/digio-nz/digio-michelin/blob/main/briefs/release.md#protected-deployments) owns the rules for protected deployments. [`release-lib`](../release-lib/README.md) says how the actions get their secrets.

## Inputs

| Input | Required | What it is |
| --- | --- | --- |
| `host` | yes | The staged deployment's own host, `<name>.vercel.app`, or the Production domain. For the staged deployment, give the `deployment-host` output of `production-build`. |
| `deployment-id` | for a `*.vercel.app` host | The deployment that the host must be. Give the `deployment-id` output of `production-build`, so that the release checks the deployment that it promotes. |
| `expected-commit` | yes | The commit that the host must serve. For a `*.vercel.app` host, the Vercel API must also report this commit for the deployment. |
| `oidc-audience` | for a `*.vercel.app` host | The audience of the product's Trusted Sources rule. See [The caller's setup](#the-callers-setup). |
| `vercel-org-id` | yes | The Vercel team id, `team_...`. |
| `vercel-project-id` | yes | The Vercel project id, `prj_...`. |
| `product-check` | no | An executable file in `working-directory` that runs the product's own checks. |
| `attempts` | no | How many times to run the checks, 20 seconds apart, before the step fails. The default is 1. Use 5 for the domain after a promotion. |
| `working-directory` | no | The directory that the product check runs in, relative to the workspace. The default is the workspace. |
| `environments-file` | no | The map of 1Password Environments, relative to the workspace. See `release-lib`. |

For a `*.vercel.app` host, the action reads `VERCEL_PROMOTE_TOKEN` from `<repo>-ci-release` and sends it to the Vercel API only, to check the host.
The host itself gets only the job's GitHub OIDC token, after that check.
For a custom domain, the action reads no secret and mints no token.

## The OIDC token

Vercel Authentication protects a staged deployment.
A [Trusted Sources](https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/trusted-sources) rule of the product's Vercel project lets the release job through.
The job sends its GitHub OIDC token in the header `x-vercel-trusted-oidc-idp-token`.
There is no bypass secret and no other way through. If Vercel refuses the token, the check fails.

1. The action asks the Vercel API for the deployment at the host. It refuses the host if one of these is not true, names each field that differs and sends nothing to the host:
   - The deployment is `deployment-id`.
   - The deployment is of `vercel-project-id`.
   - Its target is `production`.
   - Each commit that it reports is `expected-commit`, and it reports at least one.
   - The host is the deployment's own URL. An alias can move to another deployment, so the action refuses an alias.
2. After the match, the proxy asks GitHub for the job's OIDC token, for `oidc-audience`, before its first request. It masks the token in the job's log before it uses it.
3. The action starts a proxy on `127.0.0.1`. The proxy holds the token, and the action gives no other process the token.
   It sends each request to `https://<host>` only, with the OIDC header, and follows no redirect.
   It mints a new token when the current token has less than one minute left.
   It removes an OIDC header or a bypass header that a caller sends, and never sends `x-vercel-protection-bypass`.
   It replaces each token with `<OIDC token>` in each response that it returns.
4. The shared checks and the product check reach the host through the proxy, at `DEPLOY_ORIGIN`.
   Their environments do not hold the token, the Vercel token or the variables that let a process mint a token.
   If GitHub gives no token, the check fails with that error, before the product check or after it. A product check that passes does not hide the error.
   The product check runs as the same user as the action, so this is not a boundary. Take the product check only from a reviewed commit of `main`, as [The product check](#the-product-check) says.

The action never sends a token to a host that is not `*.vercel.app`. It refuses a `*.vercel.app` host with more than one label before `.vercel.app`. For a custom domain, it mints no token and asks no API.
No command argument holds a token.

## The caller's setup

The release job needs these, in names only:

- `permissions: id-token: write` on the release job, and `environment: Production`.
- A Trusted Sources rule on the product's own Vercel project, set through the [Update Project API](https://vercel.com/docs/rest-api/projects/update-an-existing-project) under `trustedSources.oidcProviders`.
  The issuer is `https://token.actions.githubusercontent.com`. Keep each claim in one rule, so that each claim must match:

  | Claim | Value |
  | --- | --- |
  | `aud` | The value of `oidc-audience`. |
  | `repository` | `digio-nz/<repo>` |
  | `workflow_ref` | `digio-nz/<repo>/.github/workflows/release-manual.yml@refs/heads/main` |
  | `ref` | `refs/heads/main` |
  | `environment` | `Production` |

  The rule's `to.slugs` is `["production"]`.
- Give each product its own audience. Do not use GitHub's default audience `https://github.com/<owner>`, because a rule that the dashboard makes accepts it.

The dashboard field "Workflow" matches the `workflow` claim, which is the name of the workflow, not its file. Use `workflow_ref` through the API.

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

The file must not send a request to `DEPLOY_HOST` directly, except a check of TLS, which needs no token.
It has a maximum of 300 seconds.

The path in `product-check` is relative to `working-directory`, so the caller selects the commit that the check comes from:

- From the checkout of `main`, a rollback to an older commit runs the current check. Use this when the check holds for each older commit.
- From the checkout of the released commit, a rollback runs the check of that commit. Use this when a later commit can add a check that an older one does not pass.
  Check out the released commit into its own folder, and give the path in that folder. FC Dispatch checks it out into `released/` and gives `released/scripts/deploy/product-check.sh`, before and after the promotion.

## Proof

`deploy-check.test.mjs` uses a fake Vercel API, a fake GitHub token endpoint and a local server in place of the host. It proves these:

- A host that matches gets the token, for the audience, on each request, and only after the match.
- A host of another project, another commit, a Preview target, another deployment or a custom domain gets no request, and the action mints no token.
- No log line and no environment of the product check holds the token.
- No request carries `x-vercel-protection-bypass`, even when the step's environment or a caller holds a value.

It does not prove live Vercel behaviour, such as how Vercel classes a staged deployment for a rule.

```sh
node --test .github/actions/deploy-check/deploy-check.test.mjs
```

Exit codes: 0 success, 1 a finding, 2 invalid usage or configuration, 3 an external API failure.
