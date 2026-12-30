# Measurements

Does looking code up in CodeLedger save the main model work? These are all the comparisons made so far with the same question asked with and without it. They are few, so read them as a first sign and not as a benchmark.

**How:** Claude Sonnet 5.6 answered questions about real projects. Tokens are weighted by price, so a cached token counts for less than a new one. Negative means less with CodeLedger.

## Two questions, one run each (December 29, 2026)

| Question | Tokens without | Tokens with | Change | Time without | Time with |
|---|---|---|---|---|---|
| How a price is calculated, in a game | 149,248 | 92,704 | **-38%** | 41 s | 36 s |
| How sign-out works, in a second app | 173,654 | 123,937 | **-29%** | 54 s | 46 s |

## Five kinds of questions, two runs each (December 28, 2026)

An earlier version of the lookup.

| Question | Change in tokens |
|---|---|
| Who calls this function? | **-42%** |
| What does this documented function do? | **-32%** |
| In what order do these things happen? | **-22%** |
| Find a bug | +12% |
| List every place where something happens | +13% |

The bug question was measured twice more. When agents got more code for each lookup, it rose to +33%. Agents now get at most four functions at a time and a fixed route to follow, which brought it to +3%: about the same as without CodeLedger. The other four weren't measured again.

## What this shows

- **It helps most when the question is about how code is connected or what it does.** Those answers are already in the record.
- **It doesn't save tokens on every task.** Finding a bug cost about the same, and a full list of places cost more.
- **Runs of the same question differed by up to 40%,** so a single result can be off by a lot.

## Not measured yet

- Whole coding tasks, from request to finished change
- Projects where every function has a note
- The effect of a full pass
- Main models other than Sonnet 5.6

The work of the local model isn't in these numbers. It costs no plan tokens, but it does use your computer's time and power.
