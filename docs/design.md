# How CodeLedger works

## Purpose

CodeLedger documents what agents build while they build it, and makes that record easy to move through: from a mention to the function beside it, and from there to its links and its lineage. Saving tokens and time is a side effect, because the main model can use the same record instead of searching. The roles follow from that:

- **The main model writes the code.** It isn't used as a manager of weaker models.
- **The local model documents.** It works in the background, between the turns of an agent, and never changes code.
- **The database joins them.** The local model doesn't report to the main model. It writes to the record, and the main model looks up what it needs.

What this saves is in [measurements.md](measurements.md).

## Principles

- **The record is made along with the code.** Versions and links are saved after each agent turn, and notes follow once the project is quiet.
- **The agent explains, CodeLedger measures.** Test results, dates, token counts, changed code and links are recorded by the plugin, never taken from the agent's word.
- **The process lives in code.** An agent hands in a form to end its step. It never chooses the next one.
- **History is kept.** Changed code, tests and documents become new versions. Only removing a project deletes its records.
- **"Could not check" is never a pass.** It goes to a person.

## A coding job

| Step | Who | Ends when |
|---|---|---|
| Scope | Agent | A person approves the goal, the items, how each is checked and the commands to run |
| Tests | Agent | Every item has a test, or a reason why a person must check it |
| Prove the tests | CodeLedger | Every test fails before the build. One that guards existing behavior may pass if it says so. |
| Build | Agent | The build is handed in |
| Check | CodeLedger | Every item has a result. Failures go back to the agent, up to three tries in all. |
| Document | Agent | The document is complete and approved, automatically unless `CODELEDGER_APPROVAL=person` is set |

If a test is changed after the build began, the old version is also run on the new code and both results are kept.

The agent can't run commands itself during a job. It has `ledger_compile` to check that the code compiles.

CodeLedger runs the commands to prepare and test, and only ones a person approved, compared letter by letter. The agent lists them with the scope, so one approval normally covers both. Before the tests are proved and before each check, any command that isn't on the list stops the job until a person approves it or sends it back. `runTests` in `server/job.ts` checks the list once more before anything starts. Commands with invisible characters are refused, because the person would see something else than what runs.

Approving a command doesn't cover what is in the files it runs. The agent can still change test files and scripts afterwards, and tests run with your user's rights, not in a sandbox.

## Split marks

A job's document is one Markdown text, cut into an entry for each function at marks like these:

```
[[LEDGER-SPLIT 9f3ac27be1508d64 START function=fn_81 type=feature tags=combat,armor]]
**What:** ...
**Why:** ...
**Watch out:** ...
[[LEDGER-SPLIT 9f3ac27be1508d64 END function=fn_81]]
```

The key is random, and is checked not to appear in the project. A line that has the key but isn't an exact mark refuses the whole document, so a damaged mark is never skipped. See `server/split.ts`.

## Scanning

- `scanner/files.mjs` runs as its own program. Tree-sitter finds the functions. Links come from SCIP tools for TypeScript, Python and Rust, and by name elsewhere. Calls to a web address are linked to the server function behind it.
- `scanner/Scanner.cs` handles Unity projects. It is compiled on first use with the compiler inside Unity.
- Code outside functions is saved as one "rest of file" piece per file, so changing a constant also makes old proof out of date.

A project is scanned again after an agent's turn, and once changes made outside Paseo have been quiet for two minutes.

## Notes

With a local model set up, CodeLedger renews the notes of changed functions once a project is quiet. It waits while an agent is working there. If more than 50 functions change at once, such as when you switch branches, it asks first.

A full pass explains all functions again, in the order of the calls: a file comes after the files it uses. For each file the model gets the code, the notes so far, and what the functions around it do. The last job has no functions. It gets every file with its links and the first sentence of each note, and writes the overview. If that is too long for one reading, it gets fewer functions of each file, then fewer files, and is told how many were left out. Documents whose notes have all been renewed are marked as replaced.

## The database

One DuckDB file holds all projects. Only the plugin opens it, because DuckDB lets one program use a file at a time. The schema and the reasons behind it are in `server/db.ts`.

| Group | Tables |
|---|---|
| Work | `projects`, `jobs`, `agent_runs`, `subagents`, `scopes`, `scope_items`, `outputs` |
| Code | `functions`, `function_versions`, `function_links`, `output_functions` |
| Tests | `tests`, `test_parts`, `test_data`, `test_runs`, `side_runs`, `test_run_functions` |
| Documents | `documents`, `doc_entries`, `rejected_attempts` |

Whether a scope item is proven or a note is out of date is worked out when you look, not stored, so it can't go stale.

## Where things are

| Folder | Contents |
|---|---|
| `client/` | The window, tabs and buttons in the Paseo app |
| `server/` | Jobs, records, lookups and the local model |
| `shared/` | Contracts between the two |
| `scanner/` | The code scanners |
| `scripts/` | Leaves the mark by which the plugin finds its own folder (`server/plugin-dir.ts`) |
