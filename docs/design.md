# How CodeLedger works

## Purpose

CodeLedger documents what agents build while they build it, and makes that record easy to move through: from a mention to the function beside it, and from there to its links and its lineage. Saving tokens and time is a side effect, because the main model can use the same record instead of searching. The roles follow from that:

- **The main model writes the code.** It isn't used as a manager of weaker models.
- **The local model documents.** It works in the background, between the turns of an agent, and never changes code. It has no tools.
- **The database joins them.** The local model doesn't report to the main model. It writes to the record, and the main model looks up what it needs.

What this saves is in [measurements.md](measurements.md).

## Principles

- **The record is made along with the code.** Versions and links are saved after each agent turn, and notes follow right after.
- **The agent explains, CodeLedger measures.** Dates, token counts, changed code and links are recorded by the plugin, never taken from the agent's word.
- **The model only writes text.** What to read and what comes next is decided in code, and nothing a model writes is ever run.
- **History is kept.** Changed code and documents become new versions. Only removing a project deletes its records.

## Who can do what

| | Gets | Can do |
|---|---|---|
| **Local model** | The code of the functions, who uses them, earlier notes, and the last exchange of the chat that changed them | Send text back. `server/local.ts` offers it no tools, which a test checks. |
| **Claude, if chosen for the notes** | The list of functions | Read and search files, look up code and hand in the document. CodeLedger refuses every other request. |
| **CodeLedger** | The project folders you added | Read code, run the language tools that find links, and write its own database |

`rust-analyzer` can run build scripts of the project. So a project with Rust code waits for a click, and each scan asks `createTrust` in `server/scan.ts` whether there was one. Without it `rust-analyzer` isn't started, also when Rust code comes to a project later. And `scanner/sandbox.py` wraps the tool in Landlock rules, which need no rights to set up. It lists what may be read in the home folder rather than what may not.

Earlier versions had coding jobs, in which an agent changed code and commands were run. They are gone. Their records are still shown. So is the box for questions to the local model: a chat does that.

What a model writes is shown as Markdown, and a picture is fetched as soon as it is shown. `noPictures` in `shared/names.ts` keeps any from being shown, so that no text in a project's code can have a model send code to an address. Before notes are written by a model that isn't on this PC, the person is told where the code goes (`leavesPc` in `shared/names.ts`, and the form under **Notes** for Claude). It is a warning, not a block.

The tools for Python and TypeScript don't run a project's own code; only `rust-analyzer` can.

## Split marks

A document is one Markdown text, cut into an entry for each function at marks like these:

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

With a local model set up, every ten seconds CodeLedger looks for missing notes and writes them, one after the other until none is left: first those of changed functions, then the rest. Projects take turns, one file each. If the server is silent for ten minutes or the connection breaks, the file rests and goes on once the server answers again. Before each file the code is scanned again, but only if a file or folder has changed. It waits while an agent is working there, and while other notes are being written. How much goes into one request, and whether the model checks its notes against the code, is set by the person (`shared/model.ts`). A function is never cut in half. When only part of a file is sent, the request says how many functions it has, so that the rest isn't taken for missing. It never asks: a project gets its first notes after a click, and that is the yes for all later ones.

A full pass explains all functions again, in the order of the calls: a file comes after the files it uses. For each file the model gets the code, the notes so far, and what the functions around it do. The last job has no functions. It gets every file with its links and the first sentence of each note, and writes the overview. If that is too long for one reading, it gets fewer functions of each file, then fewer files, and is told how many were left out. Documents whose notes have all been renewed are marked as replaced.

## The database

One DuckDB file holds all projects. Only the plugin opens it, because DuckDB lets one program use a file at a time. The schema and the reasons behind it are in `server/db.ts`.

| Group | Tables |
|---|---|
| Work | `projects`, `jobs`, `agent_runs`, `subagents`, `scopes`, `scope_items`, `outputs` |
| Code | `functions`, `function_versions`, `function_links`, `output_functions` |
| Tests of old coding jobs | `tests`, `test_parts`, `test_data`, `test_runs`, `side_runs`, `test_run_functions` |
| Documents | `documents`, `doc_entries`, `rejected_attempts` |

Whether a scope item is proven or a note is out of date is worked out when you look, not stored, so it can't go stale.

## Where things are

| Folder | Contents |
|---|---|
| `client/` | The window, tabs and buttons in the Paseo app |
| `server/` | Notes, records, lookups and the local model |
| `shared/` | Contracts between the two |
| `scanner/` | The code scanners |
| `scripts/` | Leaves the mark by which the plugin finds its own folder (`server/plugin-dir.ts`) |
