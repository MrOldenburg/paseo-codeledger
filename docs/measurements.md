# Measurements

Does looking code up in CodeLedger save the main model work? These are all the comparisons made so far with the same question asked with and without it. They are few, so read them as a first sign and not as a benchmark. The newest come first.

**How:** Claude Sonnet 5.6 answered questions about real projects. Negative means less with CodeLedger. There are three kinds of numbers:

- **Tokens:** everything the model read and wrote, added up over all steps. Each step reads the conversation again, so most of these are cached tokens.
- **Cost:** in dollars at API prices, as Claude Code reports it. On a plan you don't pay this, but it shows how much work the tokens stand for.
- **Weighted tokens:** tokens counted by price, so a cached one counts for less than a new one. They change about as the cost does.

## Summary

CodeLedger saves on finding bugs, and makes the biggest difference when exploring code.

| Average per question | Tokens without | Tokens with | Saved |
|---|---|---|---|
| **Exploring** (the 4 questions of December 29) | 550,394 | 375,231 | **175,163 (32%)** |
| **Finding a bug** (the 2 bugs of December 30) | 242,330 | 159,832 | **82,498 (34%)** |

The share is about the same. Exploring saves about twice as many tokens for each question, because without CodeLedger the agent reads far more code to answer it. The savings ranged from 14% to 53% on exploring and from 14% to 54% on bugs. Every question counts the same in these averages, however often it ran. The older tests of December 28 aren't included, because only their weighted percentages were kept.

## Finding bugs, three runs each (December 30, 2026)

Two real bugs in a Unity game of about 4,200 functions. The question described what players see, and asked for the cause, the fix and what else is affected.

- **Bug A:** an item that should save the player from death doesn't work against one kind of harm.
- **Bug B:** taking an item off and putting it back on heals the player.

| | Without CodeLedger | With CodeLedger | Change |
|---|---|---|---|
| **Bug A:** tokens | 241,434 | 207,152 | **-14%** |
| Cost | $0.290 | $0.235 | **-19%** |
| Tool calls | 15.7 | 14.0 | |
| Time | 42 s | 40 s | |
| **Bug B:** tokens | 243,227 | 112,512 | **-54%** |
| Cost | $0.299 | $0.166 | **-44%** |
| Tool calls | 17.3 | 10.0 | |
| Time | 46 s | 40 s | |
| **Both:** average tokens | 242,330 | 159,832 | **-34%** |
| Average cost | $0.294 | $0.201 | **-32%** |

**The answers:** all of them named the right function as the cause and proposed a fix that works for it. They were checked by reading the code, not by building the fix. For bug B, all runs with CodeLedger listed every one of the five places in the game that call the faulty function. Without it, one run of three did. Two runs with CodeLedger gave a line number that was off by one.

### Did the notes give the answer away?

Partly, so this was tested as well. The notes on this project were written before the test, and the warnings in them already described both bugs. That is what notes are for, but a bug nobody has noted is a harder case. So the same questions also ran on a copy of the record with every warning removed:

| Average tokens | Without CodeLedger | With, warnings removed | With CodeLedger |
|---|---|---|---|
| **Bug A** | 241,434 | 190,332 (-21%) | 207,152 (-14%) |
| **Bug B** | 243,227 | 145,109 (-40%) | 112,512 (-54%) |
| **Both** | 242,330 | 167,720 (**-31%**) | 159,832 (**-34%**) |

| Average cost | Without CodeLedger | With, warnings removed | With CodeLedger |
|---|---|---|---|
| **Bug A** | $0.290 | $0.219 (-24%) | $0.235 (-19%) |
| **Bug B** | $0.299 | $0.199 (-33%) | $0.166 (-44%) |
| **Both** | $0.294 | $0.209 (**-29%**) | $0.201 (**-32%**) |

Most of the saving stayed. It comes from looking up functions and their callers, more than from being told about the bug. These answers were right as well, and also listed all five callers for bug B.

### Keep in mind

- For bug A, the cheapest run without CodeLedger ($0.250) cost less than the most expensive one with it ($0.277). For bug B the runs didn't overlap.
- The notes on both faulty functions were written by Claude Sonnet, not by a local model. About two thirds of the project's functions had a note.
- Both bugs are in one project, and both have their cause in a single function.

### All runs

