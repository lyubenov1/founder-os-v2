# Codex recordings

JSON-RPC messages exchanged with a real Codex App Server, one file per scenario. `pnpm test` uses all of them without calling a provider; most are replayed, some only set up a case.

- **Runtime:** codex-cli 0.174.0 on macOS arm64, over stdio. They prove nothing about other versions or platforms.
- **Content:** `transcript` holds the messages in order (`out` to the server, `in` from it), `notes` the observations and `checks` the results of the run. The tool that recorded them is no longer in this repository.
- **Redaction:** secrets, account details and plan usage became `<REDACTED>`; token counts of some turns were kept; native IDs became numbered placeholder IDs, the same one throughout a file; the working folder became `/SANDBOX`.
- **Times:** one fixed offset was subtracted from every time, so the first is 2000-01-01T00:00:00Z. Dates in session paths and process IDs were replaced too. Message order, intervals, methods and field names were kept.

Two results need care:

- `file-approval-accept.json`: the check "the approved file was written" failed during the run, because the file ended with a period that the exact comparison did not allow. It was changed to passed afterwards; `correctedAfterRun` says so (`main.ts` in that note is the removed tool).
- `permission-approval-deny.json`: the model never asked for a permission, so three checks failed. They are listed in `expectedFailures`.

## Making a new recording

There is no tool for this. A live run uses the owner's plan and needs the owner's explicit permission.

1. Capture the JSON-RPC lines that the worker's own adapter (`apps/worker/src/codex`) exchanges with Codex, in a synthetic folder without real data.
2. Make every replacement described above; they are required for each new recording. Write down the version, platform and every failed check.
3. Add the file to the list in `tests/codex-recordings.test.ts` and run `pnpm test`.
