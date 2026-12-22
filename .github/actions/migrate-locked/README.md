# Migrate locked

`migrate-locked.mjs` migrates the database of a Gated product from a product checkout.
It runs the product's migration script under a session advisory lock, so two migrations of one database run one after the other.
The [release brief](https://github.com/digio-nz/digio-michelin/blob/main/briefs/release.md#migrations) owns the migration rule. [`release-lib`](../release-lib/README.md) says how the actions get their secrets.

The release and Preview callers use the same lock key:

- The action migrates the Production database in a release.
- The [standing Preview workflow](../preview-provision/README.md) migrates before requesting the build.
  Its `beforeMigrate` callback checks the provider assignment, commit, endpoint and rehearsal against the ledger on the locked session.
  If the callback throws, the script closes the session before it starts the migration command.
  After the command succeeds, `afterMigrate` checks the final ledger on that session before the script releases the lock.
  A failed check stops the build.
- For products with build-time migration, the Vercel build runs the script. See [In a Preview build](#in-a-preview-build).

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
The action gives it to the script as `MIGRATE_DATABASE_URL`.

## What the script does

The script reads these values from its environment:

| Name | Required | What it is |
| --- | --- | --- |
| `MIGRATE_DATABASE_URL` | yes | The direct URL of the database to migrate. |
| `LOCK_KEY` | yes | The product's advisory lock key. |
| `NPM_SCRIPT` | no | The npm script. The default is `db:migrate`. |
| `MIGRATIONS_FOLDER` | no | The migrations folder. The default is `drizzle`. |

1. It refuses to run when `VERCEL_ENV` is `production`. A Vercel Production build never migrates. The release workflow does.
2. It refuses a URL whose host contains `-pooler`, and a URL with a `host` or `hostaddr` query parameter. A transaction-mode pooler does not hold a session between statements, so the lock would not hold.
3. It connects, logs the database host only, and takes `pg_advisory_lock(<lock-key>)`.
4. It reads the drizzle ledger, `drizzle.__drizzle_migrations`.
5. It runs `npm run <npm-script>` with `DATABASE_URL` set to the direct URL. It removes `MIGRATE_DATABASE_URL`, `DATABASE_URL_UNPOOLED` and `DATABASE_URL_DIRECT` from the script's environment, so that no other URL overrides it.
6. It reads the ledger again and logs the tag of each migration that the script applied.
7. It releases the lock. If a step fails, the end of the session releases the lock.

The script runs in its own process group.
If the session that holds the lock fails or closes, the lock is gone. A SIGINT or SIGTERM to `migrate-locked.mjs` has the same result.
It then sends SIGTERM to the group, and SIGKILL after 5 seconds. It waits until each process has exited, and fails.
If a process outlives SIGKILL, it fails and names the group.

If the stop comes while it waits for the connection or the lock, the session ends at once and the script does not start.
If the script exits but leaves a process running, it stops that process and fails.

A process of the group counts as running when `/proc/<pid>/stat` gives its group and a state other than `Z` (zombie) or `X` (dead).
A zombie has exited and runs no code. It stays in its group until its parent reaps it. In a Vercel build container, PID 1 does not reap orphans.

If the script cannot read `/proc`, it fails. It does not treat the group as stopped. The script runs on Linux only.

A failed migration stops the release before the promotion, and stops the Preview build.
The product owns its migration files, its journal checks and the connection settings of its migration script.

## In a Preview build

A Vercel build cannot run a GitHub action, so the Preview build fetches the script and runs it.
The script needs two files and no other: `migrate-locked/migrate-locked.mjs` and `release-lib/common.mjs`. It needs Node 24 or later.

The product pins three values:

- The commit of this repository. Use the commit that the product's release workflow pins for `migrate-locked`.
- The sha256 of each of the two files at that commit.

Change the three values and the release workflow's pin in one PR.

The Preview build does these steps, in this order, and stops at the first failure:

1. Run the Preview's database guard, `scripts/preview/database-guard.mjs`. See [`preview-provision`](../preview-provision/README.md).
2. Fetch the two files from `raw.githubusercontent.com` at the pinned commit. Keep the folder layout, because `migrate-locked.mjs` imports `../release-lib/common.mjs`.
3. Check each file against its pinned sha256. A failed fetch or a mismatch stops the build and names the file.
4. Run `migrate-locked.mjs` from the product checkout, with these values:
   - `MIGRATE_DATABASE_URL`: the direct URL of the Preview's database, not the pooler URL.
   - `LOCK_KEY`: the same key as the release workflow's `lock-key`.
   - Each value that the product's migration script needs to run DDL on a remote database, for example `ALLOW_REMOTE_DDL=1`.

For example, in a Bash build script:

```bash
set -euo pipefail
node scripts/preview/database-guard.mjs
ref=<commit>
dir=$(mktemp -d)
for file in migrate-locked/migrate-locked.mjs release-lib/common.mjs; do
  mkdir -p "$dir/${file%/*}"
  curl -fsS --retry 3 -o "$dir/$file" "https://raw.githubusercontent.com/digio-nz/.github/$ref/.github/actions/$file" ||
    { echo "could not fetch $file at $ref" >&2; exit 1; }
done
(cd "$dir" && sha256sum --check --strict - <<EOF
<sha256>  migrate-locked/migrate-locked.mjs
<sha256>  release-lib/common.mjs
EOF
)
MIGRATE_DATABASE_URL="$DATABASE_URL_UNPOOLED" LOCK_KEY=<lock-key> ALLOW_REMOTE_DDL=1 \
  node "$dir/migrate-locked/migrate-locked.mjs"
```

`sha256sum --check` prints `FAILED` after the name of a file that does not match, and exits 1.

## Proof

`migrate-locked.test.mjs` uses a fake `pg` client. It also runs the script from a folder that holds only the two fetched files.
It proves that a group that holds only an unreaped zombie passes, and that a group with a running process fails.

`migrate-locked.db.test.mjs` runs two migrations at once against a disposable Postgres. It proves that the second waits for the first and then applies nothing.
It needs `MIGRATE_LOCKED_TEST_URL` and `MIGRATE_LOCKED_PG`, a folder that holds `node_modules/pg`. Without them it fails. `check-migrate-locked.yml` supplies both.

`release-lib/wiring.test.mjs` proves that the action gives `PRODUCTION_DATABASE_URL_UNPOOLED` to the script as `MIGRATE_DATABASE_URL`.

```sh
node --test .github/actions/migrate-locked/migrate-locked.test.mjs
```