| Bug | Setup | Run | Cost | Tokens | Time | Tool calls |
|---|---|---|---|---|---|---|
| A | Without CodeLedger | 1 | $0.313 | 211,429 | 41 s | 16 |
| A | Without CodeLedger | 2 | $0.307 | 283,676 | 42 s | 16 |
| A | Without CodeLedger | 3 | $0.250 | 229,196 | 44 s | 15 |
| A | With CodeLedger | 1 | $0.277 | 210,282 | 39 s | 11 |
| A | With CodeLedger | 2 | $0.209 | 202,257 | 42 s | 16 |
| A | With CodeLedger | 3 | $0.219 | 208,916 | 40 s | 15 |
| A | With, warnings removed | 1 | $0.255 | 203,114 | 41 s | 12 |
| A | With, warnings removed | 2 | $0.219 | 204,398 | 43 s | 13 |
| A | With, warnings removed | 3 | $0.184 | 163,483 | 38 s | 12 |
| B | Without CodeLedger | 1 | $0.267 | 178,960 | 46 s | 16 |
| B | Without CodeLedger | 2 | $0.291 | 240,803 | 42 s | 16 |
| B | Without CodeLedger | 3 | $0.338 | 309,918 | 50 s | 20 |
| B | With CodeLedger | 1 | $0.163 | 93,810 | 39 s | 8 |
| B | With CodeLedger | 2 | $0.144 | 100,445 | 40 s | 9 |
| B | With CodeLedger | 3 | $0.192 | 143,282 | 42 s | 13 |
| B | With, warnings removed | 1 | $0.163 | 82,578 | 35 s | 9 |
| B | With, warnings removed | 2 | $0.230 | 177,140 | 52 s | 15 |
| B | With, warnings removed | 3 | $0.203 | 175,610 | 42 s | 10 |

**Setup:** Claude Code 2.1.358 with Claude Sonnet 5.6, up to six runs at a time in mixed order. Every run could read and search files but change nothing, and had no personal or project settings. The runs with CodeLedger also got its lookup tool and the instructions it gives every chat.

## Two long questions, two or three runs each (December 29, 2026)

Averages.

| Question | Tokens without | Tokens with | Change |
|---|---|---|---|
| Which systems would a change to this function affect, and which callers would go wrong? | 698,128 | 328,005 | **-53%** |
| How does a saved form get from the browser to the disk, and how do other screens find out? | 573,486 | 494,475 | **-14%** |

| Question | Cost without | Cost with | Change | Time without | Time with | Tool calls |
|---|---|---|---|---|---|---|
| Which systems would a change to this function affect, and which callers would go wrong? | $0.62 | $0.35 | **-44%** | 92 s | 75 s | 27 to 22 |
| How does a saved form get from the browser to the disk, and how do other screens find out? | $0.47 | $0.34 | **-29%** | 60 s | 59 s | 39 to 34 |

The first question ran twice without CodeLedger and three times with the current lookup. The second ran twice each, with the lookup as it was earlier that day.

## Two questions, one run each (December 29, 2026)

| Question | Tokens without | Tokens with | Change |
|---|---|---|---|
| How a price is calculated, in a game | 411,482 | 290,456 | **-29%** |
| How sign-out works, in a second app | 518,480 | 387,987 | **-25%** |

| Question | Weighted tokens without | Weighted tokens with | Change | Time without | Time with |
|---|---|---|---|---|---|
| How a price is calculated, in a game | 149,248 | 92,704 | **-38%** | 41 s | 36 s |
| How sign-out works, in a second app | 173,654 | 123,937 | **-29%** | 54 s | 46 s |

## Five kinds of questions, two runs each (December 28, 2026)

An earlier version of the lookup.

| Question | Change in weighted tokens |
|---|---|
| Who calls this function? | **-42%** |
| What does this documented function do? | **-32%** |
| In what order do these things happen? | **-22%** |
| Find a bug | +12% |
| List every place where something happens | +13% |

The bug question took the most work. When agents got more code for each lookup, it rose to +33%. A limit of four functions at a time and a fixed route to follow brought it to +3%, about even. Since then, lookups also include the code of very short functions nearby, so that agents don't open them one by one. The test of December 30 above has the current results.

The other four questions weren't measured again.

## What this shows

- **It saves the most tokens when exploring:** how code works, how it is connected and what a change affects. Those answers are already in the record.
- **The longer the trail, the more it helps.** The largest saving in money was on what a change affects, where the agent otherwise reads file after file.
- **Finding bugs now costs less too.** Early versions made no difference or cost more. The current one took 14% and 54% fewer tokens on two bugs, at 19% and 44% lower cost, with the same quality of answer.
- **It doesn't save on every task.** A full list of places cost 13% more when last measured.
- **Runs of the same question differed by up to 40%,** so a single result can be off by a lot.

## Not measured yet

- Bugs that involve several files or no single faulty function
- Bug hunts with notes written by a local model
- Whole coding tasks, from request to finished change
- Projects where every function has a note
- The effect of a full pass
- Main models other than Sonnet 5.6

The work of the local model isn't in these numbers. It costs no plan tokens, but it does use your computer's time and power. On the PC CodeLedger is developed on (Radeon RX 6650 XT with 8 GB, i9-13900K, 32 GB of memory), Qwen4-35B-A3B writes about 50 to 60 tokens a second with a custom engine.
