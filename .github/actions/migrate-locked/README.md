# Migrate locked

This action migrates the Production database of a Gated product from the checkout of the released commit.
It runs the product's migration script under a session advisory lock, so two migrations of one database run one after the other.
The [release brief](https://github.com/digio-nz/digio-michelin/blob/main/briefs/release.md#migrations) owns the migration rule. [`release-lib`](../release-lib/README.md) says how the actions get their secrets.

## What a product does before the step

1. Check out the released commit in its own folder, for example `promoted`.
2. Install that commit's dependencies there. The action uses the checkout's own `pg` package and migration script.

## Inputs

| Input | Required | What it is |
| --- | --- | --- |
| `working-directory` | yes | The checkout of the released commit, relative to the workspace. |
| `lock-key` | yes | The product's advisory lock key, a 64-bit integer. Use the key that the product's Preview builds take. |
| `npm-script` | no | The npm script that applies the migrations to `DATABASE_URL`. The default is `db:migrate`. |
| `migrations-folder` | no | The folder of the drizzle migrations, relative to the checkout. The default is `drizzle`. |
| `environments-file` | no | The map of 1Password Environments, relative to the workspace. See `release-lib`. |

Secret: `PRODUCTION_DATABASE_URL_UNPOOLED` from `<repo>-ci-release`. It must be the direct URL, not the pooler URL.

## What it does

1. It refuses a URL whose host contains `-pooler`, and a URL with a `host` or `hostaddr` query parameter. A transaction-mode pooler does not hold a session between statements, so the lock would not hold.
2. It connects, logs the database host only, and takes `pg_advisory_lock(<lock-key>)`.
3. It reads the drizzle ledger, `drizzle.__drizzle_migrations`.
4. It runs `npm run <npm-script>` with `DATABASE_URL` set to the direct URL. It removes `PRODUCTION_DATABASE_URL_UNPOOLED`, `DATABASE_URL_UNPOOLED` and `DATABASE_URL_DIRECT` from the script's environment, so that no other URL overrides it.
5. It reads the ledger again and logs the tag of each migration that the script applied.
6. It releases the lock. If a step fails, the end of the session releases the lock.

The script runs in its own process group.
If the session that holds the lock fails or closes, the lock is gone. A SIGINT or SIGTERM to the action has the same result.
The action then sends SIGTERM to the group, and SIGKILL after 5 seconds. It waits until each process has exited, and fails the release.
If a process outlives SIGKILL, the step fails and names the group.

If the stop comes while the action waits for the connection or the lock, the session ends at once and the script does not start.
If the script exits but leaves a process running, the action stops that process and the step fails.

A failed script stops the release before the promotion.
The product owns its migration files, its journal checks and the connection settings of its migration script.

## Proof

`migrate-locked.test.mjs` uses a fake `pg` client.
`migrate-locked.db.test.mjs` runs two migrations at once against a disposable Postgres. It proves that the second waits for the first and then applies nothing.
It needs `MIGRATE_LOCKED_TEST_URL` and `MIGRATE_LOCKED_PG`, a folder that holds `node_modules/pg`. Without them it fails. `check-migrate-locked.yml` supplies both.

```sh
node --test .github/actions/migrate-locked/migrate-locked.test.mjs
```
