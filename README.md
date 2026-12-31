# CodeLedger

A [Paseo](https://paseo.sh) plugin that documents your code while it is being written: what each function does, how it connects to the rest, and how it changed.

![A project overview on the left. On the right, the function findDiscount with its notes, its history and what changed](assets/split-screen.png)

## Why it exists

**To document code thoroughly, while it is being written.** Agents change code faster than anyone can follow, and documentation written afterwards is late, incomplete or never done. CodeLedger keeps the record as part of the work. After each agent turn it records what changed, as a new version with its links to other code. Once things are quiet for two minutes, a local model renews the notes on it.

**To make that record easy to move through.** You shouldn't have to leave a conversation to understand the code it is about:

- **Split screen.** Click a function that is mentioned in a chat or a document, and it opens beside it. You see what it does, why it exists, what to watch out for, and its code.
- **From function to function.** Everything it uses and everything that uses it is one click away. You can also see all that a change would affect, and how one function leads to another.
- **Lineage.** Under **History**, each function shows where it came from: every version and what changed in it. For versions made in a CodeLedger job, it also shows the job, the approved scope, the tests that prove it and the document about it.

**The side effect: it saves tokens and time.** A coding agent usually starts by searching and reading files to find out how things work, and does so again in the next chat. It can use the same record instead. In tests so far, that took about a third fewer tokens, and the answers came a little sooner. [See the results](#does-it-save-tokens)

## The smart model codes, the local model documents

A common setup has the smart model direct the work while a local model writes the code and reports back. CodeLedger turns that around:

| | Common setup | CodeLedger |
|---|---|---|
| **Main model** | Plans, hands out work, reads reports | Writes the code |
| **Local model** | Writes the code | Documents it in the background |

Your code is still written by your best model, with all of its ability. The local model does the heavy, repetitive reading: it explains each function and how the parts fit together, and keeps that up to date. The main model gets that knowledge when it asks for it, so it has less to research and less to guess.

The facts don't depend on either model. Functions, versions and links come from a scan of the code, and test results from running the tests.

**It doesn't take a big graphics card.** CodeLedger is developed with Qwen4-35B-A3B on a Radeon RX 6650 XT with 8 GB, an i9-13900K and 32 GB of memory. A custom engine, a fork of Strata, keeps part of the model in normal memory and writes about 50 to 60 tokens a second. That is enough to write notes in the background while you work.

**In effect, your main model gets more done.** What it doesn't spend on searching is left for the work itself, so the same plan limits go further. The local model's reading and writing costs no plan tokens.

A local model is optional. Any server with the OpenAI chat API will do. Without one, the scan and the lookup work the same, and Claude can write the notes.

## Does it save tokens?

In most tests so far, yes. **It saves on finding bugs, and makes the biggest difference when exploring code.**

| Average per question | Tokens without | Tokens with | Saved |
|---|---|---|---|
| **Exploring:** how something works, or what a change affects (4 questions) | 550,000 | 375,000 | **175,000 (32%)** |
| **Finding a bug** (2 bugs) | 242,000 | 160,000 | **82,000 (34%)** |

Both save about a third. But exploring means reading much more code, so each question saves about twice as many tokens. The best case was what a change to a function would affect: 370,000 fewer.

Each test on its own:

| Task for Claude Sonnet 5.6 | Tokens without | Tokens with | Tokens | Cost |
|---|---|---|---|---|
| Find a bug: an item's effect can be repeated for free | 243,000 | 113,000 | **-54%** | **-44%** |
| Find a bug: a rescue that fails for one kind of harm | 241,000 | 207,000 | **-14%** | **-19%** |
| What would a change to this function affect? | 698,000 | 328,000 | **-53%** | **-44%** |
| How is a price calculated? | 411,000 | 290,000 | **-29%** | **-38%** |
| How does sign-out work? | 518,000 | 388,000 | **-25%** | **-29%** |
| How does a saved form get from the browser to the disk? | 573,000 | 494,000 | **-14%** | **-29%** |

These are averages of one to three runs. Tokens are everything the model read and wrote, and each step reads the conversation again, so most are cached tokens at a much lower price. That is why tokens and cost don't fall by the same share. Answers also came 1 to 17 seconds sooner.

**The bug answers were as good or better.** Every run found the right cause, with and without CodeLedger. For the first bug, all runs with it also listed every place in the game that calls the faulty function. Without it, one of three did.

**It isn't only the notes.** They already warned about both bugs, so the test was repeated with all warnings removed. On average it then used 31% fewer tokens instead of 34%, and cost 29% less instead of 32%.

**It doesn't help everywhere.** Listing every place where something happens took 13% more in an earlier test, and whole coding tasks haven't been measured yet. These are small tests on two projects. [All results and how they were measured](docs/measurements.md)

## What it does

- **Code lookup.** CodeLedger scans a project and records every function, its versions and its callers. Agents working in that folder get a read-only `ledger_code` tool, so they can look up a function instead of reading whole files.
- **Notes.** A model on your own computer, or Claude, writes what each function does, why it exists and what to watch out for. The local model renews those notes when the code changes.
- **Full pass.** The local model reads the whole project in the order of its calls, and writes how it all fits together.
- **Coding jobs.** You approve a scope and the commands it needs, and an agent writes the tests and the code. CodeLedger runs the tests itself and sends the agent back if they fail, up to three tries. The agent then documents what it built.

## Install

```sh
paseo plugin add git:MrOldenburg/paseo-codeledger
```

This downloads about 275 MB of dependencies, including the database, so there is nothing else to set up. Plugins aren't sandboxed: they run with your account's access, so read the code first if you're unsure.

If Paseo says plugins are off, turn on **Enable plugins** under **Settings > Plugins** first.

To update it later, run `paseo plugin update codeledger`. To remove it, run `paseo plugin remove codeledger`.

## How to use it

### 1. Add a project

Open the project in Paseo and click the **CodeLedger** button at the top of its workspace. What happens next depends on the folder:

- **A git project** is added by itself.
- **A folder that holds several git projects** shows a list of them. Click **Add** next to the one you want, and it opens when it's ready.
- **Any other folder** has an **Add this project** button.

You can also add projects without opening them: open **CodeLedger** from the Paseo sidebar and click the gear. Your other Paseo projects are listed there with an **Add** button, and you can type any other folder.

If you remove a project from CodeLedger, opening it doesn't add it again until you say so.

Scanning uses no AI and doesn't edit your code. After this, the project is scanned again by itself when its code changes.

### 2. Chat as usual

Start a Paseo chat in the project's own folder. Chats in a folder above it don't get the lookup. The agent is told to look functions up in CodeLedger, so you don't have to ask for it. Above the chat box, **CodeLedger on** shows that it's active. Click it to turn the lookup off for that chat.

The **CodeLedger** button at the top of a workspace opens it beside the chat. **In this chat** then shows which functions the agent looked at or changed. You can also click a function's name in a message to open it.

### 3. Find a function

On **Home**, type a function's name. Once it has a note, words that describe what it does work too. Open a function to see its note, code and history, plus:

- **What a change affects:** everything that depends on it, directly or through other functions.
- **How it leads to another function:** the chain of calls between two functions.

### 4. Write notes (optional)

A note says what a function does, why it exists and what to watch out for. New notes are approved automatically, so there is nothing to confirm. To approve them yourself, see [Settings](#settings).

- **With Claude:** under **Code**, open a folder or file and click **Write notes for this file** or **Write notes for this folder**. Choose a Claude model and how many files to do, then click **Write them**. This counts toward your Claude plan's limits.
- **With a local model:** click the gear. Under **Model on this PC**, enter the server's address, click **Find models**, choose one and click **Save**. Then click **Write the missing notes** on **Home**.

**Full pass:** click **Full pass** on **Home**, or next to a project behind the gear, to have the local model read everything again. It goes from the bottom up: each file comes after the files it uses, and is read together with the notes on what is around it. Every note is renewed. At the end it writes one document on how the whole project fits together, which **How it fits together** on **Home** opens. While the local model works, **Jobs** shows the text as it is written. An old note stays until its new one is written. If notes are being written already, the full pass takes over.

With a local model you can also ask questions about the project in the search box on **Home**. It renews notes by itself when code changes, unless you turn off **Write notes by itself**.

### 5. Run a coding job

A job edits the files in your project folder, and stopping it doesn't undo those edits. **Commit your work first.**

1. Under **Jobs**, click **+ New job** and choose **Change something**.
2. Say what should be done, choose a model and click **Start job**.
3. Read the scope: what will be true at the end, how each item is checked, and the exact commands the job may run. Click **Approve scope and commands**, or write a note and click **Reject scope**.
4. Wait. The agent writes the tests and the code, and CodeLedger runs the tests. If the agent wants a command you haven't approved, the job stops and shows it to you first. If they still fail after three tries, the job stops and says which items failed.
5. If something can't be tested automatically, you're asked to check it. Mark it right or wrong.
6. Read the finished document, with the test results, under **Jobs**.

**What approving a command means:** only those exact commands run, as often as the job needs them. Approving a command doesn't cover what is in the files it runs. The agent can still change test files and scripts afterwards, and tests run with your user's rights, not in a sandbox. Only run jobs in projects where you would let an agent run the tests.

Paseo notifies you when it's your turn. If your plan's limit is reached, the job pauses. Click **Resume job** when the limit has reset.

## Requirements

| For | You need |
|---|---|
| Everything | Paseo 0.23.0 or later, with plugins enabled, and `npm` and `git` on the computer that runs it |
| Operating system | Linux. macOS is untested, and Windows isn't supported. |
| Jobs and notes with Claude | Claude Code, signed in with a Claude plan |
| Jobs and notes with a local model | A server with the OpenAI chat API, such as Ollama, LM Studio or llama.cpp |
| Exact callers in TypeScript | A `tsconfig.json` in the project |
| Exact callers in Rust | `rust-analyzer` |
| Unity projects | The project's Unity version in `~/Unity` or `~/Unity/Hub/Editor`, and a project that has compiled once |

CodeLedger won't start a Claude job if a setting that bills per token is active, such as `ANTHROPIC_API_KEY`.

## Languages

JavaScript, TypeScript, Python, Rust, Go, Java, Kotlin, Scala, C, C++, C#, PHP, Ruby, Swift, Dart, Lua and Bash.

Callers are exact in TypeScript, Python, Rust and Unity C#. Elsewhere, or if the language's tool fails, they are matched by name, which can miss some or add wrong ones. The scan result says when that happened.

## Settings

**Local model:** until you choose one, nothing local runs. These are optional:

- **Start command:** CodeLedger runs it when the server is needed, and stops the server after 10 idle minutes.
- **Free memory needed (GB):** CodeLedger won't start the model by itself with less than this.
- **Coding agent:** a Paseo provider and model that runs an agent on that server. Without it, a local model can't do jobs that change code.

**Approving documents:** you always approve a job's scope, the commands it runs, and any check a test can't make. Finished documents are approved automatically and marked as unread. To approve each one yourself, set `CODELEDGER_APPROVAL=person` in the environment Paseo runs in, then restart Paseo.

## Your data

Everything is stored in one file that CodeLedger creates by itself: `~/.local/share/codeledger/codeledger.duckdb`. It holds copies of your code, including old versions.

- **Removing a project** in CodeLedger's settings deletes its notes, documents and job history for good. Your code stays as it is.
- **Removing the plugin** leaves the file, so your records are there if you install it again. Delete the folder to erase them.

Code and prompts go to the agent provider you use, and to the local model address if you set one. CodeLedger sends nothing anywhere else.

## Limits

- Notes are written by a model and can be wrong. The local model checks each one against the code once, but nobody else does unless you read them.
- A job is only as good as its tests. A weak test gives a false pass.
- Scanning a Rust project runs `rust-analyzer`, which can run the project's build scripts. Only open CodeLedger in code you trust.
- Calls through events, timers or shared data aren't followed.
- Only one job can run in a project folder at a time.
- Unity projects with `.asmdef` files are refused, and C# outside `Assets` isn't read.
- The record isn't a security barrier. Agents run under your account and could reach the file.

## Development

```sh
git clone https://github.com/MrOldenburg/paseo-codeledger.git
cd paseo-codeledger
npm install
npm run typecheck
npm test
paseo plugin install "$PWD"
```

After a change, run `paseo plugin reload codeledger`. If you move the folder, run `npm install` again. [docs/design.md](docs/design.md) explains how it works.

## License

[MIT](LICENSE)
