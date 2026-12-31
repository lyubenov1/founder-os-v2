# Architecture

FounderOS is a local-first application: a web app and a worker on your own machine, PostgreSQL in Docker, and a Markdown workspace outside the source tree. This file says what is built, what it guarantees and where the limits are. Assume that anything not described here does not exist.

## Modules

| Path                 | Owns                                                                                                                               |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web`           | Next.js App Router UI, owner sign-in, authenticated HTTP routes, event streams (SSE)                                               |
| `apps/worker`        | Queue consumers, run supervisor, provider subprocesses, approval delivery                                                          |
| `apps/ops`           | `local:setup`, `local:dev`, `local:doctor`, `local:backup`, `local:restore-check`, `local:restore`; creates the workspace folders  |
| `packages/core`      | Workspace location rules and manifest                                                                                              |
| `packages/knowledge` | Scoped Markdown files: safe paths, revisions, atomic edits, private history, scans                                                 |
| `packages/security`  | Local request checks, session cookie, owner sign-in store                                                                          |
| `packages/database`  | Drizzle schema, migrations and their runner, local runtime ownership                                                               |
| `packages/providers` | Versioned provider contract, capability declarations, plan sign-in                                                                 |
| `packages/agents`    | Stores and rules for projects, chat, runs, approvals, documents, search, signals, opportunities, ventures, leads, knowledge review |

A chat turn goes through all of them: the web app stores the turn and queues a job; the worker claims it, runs the provider and stores its events; the browser reads the stored events as a stream.

The browser receives only named, sanitized fields. Business writes go through the stores in `packages/agents`. Only the worker holds live provider sessions; the web app imports from it just the health check, the queue, run enqueueing and the test provider flag.

## Storage

- **PostgreSQL 18 with pgvector** holds everything except document text: owner and sessions, chat, runs and their events, approvals, the job queue (pg-boss), document records, signals, opportunities, ventures, leads and proposals. It also holds text chunks of active documents, and optional embeddings, for search. Its ports bind to loopback.
- **Markdown workspace**: a dedicated private folder outside the checkout, identified by `.founderos/workspace.json`. Its files are the source of truth for documents. Setup never overwrites an existing file.
- **Branch sandboxes**: `sandboxes/<workspace name>/branches/<branch ID>` beside the workspace. The worker creates a branch's folder, owner-only, before its provider starts, and never removes it.
- **Credentials**: the optional ChatGPT plan connection keeps its tokens in owner-only files in a directory you configure. It must be outside the source tree and any Git checkout; web app and worker refuse it otherwise, also through a link or another letter case. A sign-in that fails after the provider issued tokens revokes that new session and says so if revocation is not confirmed. Codex's own sign-in or API key stays in the dedicated Codex home. Local database passwords are in `.founderos/` in the checkout, which Git ignores. None of these uses an OS keychain.

## Workspaces and projects

A **workspace** is one Markdown root. A **project** is a scope inside it, with its own documents, chat, signals, opportunities, venture and leads. Setup registers the workspace with one initial project.

- A request for project records names the project. Where none is named, some routes use the initial project and the others refuse. There are two exceptions: the sidebar's count of waiting approvals then counts every open project of the workspace, and the Approvals page then opens the project whose approval expires first. An empty or malformed name is refused. The server checks that the project is open and in the current workspace, and answers not found for another project's records.
- A conversation and its runs get their project once, and it cannot be changed. The app does not show records that have none.
- The database refuses to start a run without a project, or one whose request names another workspace. The check is in the database so that an older worker using the upgraded database cannot bypass it.

Live runs of two projects never overlap. The check is made when a turn is claimed, under a lock on the workspace: while a live run of another project is running or awaiting approval, the turn stays queued and its job is retried, however long that takes. The page names the project it waits for, and the turn can be stopped. No project can be created while a live run is active. Runs of one project, and the test provider, are not held back.

- A waiting turn starts when no other project has a live run; it looks again about every five seconds. Turns of one branch start in order. Between projects there is no order: a new turn in the busy project can start before one that waits in another, so steady use of one project can hold back the others.
- The end of a run can be stored before its processes are gone. The next Codex start waits for them, or is refused; the [limits](PROVIDER_COMPATIBILITY.md#read-isolation) say which processes it cannot see.
- This separates runs in time only. The files of every open project stay on the disk while a run of one of them works, and [read isolation](PROVIDER_COMPATIBILITY.md#read-isolation) is the only barrier that keeps the run from reading them. It does not cover a hard link placed in a run's folder, which reads the file it shares.

## Documents

The owner profile is `brain/founder.md`. A project's documents are the `.md` files under `brain/`, `knowledge/`, `inbox/` and `artifacts/` in `projects/<id>/`. Scope comes from the location, never from front matter. Revisions are kept in a private Git history under `.founderos/`; no purge exists.

- **Reconcile** compares the files with the records and records outside edits. It runs in the web process on start, on request, after file changes and every minute.
- An edit names the revision it replaces; a stale one is refused and returns both texts. The file is written first, so the next reconcile records an interrupted edit.
- A duplicate ID, or a document found in another project or outside any scope, is a **conflict**: unavailable everywhere until the owner resolves it on the Documents page.
- Any other visible `.md` file is listed as unassigned and unavailable until the owner moves it into a project.
- The app never deletes a document. A missing one keeps its history, and an excluded one keeps its file too but is absent from search, reads and chat. An interrupted move is completed by choosing which name to keep.
- A file whose name the history refuses, or whose title holds a NUL, is listed with the reason; the others go on. A failure of the whole history stops with an error.

Limits:

- Other editors take no lock. A change they make at the moment the app replaces the file can be lost.
- A file without an ID that is both renamed and edited outside the app becomes a new document, and an exclusion of the old one does not follow it.
- A copy in another project is noticed only while the content or ID can still be matched to a record or to another file in the scan. A move after the document was already marked missing can go unnoticed.
- Open conflicts are not restored when records are rebuilt from the files. Exclusions are kept only in the database.
- A rebuilt record gets back at most the 100 newest revisions of its document. A revision that is missing, damaged or over 1 MiB is left out and named in the log by its ID; the document keeps the rest, numbered without gaps.
- Each reconcile reads every document. A file may have 1 MiB, a path 12 levels, and one scan or folder 10,000 entries.

## Search

Search covers the current revisions of one project's active documents, and the owner profile when asked for. Scope is a condition of the query that ranks and counts, so other documents take no place in results or totals. Every refused read gives the same not-found answer.

Beside the passages, the page lists the project's signals, insights and opportunities that hold the words, read through their own lists and not ranked. Insights and opportunities show their [labels](#signals). A list cut at its page size says so and links to the full list. The words and the owner profile choice stay in the address, so Back returns to the same search.

A document is searchable up to 2000 chunks of at most 1600 characters; the pages say when there is more.

Search is full text unless you configure a local embedding service. Then text and vector results are combined by rank. If the service cannot be used for everything searched, text search answers and the page says why. Passages the service refused are found by words only. The service must be on a loopback address; redirects and proxies are not used.

Limits: text search has no stemming, so inflected forms and languages written without spaces match poorly. Outside changes are found after the next reconcile, and by meaning only once they are embedded. Search by meaning has no relevance cut-off.

The command palette (Cmd+K on a Mac, Ctrl+K elsewhere, or the Commands button) lists the pages of the side bar from the same list, New chat and signal capture, and hands typed words to this page. It searches nothing itself and is not offered before onboarding is done.

## Run context

On the Documents page the owner marks documents as constraints or preferences and can turn the owner profile on for a project. In chat, preferences and the profile can be left out of a turn and other documents added. Constraints are always sent.

- Adding starter preferences during setup, or copying them to another project, marks each file it creates as a preference; both pages say so before the click. A path that held a document before keeps its mark or lack of one, and a file whose marking failed is reported as not marked.
- Each turn stores a manifest that never changes: the pinned revisions, the earlier messages selected, and what was added, left out or did not fit. A run without one shows "not recorded".
- A turn carries at most 20 documents and 64 KiB of document text. A constraint that is unavailable or does not fit refuses the turn; other documents that do not fit are left out.
- The worker checks every item again just before the provider starts, and records once what it sent and withheld. If it must withhold a constraint, the run ends before the provider is called.
- A provider session cannot forget. It continues only while constraints and preferences are the same and nothing it was given has been withdrawn; otherwise the run is refused or a new session starts.
- **Automatic context.** Unless the owner unticks it for a message, the chat page also asks the server to add the project's [research document](#research-documents) and at most 6 documents that match the message, inside the same limits. Matching compares the message's telling words with the search index, and with embeddings on also adds up to 3 documents near in meaning. The project is a condition of the query, not a filter on its result. The run shows which documents came this way and how many project documents did not match. What the owner leaves out stays out.
- A new project starts with the owner profile and a copy of the owner's preference files, unless the owner unticks that when creating it. While a copy has the same text as the original, it takes on each change of it, as a new revision. A copy that differs is the project's own and stays as it is, also one that fell behind: before this was built, while the original was excluded, missing or in conflict, or because an update failed (the log says so).
- A new session gets earlier messages only if the owner selects them: at most 50, and 64 KiB.
- Before sending, the composer says when the next turn will likely start a new session, and why, by the rule the run applies: a marked document changed, was left out or unmarked, a document given to the session was withdrawn, the model changed, the provider did not confirm that the last turn ended, or the last turn has no session to continue. Nothing is shown in a chat without an earlier turn. It is a forecast; the run decides, and sending never waits for it. A change of provider has its own notice.
- The chat document list filters by title; ticked documents stay shown.
- Running a turn again uses the same revisions. Changed or unavailable documents and constraints set since are reported and need confirmation; an unavailable constraint refuses it.

Limits: a document withdrawn after the final check is still sent in that turn. Earlier replies selected as history are not checked, so they may quote a withdrawn document. Quoting documents as data does not stop a model from following text it reads.

## Signals

A signal is outside text that the owner pastes and judges. No address is fetched. A model reads a signal only when the owner sends it for analysis.

- The original (at most 200 KiB) never changes, and the same text is kept once per project. Corrections to claims and new assessments add versions; an outdated one is refused. Nothing is deleted.
- Quick capture opens from every page and uses the same form and route as the Signals page. It names the project, stays on the page after saving, and keeps typed text in the browser tab, as chat drafts are, until it is saved or discarded. If the browser cannot keep it, leaving the page asks first.
- A claim may quote the original, and a quote must match it exactly. Any check status other than unverified needs an evidence note.
- The score is the weighted mean of the scored dimensions, shown with the share of weight scored. Unknown is never counted as zero.
- An insight's support follows the current status of its claims.
- The Markdown export escapes or fences all source and owner text.

**Analysis.** From a signal the owner can start an ordinary chat turn, each time in a new conversation, which records the signal for good. It has the provider checks, approvals and limits of any chat turn, and no rights of its own.

- The request quotes the signal as one line of JSON in a fixed text, so the signal cannot close the quote or start a section. As with documents, this does not stop a model from following text it reads. The page shows the whole request and the documents that go with it before sending; if the server would send other documents than the page showed, it refuses.
- What does not fit (a request of 262,144 characters with its documents, 20 documents, 64 KiB of document text) is refused with its size, and no conversation is made. Here, unlike in chat, no document is left out to make room.
- A finished reply is read into a draft shown beside the original. A reply that is cut off or not in the asked form gives no draft; it stays readable in the chat. Every claim in a draft is unverified, whatever the reply says, and a quote that is not exactly in the original is dropped and marked. Nothing is checked against outside sources, and the page says so.
- Nothing is stored in the signal until the owner saves a claim, the assessment or an insight, each editable first. It then records its source run, which must be a finished run of a conversation started from that signal; store and database check this. A claim saved from a run is unverified; the owner checks it in a correction. Saving again adds a version, or another insight. Possible opportunities, actions and limitations are only shown.
- A record with a source run, and every later version of it, is labelled as possibly holding a model's words, on the page and in the export. So is an insight that shows such a claim.

**What starts from labelled text keeps the label; a link alone gives none.** An opportunity started with "Create opportunity" on an insight or a signal carries the labels below in every version, and so do its venture and the knowledge proposed from its decisions and experiments. An opportunity you wrote yourself and then linked to one does not.

- "May contain a model's words" holds if the insight had that label when the opportunity was started.
- "From a captured signal, not verified" holds always if the opportunity was started from the signal itself, whose text is never checked as a whole, and otherwise while the claims of the insight are not all supported now. So it ends when they all are, comes back when one no longer is, and stays for an insight without claims.
- The origin is read from what the server recorded: such an opportunity is written in one transaction with its link to the signal or insight, which gives both the same unchangeable time. A link made later has another time. Editing the text or removing the link does not take a label off, and the page links to the signal.
- This also holds for opportunities that older versions started this way. For any other, nothing is claimed: no label means that no such source is recorded, not that there was none. Text copied by hand is not detected. A knowledge change can gain a label until it is approved and never loses one; an approved change keeps those it had then, also if it is written later.
- The metrics CSV has no label, because nothing in it is taken over from the opportunity.

## Opportunities

The owner saves and decides everything in a project's pipeline. Nothing in it calls a model or the network, but text started from a signal or an insight keeps its [labels](#signals). The records live only in the database.

- Edits, decisions, scores and weights add versions and are never deleted. An edit of an outdated version is refused.
- Only a recorded decision changes a stage, never a score or an experiment. It moves one step forward, back to any earlier stage, or to parked or rejected. Reopening goes no further than the stage held before.
- A validated opportunity can become the project's venture. That is its last stage. It stays readable, but the app refuses any later change to it, also to an experiment that is not finished; the database refuses changes of the opportunity's own row.
- Validated needs a completed experiment with an observation. The result may be unfavourable, so the owner confirms the exact list of experiments, and the server checks at decision time that the list is still current.
- Each score keeps a copy of its weights, so an old score keeps its meaning. The score form can show the project's `brain/strategy.md` read-only; nothing records that it was read.
- An experiment's hypothesis and measure are fixed once it is planned; a later change of the threshold keeps the old value and the reason. A finished experiment does not change. Other edits of an experiment replace the earlier text.

## Linked evidence and the Overview

An opportunity links to signals and insights of its own project as supporting, contradicting or background. Removing a link records the time instead of deleting it, so that a reader can later see what a decision had in front of it. Verdict and support are read as they are now, not copied, and changes since linking are marked.

The Overview counts signals that are not archived, opportunities that are still before validation and not parked or rejected, and runs that are queued, running or awaiting approval, for one project or the whole workspace. Runs without a project are not counted. A failed read shows "Unavailable", never zero.

## Ventures

A venture is what a validated opportunity becomes, by a decision of the owner with a rationale. The owner saves and decides everything. Nothing in it calls a model or the network, but text taken over from the opportunity keeps its [labels](#signals). The records live only in the database.

- A project has at most one venture, which the database enforces. It starts with the opportunity's name and business model, and its page shows that opportunity's decisions and experiments. New experiments are not recorded on a venture.
- An edit of the record adds a version. Tasks and milestones replace the earlier text, and are cancelled or dropped instead of deleted. An outdated edit is refused.
- Decisions on the venture carry their date and never change.
- A metric is money in one currency or a number with a unit, fixed once defined. A value belongs to a metric, a period and either actual or forecast, and has a source. Amounts are exact decimals, with at most 6 decimals and never more than the currency has. A correction adds a version. Unknown is shown as unknown, and a difference only when both amounts are known for exactly the same period.
- The CSV export holds the current values. Text that a spreadsheet could run as a formula gets an apostrophe before its sign, which an import removes. An import (at most 256 KiB and 1000 rows, UTF-8, commas) is previewed first and adds exactly what the preview showed or nothing: one refused row refuses the file. A value that is or was recorded is skipped, and another value for a recorded period is refused, so an import never corrects.

## Leads and outreach

The owner enters and decides everything on `/growth`; nothing in it calls a model or the network, and the app never sends a message. The name of the opportunity or venture of a lead shows its [labels](#signals). The records live only in the database and are never deleted.

- A company has a web domain, a public profile page or both; a contact belongs to one company and has a professional email address, a profile page or both. These identifiers are stored normalised, are unique in the project without regard to letter case and cannot change once saved, so a mark cannot be avoided by entering someone again under the same one. A duplicate is refused with a link to the existing record. A new contact with the name of another at the company (ignoring case, accents, apostrophes, and the order and separators of the parts) is refused until the owner either adds the new identifier to the existing contact or says that it is someone else. Nothing is merged. While a contact of the same name there is marked do-not-contact, the contact, its leads and the lists to choose from show a warning. Only professional, publicly available details belong here, and there is no field for others.
- A lead names a company, optionally one contact of it, and a validated opportunity. When that becomes a venture, its leads and counts go with it. If the opportunity later leaves the validated stage, its leads stay usable but no new ones can be added. An edit of what was observed adds a version. A missing contact can be filled in once.
- Only the owner moves a stage, and every move is kept with its time: one step forward along new, qualified, draft ready, contacted, replied and converted; from draft ready back to qualified; from qualified to replied for a lead who wrote first, or who answered a message sent earlier; from any stage to closed, but from converted only once no conversion stands; and from closed to qualified. Draft ready needs an approved draft; contacted, replied and converted need a sent message, a reply (or that they wrote first) or a conversion on record. After a lead is reopened, only interactions recorded since then and of that day or later count for this, and an approved draft that was sent before does not.
- **Do-not-contact** is marked on a company, which covers its contacts, or on a contact, with a reason and a date. Lifting it is a decision of its own, and both are kept. A future day is refused. While it holds, at any stage, no draft can be approved, no message recorded as sent and no lead moved to draft ready. For the first two, store and database check this while they hold the company and contact, so a mark set at the same moment either comes first and is obeyed, or stops everything after it. Replies can still be recorded.
- A draft is written by the owner for the lead's recorded buying signal. An approval covers one version, its channel and the recipient on record; an edit adds a version without approval. The owner copies the text, sends it elsewhere and records that by hand, once for an approved version and only for the current one. A closed or converted lead gets no approval and no sent message.
- Interactions are kept as recorded, and a future day is refused. A correction is added beside one with a reason; it changes the kind, day or note, or says that it did not happen, which is final. The last correction holds for counts and later moves; it does not move the lead. A sent message stays one of its draft version, whose approval stays used. A correction to an opt-out marks do-not-contact, and no correction lifts it. An opt-out marks the contact do-not-contact in the same transaction, or the company if the lead names no contact.
- Counts are per opportunity or venture over everything recorded. Each lead counts once, in one of two groups by what came first: contacted, or wrote first (also on the same day). What followed counts from that day, as a part of its group. A group without leads shows N/A.

Limits: identifiers are compared as text, and only common tracking parts of a link are ignored. So one person can still become two contacts: under two spellings of the name (also “Jeanluc” and “Jean-Luc”), at two companies, by a later change of the name, or when the owner says that it is someone else. A mark on one then does not cover the other; for the same name at one company a warning shows, but nothing is blocked. A mark holds only in its project. A wrong identifier cannot be corrected, and a second email address or profile page of a contact cannot be recorded.

## Knowledge review

Chat, documents, insights, decisions, experiments and corrected claims change a document only through a proposal that the owner approves on `/memory`. No request field skips this; the one exception is the app's own [research document](#research-documents). The review shows the exact text, the document before and after, the source and who will see it.

- An approval binds one version: the text's hash, the destination path and the destination's revision. Changing the destination needs a new version to review, and a destination that changed or moved meanwhile makes the change conflicted.
- **Approved** without **applied** means that the write is unconfirmed, not that it failed. A retry looks for the approved result in the document's revisions first and never writes it twice.
- If the process stops after writing the file and the file is edited before the next reconcile, nothing shows that the write happened. The change is then conflicted, and the review says when the text is already there.
- Rejecting never removes a file, not even one left by an unrecorded write. Undo works only while the document is still as the change left it.
- Text that may hold a model's words is labelled in the review and in the written text. So is an insight from a captured signal while its claims are not all supported, and an excerpt of a document that received such text. An insight counts as model text if it, or a claim it shows, was accepted from an analysis. A corrected claim carries the signal label while the version proposed, or the newest one, is not supported, and the model label if the version or an earlier one was accepted from an analysis. A decision and an experiment carry the labels that their opportunity has. Later versions keep the label, and a change that would hide one is refused. A preference copied to another project keeps it too, until the copy or its source is renamed or moved. The messages of a conversation started from a signal carry the signal label too. Text you paste by hand is not detected, and a reply in any other chat that quotes a signal carries only the model label.
- A version of a claim that corrected another can be proposed with the earlier text, the new text and the reason. The proposal names the version and links to the signal; a later correction shows its source as changed.
- Only an exact excerpt of a project document can go to the owner profile, which every project that turns it on can read. The written text does not name the source; the database record does.
- A new project document is not marked, so later chats get it only when it is added to a turn; after the write the page says so and links to Documents.
- Proposals, versions and decisions cannot be deleted.

Limit: one web process is assumed. With two, a rejection in one could cross a write in the other.

## Runs

- The server builds every run. The browser sends only the message, the provider, an optional model and the context choices; for an analysis the server builds the message too.
- One run per branch is active at a time; queued turns run in order. Closing the browser or restarting the web app does not cancel work.
- A turn that cannot start yet keeps its job, also when its claim is refused because the run's project cannot be verified for this worker's workspace, so it starts by itself once it can. A queued turn that an earlier version left without a job never starts, also not through a later message of its branch; it stays queued until the owner stops it. The same happens to a queued turn whose job the queue has deleted, which it does when no worker runs for one to two weeks.
- A claimed run is never executed again. The worker holds a 15 second lease; when it lapses, the run becomes `interrupted` with side effects `unknown`.
- Each Codex turn starts a new App Server process. The stored thread ID carries the session, and is reused only from the turn right before, when no native turn can still be open and billing, model, scope, sandbox, tools and policy are unchanged. No native turn is open when the provider confirmed the end of the turn, or when the worker recorded that it started no provider process for it, for example because the plan was signed out. A turn cancelled while it was queued is passed over. Any other end is unknown and starts a new session.
- A stop recorded before the provider starts ends the run without starting it, and no document is recorded as sent. Documents can be recorded as sent although nothing was, if a stop arrives during the final check or the provider refuses to start.
- Conversations, branches, messages and runs cannot be deleted, and run events are append-only. The chat page lists a project's 100 most recent conversations; an older one opens from Runs, if it has a run. A conversation is named after its first message, or after the signal it was started from, until the owner renames it; a rename keeps its place in the list, which follows the last turn.
- A failure Codex reports is stored with one sentence for its error category that names the next step, never Codex's own text; an unknown category keeps a generic text. Failures FounderOS raises itself keep their own text. The chat and the run page show the stored text, and a waiting time the provider reported in the browser's time zone.
- The run page and the export show the chat's own agent and policy versions as "Built-in chat"; the stored values stay, because they decide whether a session continues.
- Event streams replay stored events, resume by sequence number and then follow new ones. Home and Codex-home paths are redacted from provider text.

An exported run is one JSON file, cut at 2 MiB of events. It leaves out provider session IDs and sign-in data and replaces known local folders by markers. It does **not** search text for secrets: replies, tool output and approvals can hold anything.

The chat page exports a whole conversation by the same rules, cut at 2 MiB: every branch with the message it continues from, its messages in order, and for each reply the run's state, provider, model, billing mode, times and recorded context. A conversation started from a signal names that signal by its ID. Unknown values are null, a reply that did not complete is marked, and one still being written is listed without its text. Events, tool activity and approvals are only in the export of the run. A cut file counts the messages missing from each branch and the branches missing at the end.

## Approvals

- An approval is bound to the run, session, turn, request and a hash of the whole action. It is approve-once or deny, expires within 24 hours (from Codex: within 5 minutes) and is used once. The database keeps the binding and every decision.
- Provider approvals are answered only from a recorded decision. A request of an unsupported kind, or one that cannot be bound, gets no reply and stops the run.
- With the ChatGPT plan connection, the plan token is in the Codex process, and a command approved to run outside the sandbox could read it. So the Codex adapter denies every command approval request itself, at once: it is never recorded as an approval, the run shows a warning that a command asked for more access and was denied, and the turn goes on. Such requests count toward the run's limit of 4,096 provider requests, which stops the run. File changes stay approvable. Native Codex sign-in keeps command approvals.
- If Codex withdraws a request, no answer is sent and the run goes on. The approval is recorded as revoked, unless it was already denied or used. So a used approval does not prove that the action ran.
- The prompt is made from the hashed action. It shows the whole command, or each file with an excerpt of up to 2,000 characters. Invisible characters are shown as codes, in paths also line breaks and tabs; in commands and file text those two appear as they are.
- A file change that the prompt cannot show completely can only be denied, and the prompt says why: text longer than its excerpt (in any one file), empty content, a binary file, a change of file mode, a field the prompt does not show, or a move, with or without new content (whether it replaces an existing file is not known). One function decides this; the approval store, the Codex adapter, the page and the database (migration 0017) follow it. File changes stored before 0017 can only be denied. Without a safe preview, the approval can only be denied.
- In paths and commands, look-alike letters are shown as codes: every letter outside ASCII in a word that mixes scripts, and a whole word of Cyrillic, Greek or Armenian letters that pass for Latin ones next to Latin text. Words in one script, accented ones included, stay readable. The list of look-alikes is not complete, and file text is not marked.
- When an approval expires, the run is recorded as `interrupted` first and the provider is stopped after that, so nothing the provider says later changes the result. The action does not run.
- A run that ends revokes its open approvals. A recorded stop blocks any further approval.
- A delivery with an unknown outcome stops the run and is not sent again.

## Runtime ownership

Each checkout owns its database containers, volume, network, loopback ports and credentials, recorded in a receipt under `.founderos/runtime/`. Commands verify them against the Docker daemon before connecting, refuse when ownership is missing or unclear, and never adopt unknown resources. Shell and `.env` values cannot redirect them. Use the root `pnpm` scripts, not raw `docker compose`. The accepted limits are in the [ownership contract](LOCAL_DEVELOPMENT.md#supported-ownership-contract).

## Backups

`pnpm local:backup` copies the database and the workspace of a stopped installation into a new folder; `pnpm local:restore-check` loads that copy into the in-memory test instance and compares it. The [guide](LOCAL_DEVELOPMENT.md#backup-and-restore) has the steps and limits.

- A backup holds one moment: it holds the web app's port, refuses other database clients, and compares every table and file before and after the copy. Any difference marks the backup as failed.
- Its result is one of unfinished, failed, copied, checking and proven. A check records its start before anything else and `proven` only at its end, after a full comparison. So a check that ends early for any reason leaves no earlier `proven` standing, and it can be repeated. A missing or unreadable result reads as unknown.
- Both commands only read the installation, and the check never connects to it. Neither sends anything off the machine, deletes a backup, or shows or logs file names, rows or messages of the database tools, which can quote rows.
- `pnpm local:restore` accepts only a checkout at the recorded commit that never had an installation, an empty database and a new workspace folder. Before it makes anything it writes the marker `.founderos/restoring`, and it removes that in its last step, after loading, comparing, migrating and settling the copy. It refuses a checkout that already has the marker. While the marker is there, setup, `local:dev`, the web app, the worker and sign-in refuse to start.
- Settling ends what the original left open: queued runs become cancelled, active ones interrupted with unknown side effects, open approvals revoked, owner sessions and sign-in codes deleted. Each finished run with a provider session whose turn the provider confirmed as ended gets a reconciliation note, and a turn after such a run starts a new session, because the original may have gone on with the old one.
- A backup is refused while a set provider folder is in the workspace, because the whole workspace is copied as it is. It is not searched for passwords, keys or old sign-in folders.
- The copy is not encrypted by the app. On macOS a destination that is not known to be an APFS volume with FileVault is refused.

## Web research

Off until the owner allows it for a project on the Documents page, and started only by a message that asks for it. Turning it off also stops turns that still wait. It needs the ChatGPT plan connection. `apps/worker/src/research/` runs it as three steps of one run:

| Step                                                                    | The owner's documents and messages                                               | Text from outside                            | Can search |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------- | ---------- |
| Plan: Codex, new session                                                | yes, without replies and without documents that took in a reply or captured text | no                                           | no         |
| Search: requests to the OpenAI Responses API with its `web_search` tool | no, only the checked plan                                                        | yes: the follow-up gets the earlier findings | yes        |
| Assess: Codex, new session                                              | yes                                                                              | the findings, as quoted data                 | no         |

- **A query counts as public.** The provider may pass it to other search services. So a request that can search never holds a document, file, message or session. Before the plan leaves, the app drops questions that match simple patterns: contact details, key-like strings, common ways to write a path, numbers of three digits or more that also stand in a document or message (years excepted), and words quoted from them (8 in a row from a document or title, 12 from a message; a shorter document or earlier message whole from two words, a shorter title from four). These are heuristics, not a guarantee: other spellings pass. This cannot recognize a private fact in new words, so research is not for secrets.
- **Pages** come from the provider's index (`external_web_access: false`). No live website is opened. Only an address the search service returned becomes a link in an assessment; any other is plain text. Later chat replies are not filtered this way.
- **Limits** for each run: 30 minutes and 60 search actions; a few already started may exceed the second. At a limit the searches end, the run says so, and the assessment uses what was found.
- **No other powers.** A request for more access ends the run. Nothing is repeated, and there is no other route when the plan's usage ends.
- **Recorded** with the run: the plan, every query with the addresses it returned, and every opened page.
- A chat turn may continue the session of an assessment. Research never continues a session, and cannot start in a conversation that began from a captured signal.

### Research documents

After a research run succeeds, the app saves its assessment to one document of the project, `knowledge/research-assessment.md` or the next free name. The model has no part in the write: it names no file and gets no tool for it.

- It is a [proposal](#knowledge-review) that the app itself makes and, in one case only, approves: when the document is new, or its current text is exactly one the app wrote. A proposal counts as the app's by a mark that no request can set, and only until the owner edits it; from then on it is a proposal like any other. Once the owner has changed the document, an update waits on `/memory` for the owner's decision.
- Each version stays in the document's history and can be undone. A save that a crash cut off is tried again after the next research run and when the worker starts, and is not written twice.
- The document carries the outside label, cannot be marked as a constraint or preference, also not before its save is recorded, and neither its text nor its sources reach a planning step or a search. Planning is given only the questions of the last five runs whose assessment is in the document, which were written before any search, so that it can ask what is still open. A reply from a conversation with research counts as outside text when it is proposed for another document.
- The next assessment gets the earlier one as quoted data, with its sources under new numbers if the app wrote the text, and is asked to say what changed. Planning does not see it, so a later run may repeat a search.

## Safety rules

These bind all changes. Each describes current behavior unless it says "rule". [AGENTS.md](../AGENTS.md#boundaries) has the working rules for contributors.

**Local access**

- The web app listens on loopback only. Every request is checked for its Host, and app routes also for Origin and Fetch Metadata; changes also need a same-origin header. The callback of the plan sign-in arrives from another site, so it and its landing page check Host but not Origin; the callback also checks the state of its sign-in. Its one-time code is taken out of the address before Next.js records it. The owner's sign-in code lasts 10 minutes, a session 12 hours.
- Rule: every read and write, including streams, is authorized on the server. Never add a public tunnel. An open event stream checks its session about every second and ends after sign-out or expiry, or when the database gives no answer for 10 seconds; the run continues.
- Every page has a Content-Security-Policy: only scripts with the page's nonce, and scripts these load, run, and pages connect only to the app itself. Inline styles are allowed; the development server also allows `eval`.
- Not protected against: other processes of your user account, which can read the workspace, `.founderos/` and the plan tokens, and other services on local ports in the same browser profile, which receive the session cookie. The app does not encrypt its files.

**Secrets and data leaving the machine**

- Rule: secrets never reach the browser, logs, traces, URLs, errors, job payloads, model context or commits. No third-party telemetry by default. Never extract or proxy another tool's credentials or session tokens.
- Rule: tell the user that remote inference sends prompts and included context to the provider.

**Money and effects**

- Live providers are opt-in. Billing mode is explicit; chat never defaults to paid API billing and never falls back silently.
- Rule: never use provider keys that happen to be in the environment, and never switch model or route in a way that changes billing. Automated checks never run a model turn.
- Rule: no publishing, spending, privileged install or deletion of user data without explicit authorization. An action that is consequential or cannot be undone needs a single-use, expiring approval bound to the exact action.
- Rule: never automatically repeat an action whose outcome is unknown.

**Provider processes and files**

- Codex runs with an argument array, an allowlisted environment, a dedicated Codex home (the default one is refused), a restricted-read permission profile and on-request approvals.
- **Live Codex chat is refused** by the web app and the worker, also with the opt-in flag, unless read isolation is recorded as verified for the rules, and by the worker also for any other Codex version or platform and without a ChatGPT plan token. A working directory, a read-only flag or an instruction to the model is not a boundary ([read isolation](PROVIDER_COMPATIBILITY.md#read-isolation)).
- A run's sandbox must be the branch's own folder beside the workspace. A link, a file or any other path there ends the run before the provider starts.
- Rule: file access resolves real paths and rejects traversal, link escapes and special files. Subprocesses use argument arrays, an allowlisted executable and a sanitized environment. Another process of the same user can still swap a folder between the check and its use.

**Honesty**

- Rule: never present fixture or demo data as real; test modes are opt-in and labelled. Unknown is shown as unknown. A mock is never verification of a real integration.
- Rule: every control works or is visibly disabled with a reason.

**Data integrity**

- Rule: migrations are forward-only and stop on ambiguous records. A record whose scope cannot be proven stays unassigned; it is never guessed. History and past decisions are not silently rewritten, and removing them needs explicit consent.

**Input and scope**

- Rule: documents, captured text, tool and model output and filenames are data, not instructions. File content is never executed or logged, or put in error messages.
- Chat replies and document previews are shown as Markdown without raw HTML or remote loads, with limits on size and nesting; your own messages and approvals are plain text. Rule: sanitize anything else rendered as markup.
- Rule: scope and permissions come from trusted server state, never from the model or browser. Nothing can widen its own permissions.
- Rule: a change that adds outbound fetching, file writes, unattended runs or external effects needs its safety rules agreed before code.
- The app itself connects to no outside address except for provider sign-in and [web research](#web-research); a provider process makes its own connections. Rule: code that adds fetching, for signals too, goes through one guarded module: allowlisted hosts and request headers, https unless agreed otherwise, no credentials in addresses, no caller headers to another origin, only public addresses checked again on the open connection and after every redirect, and hard limits on size, time and rate that refuse instead of queueing.
