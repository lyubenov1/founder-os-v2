# Provider compatibility

What each agent provider has been shown to do with FounderOS. This covers providers the application runs, not the tools used to develop it. The state of each capability, with its evidence, is in [`declarations.ts`](../packages/providers/src/declarations.ts).

**Evidence labels.** **Live**: exercised against the installed runtime. **Fixture**: replayed from recorded or synthetic data; no provider called. **Schema**: declared by the protocol schema only, which does not show that it works.

## Runtimes

| Provider         | Runtime checked                       | Auth used                                              | Billing mode              |
| ---------------- | ------------------------------------- | ------------------------------------------------------ | ------------------------- |
| Codex App Server | codex-cli 0.179.0, macOS arm64, stdio | Synthetic plan token, fake model on 127.0.0.1          | None; no provider called  |
| Codex App Server | codex-cli 0.176.0, macOS arm64, stdio | Native Codex ChatGPT sign-in in a dedicated Codex home | ChatGPT plan              |
| Codex App Server | codex-cli 0.176.0, macOS arm64        | This app's own Sign in with ChatGPT                    | Sign-in only; no turn run |
| Codex App Server | codex-cli 0.174.0, macOS arm64, stdio | Native Codex ChatGPT sign-in in a dedicated Codex home | ChatGPT plan              |
| Claude Code      | —                                     | —                                                      | Not supported             |

