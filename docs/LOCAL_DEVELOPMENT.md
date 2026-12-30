# Local development

Setup, the local database, tests and migrations. Run every command from the repository root.

## Local setup

After `pnpm install --frozen-lockfile`, three commands cover the platform; [backups](#backup-and-restore) have their own. None needs a provider or a paid credential.

| Command             | Effect                                                                                                                                                                                                                                                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm local:setup`  | Checks the tools, creates `.env` if needed, starts and migrates the database, creates and registers the workspace, and runs the doctor. Safe to rerun: it never overwrites `.env`, data or files.                                                                                                                                 |
| `pnpm local:dev`    | Starts the database and migrates it only if it is empty, then runs the web app and the worker together. If an earlier database has pending migrations, it stops before changing anything and asks for a backup and `pnpm local:setup`. Ctrl-C stops both; a second Ctrl-C stops them at once. If one exits, the other is stopped. |
| `pnpm local:doctor` | Read-only health report from the last build. Exits nonzero on a failure; with `--expect-running`, also when the web app or worker is not running. For JSON, use `pnpm --silent local:doctor --json`. It never prints passwords or raw driver errors.                                                                              |

To run one process on its own, use `pnpm web:dev` and `pnpm worker:start` in separate terminals. They do not start or migrate the database: run `pnpm db:up` and `pnpm db:migrate` first. For a production build, run `pnpm build` and then `pnpm web:start`. Stopping one leaves the other running and keeps the database, sessions and queued jobs.

App settings such as those in [`.env.example`](../.env.example) can be in `.env` or in the shell; the shell wins. The exception is `FOUNDEROS_WORKSPACE_DIR`: it is read only from `.env`, and a value in the shell is ignored.

### Workspace

The workspace is a private folder for your Markdown files. By default it is a folder for this checkout under `~/.local/share/founderos/workspaces/`. To choose another, pass `--workspace <path>` to the first `pnpm local:setup`, or edit `FOUNDEROS_WORKSPACE_DIR` in `.env` later. Use an absolute path or one starting with `~/`, outside the checkout, not your home folder, without symbolic links, and not shared with another instance. [Documents](ARCHITECTURE.md#documents) says which files the app reads.

The database must know the workspace. `local:setup` and `local:dev` register it; `pnpm db:migrate` alone does not. Until then chat is unavailable and the worker refuses to start.

For an existing folder or database, stop web and worker first and run `pnpm local:setup`. Setup keeps the files as they are and adds only what is missing.

### Sign-in

Run `pnpm auth:code` in a second terminal and paste the code into the page within 10 minutes. A new code replaces the previous one. A session lasts up to 12 hours. Run the command in the folder of the app that is open; a folder without an installation refuses and creates nothing. A page opened through a link on another site is refused; enter its address in the browser instead.

Browsers send cookies to every port of a host. Run other loopback services in the same browser profile only if you trust them.

## Database

PostgreSQL 18.7 with pgvector 0.8.7 runs in Docker Compose, pinned by digest in [docker-compose.yml](../docker-compose.yml). You need a local Docker Engine 25 or later with Compose 2.24 or later; on Linux, Engine 28 or later.

| Command                                | Effect                                                                                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `pnpm db:up`                           | Starts the development database and waits until it is healthy.                                              |
| `pnpm db:down`                         | Stops it and keeps its data volume.                                                                         |
| `pnpm db:migrate`                      | Applies pending migrations. `--test` targets the test instance.                                             |
| `pnpm db:generate --name <change>`     | Generates a migration from schema changes.                                                                  |
| `pnpm db:test:up`, `pnpm db:test:down` | Starts and stops the test database. Its data is in memory; stopping also removes its container and network. |
| `pnpm test`                            | Unit tests; no database needed.                                                                             |
| `pnpm test:integration`                | Integration tests (`*.integration.test.ts`). Run `pnpm build` and `pnpm db:test:up` first.                  |

Integration tests never use the development database. `createTestDatabase()` from `@founderos/database/testing` creates a uniquely named database on the test instance. Create one per test file or test, and call `drop()` in `afterEach` or `afterAll`.

If the development container or network is removed, for example by `docker system prune`, the next `db:up` recreates it on the same volume. If the volume is removed, its data is gone and commands refuse; nothing creates an empty replacement. When the image pin changes, `db:up` replaces the container and keeps the volume, but a new PostgreSQL major version may not read the old data.

### Supported ownership contract

Each checkout has its own containers, volume, network, ports and credentials, recorded in `.founderos/runtime/`. Never edit, copy or delete these files: they hold the only password for the database. The record is valid only for this checkout folder at its present path and for one Docker daemon. If you move or copy the checkout, commands refuse; moving the same folder back makes the record valid again. A restart of the computer does not affect the record. Two copies cannot be told apart from the original, so do not use them beside it: a clone or snapshot of the whole disk volume at the same path, and, if the checkout is itself the top folder of a volume, a copy on another volume mounted at that path. With another daemon, for example after a change of Docker context, setup starts with an empty database and, unless `.env` names a workspace, a new default one; the old data stays where it was. Deleting the checkout does not delete the data volume. If the checkout never had a development database, `pnpm db:test:down` removes the record, and the next start makes a new one. Commands verify the recorded resources before they connect.

- **Do not change, replace or restore these Docker resources by other means** while any FounderOS process or test runs, or after a command has stopped partway. Stop web, worker and tests first, and let the interrupted command finish as described below.
- Nothing unrecorded is adopted, started or removed. A mismatched or foreign object is refused.
- A recorded data volume is never removed or abandoned. If it is missing, or its label or creation time differs, commands refuse and say so. There is no supported recovery: restore a [backup](#backup-and-restore).

Two limits are accepted. A volume replaced between its check and the container's creation can end up referenced by a new, stopped container. And the check does not bind the connection: clients connect to the verified loopback port, not to the container itself.

### Interrupted commands

A killed command needs no manual repair, except [`local:restore`](#restore), which then needs another new checkout. Once nothing it started is still running, run the same command again: it verifies the resources and continues.

- "Another runtime operation is active" means that a process still holds the lock, perhaps a `docker` client left by a killed command. It clears when that process exits. If it never does, end it or restart Docker.
- After an interrupted start, a running database is used as it is. After an interrupted stop, or if the container is not running, the container is removed, and `db:up` creates a new one, so that a late Docker operation cannot act on it. Development data is in the volume and stays; the test database starts empty.
- A create that fails or is killed has an unknown outcome. Its name is abandoned and never used again, and later commands warn about it. An unused object may still appear under that name. No command removes it, and neither its name nor its label proves whose it is, so find out before you remove anything by hand.
- The lock does not cover `vitest` workers. If a test command is killed, stop any that remain.

## Backup and restore

An installation is its **database and its workspace folder**, and they belong together. These commands copy both and check the copy:

| Command                                                | Effect                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm local:backup`                                    | Copies the database and the whole workspace into a new folder in `FOUNDEROS_BACKUP_DIR`. The database must be running. It only reads the installation. It refuses while the web app, the worker or another database client runs; if anything changed during the copy, the backup is marked as failed. |
| `pnpm local:restore-check <backup>`                    | Loads the copy into a database of its own on the in-memory [test instance](#database), compares every table and file, and removes it again. Only then is the backup **proven**. It never connects to the real database.                                                                               |
| `pnpm local:restore <backup> --workspace <new folder>` | Brings a backup into a new checkout: see [Restore](#restore).                                                                                                                                                                                                                                         |
| `pnpm local:doctor`                                    | Says whether the last backup is missing, failed, unknown, not proven or proven, and warns when the newest proven one is over 7 days old.                                                                                                                                                              |

Set `FOUNDEROS_BACKUP_DIR` in `.env` once; there is no default. The folder must exist, belong to you, be closed to others (`mkdir -m 700`) and lie outside every checkout and workspace. On macOS it must be on an APFS volume with FileVault; on other systems nothing checks the encryption. Folders of the usual cloud services are refused, on macOS also Desktop and Documents, but not every synced folder can be recognized. The disk needs free space of twice the installation's size.

- **What a backup holds:** the database dump, the workspace, the commit, a row count and checksum of every table, a checksum of every file, and the names of the settings in use. Your chats and documents are in it in clear.
- **What is left out:** the database password and the records in `.founderos/runtime/`, `.env`, and `sandboxes/<workspace name>` beside the workspace (files that providers worked on). The provider folders set for FounderOS in `.env` or the shell that runs the backup must be outside the workspace; otherwise it is refused.
- **What to know about the copy:** the whole workspace is copied as it is, and it is not searched for passwords, keys or old sign-in folders. The database copy holds hashes of your sessions and of an open sign-in code, not the session tokens or the code, and some settings that the app recorded, such as the workspace path, as part of the sandbox folder of each run, and the model of search by meaning.
- **When:** by hand, always before an update. Back up before you get the new commit, because the backup records the one that is checked out.
- **After a failure:** a check that failed or stopped early leaves the backup not proven, even if an earlier check had proven it. Repeat it once the cause is gone, such as a file that another program added to the copy. Only if the backup folder cannot be written does the earlier result stay; the command says so. A backup whose copying failed cannot be used.
- **Deleting is up to you;** the app never does it. Keeping the newest 4 weekly and 6 monthly ones is enough for most.

Limits: backups on the same computer are lost with it. Other software, such as Time Machine or a sync tool, can copy the folder; encrypt any copy that leaves the computer. Everything entered after the backup is lost on a restore. A proven backup does not show that the app starts with it; only a full restore does, so try one every 3 months and before an update that changes the database. Large installations were not tried, and the check needs enough memory in Docker for the whole database. A check that is killed can leave its copy in the test database: run it again, or stop that database with `pnpm db:test:down`.

### Restore

Restore only into a **new** checkout with a new workspace folder. The command refuses any other, and never touches the old installation.

1. Check out the commit that the backup names (`commit` in its `founderos-backup.json`; update later, see below) and run `pnpm install --frozen-lockfile`. There must be no `.env` yet.
2. Run `pnpm local:restore <path of the backup> --workspace <new absolute path>`. It checks the backup's files, starts a new database, copies the workspace, loads the dump and compares every table and file with the backup.
3. Sign in to providers again and set the settings that it lists, each folder except the one for backups with a new path, never the old one. Then run `pnpm local:setup`, and check your documents and chats before you rely on the copy.

After the comparison and before anything can start, the copy is settled: waiting runs are cancelled, unfinished ones interrupted with unknown side effects, open approvals revoked and you are signed out. The next turn of each chat starts a new provider session. A restore that stops partway, also by Ctrl-C or a kill, leaves a checkout in which nothing starts. Do not use it: restore again into another new checkout and folder, and [remove](#remove-an-installation) the first when you no longer need it.

### Update

Stop both processes, make a backup and prove it, get the new commit, then run `pnpm install --frozen-lockfile` and `pnpm local:setup`, which applies the new migrations (`pnpm local:dev` refuses to start until then); if you use `pnpm web:start`, run `pnpm build` too. If you set up live chat, make sure `FOUNDEROS_CODEX_BIN` names the app's own Codex, as in step 2 of [ChatGPT plan connection](#chatgpt-plan-connection), not one installed for the machine. Migrations only go forward: older code refuses the updated database, so going back means restoring.

### Remove an installation

Use `docker` directly only as described here. This cannot be undone. Everything stays until you delete it yourself:

1. Stop both processes. While the database runs, find its container ID (`pnpm local:doctor` shows its port, `docker ps` the container that publishes it) and note the names of its volume and network: `docker inspect --format '{{range .Mounts}}{{.Name}} {{end}}{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' <container ID>`. Without `--format` the output shows the database password.
2. Run `pnpm db:down`, and `pnpm db:test:down` if you used the test database.
3. Remove exactly these, never with a filter or `prune`: `docker rm <container ID>`, `docker network rm <network>`, `docker volume rm <volume>`. If `db:down` already removed the container, go on with the network.
4. The workspace folder holds your documents, also those that were there before setup: first copy what you want to keep. Then delete the folder, its own `sandboxes/<workspace name>` beside it and this installation's provider folders. **Do not delete `sandboxes/` itself:** all workspaces beside it share it.
5. Delete the checkout. Its commands refuse once the volume is gone.

## Chat without a provider

Start both processes with the test provider: `FOUNDEROS_FIXTURE_PROVIDER=1 pnpm local:dev`. It replays scripted events, contacts nothing and reads no credentials. Send one of these messages:

- `fixture:stream` answers with streamed text;
- `fixture:long` runs until you stop it;
- `fixture:approval` waits for your decision.

If only one process has the flag, the turn is refused or fails.

`pnpm worker:health` exits zero when the worker is healthy; after a crash it reports stale in about 15 seconds.

## Search by meaning

This is off by default, and nothing is installed or chosen for you. To use a local service that accepts `POST` requests in the `/v1/embeddings` shape, set `FOUNDEROS_EMBEDDINGS_URL` (`http://127.0.0.1:...` or `http://[::1]:...`), `FOUNDEROS_EMBEDDINGS_MODEL` and `FOUNDEROS_EMBEDDINGS_DIMENSION`. If you replace the model under the same name, change `FOUNDEROS_EMBEDDINGS_VERSION` too. A changed model, version or dimension starts a new index, and search stays by text until it is complete.

## ChatGPT plan connection

**Connecting a plan does not turn on chat by itself.** Live chat also needs `FOUNDEROS_CHAT_LIVE_PROVIDERS=1`, which the web app checks when you send a message. With several projects, live chat runs in one at a time and a turn in another project waits. It runs only with the tested Codex version and platform, and only with this plan connection. What was tested, and the limits you accept by turning it on, are in [provider compatibility](PROVIDER_COMPATIBILITY.md#read-isolation).

OpenAI documents this sign-in for open-source apps and personal projects that run locally. FounderOS is not open source; use it only for your own local installation.

1. Make `python3` available on the `PATH` of the web app and the worker. It holds the lock on the credential files; without it, plan operations fail.
2. Create two folders for Codex, neither of them your home folder; the Codex home must also be outside `~/.codex`. Then set these for both processes, with absolute paths (`~/` is not accepted here): `FOUNDEROS_CHATGPT_PLAN_DIR`, a directory outside the checkout that the app creates; `FOUNDEROS_CODEX_BIN`, the Codex that `pnpm install` puts in this checkout, `<checkout>/apps/worker/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex` (not a Codex you use for other work: its upgrades would turn chat off); `FOUNDEROS_CODEX_HOME` and `FOUNDEROS_CODEX_ISOLATED_HOME`, the two folders; and `FOUNDEROS_CODEX_BILLING_MODE=plan`. If a folder is missing, the worker does not start and names the Codex settings.
3. In Settings, choose **Continue with ChatGPT** and allow plan usage in the browser. There is no client secret or registration to create.

The plan directory holds credentials in owner-only files. Never commit or share it. The web app signs in and out; only the worker refreshes tokens, and it passes just the access token to the Codex process. Signing out clears the local tokens, then asks OpenAI to revoke the session; Settings says if that was not confirmed.

A saved permission is not proof of access: Settings shows separately what the worker last reported. Without `FOUNDEROS_CHATGPT_PLAN_DIR`, the worker uses the sign-in stored in the dedicated Codex home.

## Browser end-to-end tests

```sh
pnpm exec playwright install chromium   # on Linux, add --with-deps
pnpm test:e2e
```

The suite needs Docker, but no local setup or provider. It builds the app and starts one database server before the first test. Each test gets a fresh database, workspace and web process, which are removed afterwards. The server stops at the end. No container may start or stop while tests run: on Linux that changes the network interfaces of the host, and Chromium then ends requests that are just connecting. Append `--project desktop` or `--project narrow` for one viewport. To reuse the current build, run `pnpm exec playwright test --config tests/e2e/playwright.config.ts`.

It refuses to start if `apps/web` contains `.env`, `.env.local`, `.env.production` or `.env.production.local`, because Next.js would load them. Use a separate checkout then. The root `.env` can stay.

Failure diagnostics are under `test-results/e2e/*/sanitized/`. Open a trace with `pnpm exec playwright show-trace <path-to-trace.zip>`. If the database server does not stop, the suite names the folder that keeps its receipt; see [Interrupted commands](#interrupted-commands).

## Migration rules

Migrations live in `packages/database/migrations`. Only `pnpm db:migrate`, `local:setup`, `local:dev`, `local:restore` and `runMigrations` in tests apply them. Never use `drizzle-kit push` or `drizzle-kit migrate`.

1. **Generate, never hand-number.** Change `packages/database/src/schema.ts` and run `pnpm db:generate --name <verb_object>`. For SQL that Drizzle cannot express, add `--custom` and write it into the generated file.
2. **Commit the set together**: the SQL file, its snapshot, the journal and the schema change. CI fails if they disagree.
3. **Never edit a merged migration.** Add a new one. The runner hashes the exact bytes and refuses a database whose applied migrations have changed, so SQL files keep LF line endings on every platform.
4. **Forward only, no silent data loss.** A migration that drops or rewrites data needs a plan agreed before it is written. Tests reject `DROP SCHEMA` and `DROP DATABASE`.
5. **One logical change each.** Each migration runs in its own transaction; if one fails, the earlier ones stay applied. A new enum value can be used only in a later migration, and statements that cannot run in a transaction, such as `CREATE INDEX CONCURRENTLY`, are not allowed.

### When two branches add migrations

Migrations are ordered by generation time, and the runner refuses one older than the latest applied. The branch that merges second resolves it:

1. Rebase on `main`. Take `main`'s journal and snapshots, and delete your own generated migration files.
2. Run `pnpm db:generate --name <same name>` again.
3. Rerun the unit and integration tests. If your development database already applied the old version, the runner reports it. Do not reset it with raw Docker commands: keep the volume and decide how to recover its data first.
