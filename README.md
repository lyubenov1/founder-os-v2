# FounderOS

You may read this source. No permission is given to use, copy or modify it: it is proprietary, all rights reserved (see [LICENSE](LICENSE)). Outside contributions are not accepted.

FounderOS is a local-first application that runs on your own machine. Today it provides:

- owner sign-in with a one-time code from your terminal, and first-run setup;
- projects, each with its own chat, documents, signals, opportunities, venture and leads;
- a Markdown workspace outside the source tree, with editing, earlier revisions and search;
- chat with branches, background runs, cancellation, single-use approvals and a record of the documents each run was given;
- signals: outside text you paste, with claims, evidence and your own assessment;
- an opportunity pipeline with stage decisions, scoring, hypotheses and experiments;
- one venture per project, started from a validated opportunity, with tasks, milestones, decisions and metrics you enter or import as CSV;
- companies, contacts and leads you enter, with do-not-contact marks and outreach drafts you approve, send yourself and record;
- proposed changes to documents, written only after you approve them;
- run and approval history, an overview, a read-only doctor command, and backups that are checked by loading them.

## Status

- **Chat with an AI model is off until you turn it on.** It works with Codex and your own ChatGPT plan, and was tested only with codex-cli 0.180.0 on a Mac with Apple silicon; anything else is refused. The [steps](docs/LOCAL_DEVELOPMENT.md#chatgpt-plan-connection) say how. The built-in test provider replays scripted answers and needs no account.
- Codex can read only the run's own directory and system folders, with the [limits listed there](docs/PROVIDER_COMPATIBILITY.md#read-isolation). Live chat works in several projects, but only in one at a time. Claude is not supported yet.
- Remote inference sends your prompts and any included context to the provider.
- This project is not affiliated with or endorsed by OpenAI or Anthropic. Codex, ChatGPT and Claude are their owners' trademarks.

## Development setup

These steps are for the owner and for people with written permission, because the [licence](LICENSE) allows no other use.

It runs on macOS or Linux. You need Git, Node.js 24.24.0 ([`.node-version`](.node-version)), pnpm 10.34.9 ([`package.json`](package.json)) and Docker Engine 25 or later (on Linux, 28 or later) with Compose 2.24 or later. No provider account is needed.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm local:setup   # creates .env, starts and migrates the database, creates the workspace
pnpm local:dev     # web app and worker; open the printed address
```

In a second terminal, `pnpm auth:code` prints the sign-in code. `pnpm local:doctor` reports problems and fixes. See [local development](docs/LOCAL_DEVELOPMENT.md#local-setup).

To try chat, start with `FOUNDEROS_FIXTURE_PROVIDER=1 pnpm local:dev` and send `fixture:stream`.

## Daily use

- **Start:** `pnpm local:dev`. After a restart of the computer, start Docker first.
- **Stop:** Ctrl-C stops the web app and worker; the database keeps running until `pnpm db:down`, which keeps its data.
- **Sign in:** `pnpm auth:code` in a second terminal ([sign-in](docs/LOCAL_DEVELOPMENT.md#sign-in)).
- **Back up:** stop web and worker, run `pnpm local:backup`, then prove the copy with `pnpm local:restore-check` ([backup and restore](docs/LOCAL_DEVELOPMENT.md#backup-and-restore)).
- **Update:** make a backup first, then run `pnpm local:setup` as described under [Update](docs/LOCAL_DEVELOPMENT.md#update). `pnpm local:dev` does not apply new migrations to an existing database.

## First change

Start with the [module table](docs/ARCHITECTURE.md#modules) and the [safety rules](docs/ARCHITECTURE.md#safety-rules); [AGENTS.md](AGENTS.md) has the working rules. Tests are in `test/` or beside the source in each package, and in `tests/` for the whole repository. Before you commit:

```sh
pnpm format:check && pnpm build && pnpm lint && pnpm typecheck && pnpm test
```

Integration and browser tests need Docker: see [local development](docs/LOCAL_DEVELOPMENT.md#database).

Dependabot proposes updates of npm packages and GitHub Actions every week. [Its configuration](.github/dependabot.yml) says what to update by hand instead.

## Documentation

- [Architecture and safety rules](docs/ARCHITECTURE.md)
- [Local development](docs/LOCAL_DEVELOPMENT.md)
- [Provider compatibility](docs/PROVIDER_COMPATIBILITY.md)
- [Security](SECURITY.md)
- [Third-party notices](THIRD_PARTY_NOTICES.md)