Codex is declared available, which means that a worker can use it once you configure it; live chat is still refused (see [read isolation](#read-isolation)). API-key billing can be configured but has not been checked live.

## Codex App Server

Every live model turn that completed used the native Codex sign-in. Rows without 0.176.0 were not repeated on that version.

| Behavior                       | Evidence      | Runtime          | Result                                                                                                                                                                                                  |
| ------------------------------ | ------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Threads and streaming          | Live          | 0.174.0, 0.176.0 | Text arrives in parts; a follow-up turn recalls the earlier one.                                                                                                                                        |
| Resume in a new process        | Live          | 0.174.0, 0.176.0 | Context kept. After a process was killed during a turn (0.174.0 only), that turn reads as `interrupted`; what it had already done is unknown.                                                           |
| Interrupt                      | Live          | 0.174.0, 0.176.0 | The turn ends as `interrupted`.                                                                                                                                                                         |
| Read-only command              | Live          | 0.174.0          | Runs without asking for approval.                                                                                                                                                                       |
| Command approval               | Live          | 0.174.0, 0.176.0 | A denied command did not run. Accepting once ran it (0.174.0 only).                                                                                                                                     |
| File-change approval           | Live          | 0.174.0          | Accepting wrote the file; declining did not.                                                                                                                                                            |
| Permission approval            | Not triggered | 0.174.0          | Codex never sent such a request. The adapter stops the run if one arrives.                                                                                                                              |
| Missing sign-in                | Live          | 0.174.0          | Codex retries, then the turn fails with HTTP 401.                                                                                                                                                       |
| Sign-out                       | Live          | 0.174.0          | Threads still resume; turns fail with HTTP 401. Revocation on the server and expiry are unverified.                                                                                                     |
| Token usage                    | Live          | 0.174.0          | Reported per turn and per thread. The cost to the plan is unknown.                                                                                                                                      |
| Model listing                  | Live          | 0.174.0          | A listed model is not proof of access; only a completed turn is. The app no longer lists models.                                                                                                        |
| MCP                            | Live          | 0.174.0          | Codex started its own apps server even in a dedicated home. The adapter now passes `--disable apps`; whether that stops it is unverified. See [read isolation](#read-isolation) for configured servers. |
| Usage limit reached            | Fixture       | —                | Never seen live.                                                                                                                                                                                        |
| Structured output, attachments | Schema        | 0.174.0          | Not exercised.                                                                                                                                                                                          |

The adapter starts Codex with a dedicated Codex home, because the default one can configure other providers, credentials and MCP servers, and with only the environment variables listed in [`process.ts`](../apps/worker/src/codex/process.ts), so that secrets in the worker's own environment are not passed on.

## Plan connection (this app's own sign-in)

| Behavior                                                                        | Evidence | Result                                                                                    |
| ------------------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------- |
| Sign-in and consent                                                             | Live     | Identity verified and plan permission granted. Billing is Unknown until a turn completes. |
| Missing consent, failed refresh, server errors                                  | Fixture  | Reported as consent required, sign-in required or temporarily unavailable.                |
| Model turns, token refresh, signing in again, sign-out revocation, usage limits | Fixture  | **Live unverified.**                                                                      |

## Read isolation

**Unverified, so live Codex chat is disabled.** The web app and worker refuse a live turn unless `codexReadIsolation` in [`codex-read-isolation.ts`](../packages/providers/src/codex-read-isolation.ts) is `verified` for the running version, platform and rules. While the status is `unverified`, no process starts for a turn; otherwise the version is checked after Codex starts and before a thread does. With a plan connection set up, the worker's health checks still start the App Server, without a prompt.

The read rules (`CODEX_READ_RULES` in the same file) were checked on **codex-cli 0.179.0, macOS 27 arm64** with synthetic files and without sign-in. Tool calls came from a fake Responses API on 127.0.0.1 that sends scripted calls. This is fixture evidence: it shows what Codex does with such calls, not what a real model asks for.

| Behavior                                                                                                                       | Result                                               |
| ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Sandboxed command reads inside the run directory                                                                               | Allowed                                              |
| Sandboxed command reads a sibling folder, unrelated path, `..`, symbolic link out, home, Codex home or shared temporary folder | Denied; readable without the rules                   |
| App Server `command/exec` with the rules                                                                                       | Reads inside, denied outside                         |
| A new thread, and the same thread resumed in a new process, report the rules and the run directory as their only root          | Shown                                                |
| Scripted tool calls of a new and of a resumed thread: shell, JavaScript `exec` tool, image viewer, patch reading, sub-agent    | Inside allowed, every case above denied (fake model) |
| The same calls in a thread without the rules                                                                                   | Read every file (control)                            |
| Tool calls that a real model makes                                                                                             | **Unverified** (needs authorized live turns)         |

What else Codex 0.179.0 does in the adapter's configuration:

- Tools offered to the model: `exec` (JavaScript that calls `exec_command`, `write_stdin`, `apply_patch`, `view_image`, the MCP resource tools and the clock), `wait`, `request_user_input_async`, `send_message_to_user_async`, `sleep` and, without a plan token, `list_agent_models` and the sub-agent tools (`spawn_agent`, `wait_agent` and others). OpenAI's plan service refuses requests with sub-agent messages: in a live turn with 0.179.0 the turn that started a sub-agent failed. So with a plan token the adapter turns those tools off (`--disable multi_agent` and `features.multi_agent_v2.disable_native_tools=true`); the verify script shows that they are no longer offered, and in a later live turn the model found none. The image viewer and patch reading read files without a shell, and the scripted calls of both obeyed the rules, as did a sub-agent's shell commands.
- Instructions: `AGENTS.md` in the run directory and in the dedicated Codex home is sent to the model as text. The run directory starts empty: the worker creates it beside the workspace, and afterwards FounderOS writes there only through Codex file changes the owner approves, so an approved change can add an `AGENTS.md` that later runs of that branch send to the model. Other programs of the same user can also write there. Skills are text too. With `skills.include_instructions=false`, the planted skills and Codex's own were no longer listed to the model.
- Configuration: before any thread starts or resumes, the adapter asks the App Server which configuration layers it reads, as seen from the run directory (`config/read` with its layers), and which hooks it has (`hooks/list`, because a `hooks.json` file is no layer). Only the adapter's own arguments may set anything. Any other layer that sets a key refuses the run: the dedicated Codex home's `config.toml`, a system or managed file, or a project folder, even one Codex has disabled as untrusted; an empty or missing file is fine. A hook file, a reply without layers, a layer of unknown origin or no reply refuse it too. The message names the file or layer and says what to do, and the health check shows it as well, but reads the configuration as seen from the process home, so a project folder in a run directory is refused only when that run starts. This covers MCP servers and hooks, which run outside the sandbox, a `notify` program, which Codex runs after every turn, files of instructions that Codex would send to the model, and any setting not known today. With the adapter's arguments, Codex wrote no `config.toml` of its own, also after a completed turn and a resume. The verify script shows on the real binary that each planted case is refused before anything starts, that a thread would have started the MCP server and a completed turn would have run the `notify` program, and that an MCP server written to the dedicated home during a turn did not start, neither for a sub-agent spawned afterwards nor for a next turn in the same process, and was refused before that next turn. Hooks never ran in these tests, so that proof covers the MCP server only. The adapter runs one turn per process, so each turn is checked.
- Command rules: Codex reads `.rules` files in the dedicated Codex home's `rules` folder; a `prompt` rule made Codex ask for approval. An `allow` rule for `cat` only skipped the approval request: the command, also one asking for more access, still ran in the sandbox and could not read a sibling folder, while the same command approved to run outside could (verify script, 0.179.0 offline). So these files are not refused. System folders and a run directory's `.codex/rules` were not tried.
- Network: at start Codex contacts github.com and chatgpt.com for plugins, so the adapter passes `--disable plugins`. With it, and with every endpoint on 127.0.0.1, nothing went to a refusing proxy and no socket beyond 127.0.0.1 was seen (sampled every 250 ms; DNS lookups are not seen). With a plan token, no apps traffic was seen with or without `--disable apps`; under a native sign-in its effect is unverified.
- Codex's own reporting: 0.179.0 reported analytics on in its turn metadata, and the binary contains code to upload feedback to Sentry on a client's request (the adapter never makes one), to export OpenTelemetry and to check for updates. The adapter turns all of these off with `analytics.enabled=false`, `feedback.enabled=false`, `otel.exporter`, `otel.metrics_exporter` and `otel.trace_exporter` set to `"none"`, and `check_for_update_on_startup=false`. Codex accepts each one under `--strict-config`, and the verify run shows analytics off in the turn metadata. Whether analytics would otherwise be sent after a completed turn or under a native sign-in was not observed offline.

Not covered by these rules:

- System locations stay readable, for example `/etc`, `/Applications`, `/Library/Preferences` and `/private/var/db`.
- A hard link inside the run directory reads the file it shares.
- The App Server process itself is not confined: its `fs/readFile` request reads outside the run directory.
- An approved command runs outside the rules, except in the shared temporary folder, which stays denied. With the plan connection, the adapter denies every command approval request, so none runs there.
- Environment variables are not files. Codex passes its own to the commands it runs; FounderOS excludes the plan access token, a sandboxed `env` did not show it, and `ps` was not permitted in the sandbox. A command approved to run outside the sandbox could read it from the environment of the Codex processes, so in plan mode the adapter denies every command approval request; the verify run shows that such a declined command does not run and that an approved copy would have read the token (fake model, 0.179.0).

**Before a Codex process starts, the processes of every earlier run are proven gone.** What Codex does was checked with 0.179.0 on macOS, the native executable, a throwaway home and a fake model server on 127.0.0.1, not in a live turn:

- Codex starts each command in a process group and session of its own, and keeps it running after the turn. It ends its commands when the App Server gets SIGTERM or its input closes, but not when the App Server is killed, and never a process that a command moved to another session. The App Server also starts background `git` processes that can outlive it.
- FounderOS records every App Server it starts, for runs and health checks, and every process below it, by process number and start time, in `founderos-processes` in the dedicated Codex home. The record is renewed every half second. A process is signalled only while its start time is the recorded one.
- When Codex is stopped (normal end, cancel, stop deadline, expired approval, shutdown), the end is recorded at once. The tree is read, then the App Server's input is closed, the whole tree gets SIGTERM, then SIGKILL one second later, and the record is removed only once none of it runs.
- Each record names the worker that started the tree, by process number and start time. Before any Codex process starts, the worker waits for every tree it is still ending. A tree whose run ended, or whose worker is gone, is ended at once, whatever the age of its record. A tree of another worker that still runs refuses the start, unless that worker has not renewed its record for 10 seconds (it is paused, and its run's lease can lapse from then on); then the tree is ended. A worker never treats its own live trees as leftovers. A record that names no worker, or a process that cannot be proven gone, refuses the run with the reason and what to do, and a health check reports Codex unavailable.
- A worker whose lease renewal fails or does not answer stops its provider before the lease lapses and another worker can mark the run `interrupted`. After a pause or sleep, the renewal is tried first, so a lease that can still be renewed keeps the run.

Remaining limits:

- The end of a run can be stored before its processes have exited. It is the next start, not the end, that waits for them.
- The tree is read every half second. A process that leaves it sooner, for example one that a short command starts in a session of its own, is not recorded and not ended. macOS does not show the environment of its own programs such as `sleep`, and Codex closes inherited files for its commands, so neither can mark such a process. Such a process keeps the sandbox of the command that started it: with the read rules, a child that left its session and outlived the command still could not read a sibling folder (checked with 0.179.0 offline). A command approved to run outside the sandbox has no such limit, and neither have the processes it leaves behind.
- One worker per installation is the supported setup. A second worker with the same Codex home cannot start Codex while the first one has a Codex process; a first worker paused for 10 seconds has its Codex processes ended by the second.
- On Linux the same process list is used; it was not checked with real Codex there.
- A command that can write to the dedicated Codex home can change the records.

These limits must also be settled before live chat is enabled.

**Retest** after any change of Codex version, platform or rules: `pnpm build`, then `pnpm verify:codex-read-isolation <native codex executable>`. It calls no provider, and exits 2 (blocked, not passed) for another version or platform. Marking isolation `verified` also needs authorized live turns, recorded separately.

## Reproduce

`pnpm test` uses the recordings, all from 0.174.0, without calling a provider. The records of the other live runs are not in this repository. [Codex recordings](../tests/fixtures/providers/codex/lifecycle/README.md) says how they were made and what a new one needs.
