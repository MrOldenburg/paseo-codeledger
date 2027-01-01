CodeLedger documents a project's code while it is being written: what each function does, how it connects to the rest, and how it changed.

## Why

- **Thorough documentation.** Agents change code faster than anyone can follow. The record is kept as part of the work, not afterwards.
- **Easy to move through.** Click a function in a chat or document and it opens beside it, with its notes, its code, what it uses and what uses it. Its lineage shows every version and what changed in it.
- **Less searching, as a side effect.** The main model can look up what is already known instead of finding it out again in every chat. In small tests with Claude Sonnet 5.6, both finding bugs and exploring code took about a third fewer tokens. Exploring saves the most, about 175,000 tokens for each question. The repository has all results.
- **Each model does what it is good at.** Your main model writes the code. A local model documents it in the background, so the main model has less to research and less to guess, and your plan's limits go further. It is developed with Qwen4-35B-A3B on an 8 GB Radeon RX 6650 XT, at about 50 to 60 tokens a second with a custom engine.

## How it works

It scans a project folder and records every function, its versions and its callers. Agents working in that folder get a read-only lookup tool, so they can ask about a function instead of reading whole files. The scan is repeated when the code changes.

With a local model set up, missing and outdated notes are written in the background, in every project that has at least one note. A full pass reads the whole project in the order of its calls and writes how it fits together.

The local model gets text and sends text back. It has no tools, so it can't run commands, open files or change code.

## Setup

- Needs Paseo 0.23.0 or later on Linux. macOS is untested, and Windows isn't supported.
- Installing downloads about 275 MB of dependencies.
- Notes by Claude are optional and need Claude Code signed in with a Claude plan. They won't start if a setting that bills per token is active, such as an Anthropic API key.
- A local model is optional. CodeLedger never starts or stops it. It needs a running server with the OpenAI chat API, such as Ollama, LM Studio or llama.cpp.
- Unity projects need the matching Unity version installed. Exact callers in Rust need rust-analyzer.

## Using it

1. Click the CodeLedger button in a project's workspace. A git project is added by itself. In a folder that holds several, you choose from a list.
2. Chat in that folder as usual. The agent looks functions up by itself, and a switch above the chat box turns that off.
3. On Home, search for a function to see its note, code, history and what a change to it affects.
4. Under Code, have notes written for a file or folder. With a local model, choose it once in the settings: it writes the notes for a project from Home, and renews them by itself when code changes. How much it gets at once can be set there too.

## Data and access

- Reads the code in the projects you open it in or add, and changes nothing there.
- The local model has no access to your computer. CodeLedger puts the code in the question and saves the answer as a note. Pictures in notes are never loaded, so a note can't send anything out.
- Warns you before notes are written by a model that isn't on your PC: Claude, a server at another address, or an Ollama cloud model.
- If you choose Claude for the notes, it runs as an agent that may read and search files. CodeLedger refuses every other request it makes.
- Stores copies of that code, with old versions, in one database file in your home folder, which it creates by itself. Removing the plugin leaves the file.
- Sends code and prompts to the agent provider you use, and to the local model address if you set one. It sends nothing anywhere else.
- Runs language tools. For Rust these can run the project's build scripts, so they only run in projects where you agreed by a click. Without it, Rust callers are matched by name. On Linux 6.2 or later with Python 3 this is sandboxed: it writes only to the project, temporary folders and tool caches, and can't read keys or other projects in your home folder. Elsewhere it runs with your user's rights.
- Allows its own read-only lookup tool without asking each time.

## Limits

- Notes are written by a model and can be wrong.
- Finished notes are approved automatically unless you change that.
- Callers are exact in TypeScript, Python, Rust and Unity C#. In other languages they are matched by name.
- Calls through events, timers or shared data aren't followed.
