# 879. The setup guide says which tools each key sees, not how many — its twenty-one and fourteen had drifted from the catalog's count with each tool added (SMD-4779)

**What changed.** `docs/01-getting-started.md`'s Step 7 "Done when" sentence drops its two counts. It now says a write key sees every tool (its six examples kept) and a read key the tools that read, that `server-portable/tools.ts` lists each tool with the scope that unlocks it, and that a plugin's tools follow the same rule. Its last sentence said `search` and `fetch` are tools "every client sees"; it now says a read key and a write key both see them, since a capture-only key sees neither. The wording follows `primitives/remote-mcp/README.md`'s "Keys and Scope", which already says what each scope sees without a count.

**Why.** The sentence said "twenty-one for a write key", "fourteen for a read key". When the ticket was filed (`e2099042`), the catalog held 56 tools: 27 read, 8 capture and 21 write. So the twenty-one was the write group alone, which a write key sees together with the read and capture groups, and the read key's fourteen was stale. At this branch's base the catalog holds 75: 40 read, 8 capture, 27 write. Twenty-two commits changed `tools.ts` between the two. Nothing read the sentence, and a brain with plugins shows more tools than `tools.ts` lists, so no single count would be right for every brain.

**Held.** No check is added: the ticket asks for one only if the numbers stay. The sentence now names the scope rule `tools.ts` states (`UNLOCKS`: a write key unlocks the read, capture and write groups, a read key the read group). That stays true as tools are added, so a new tool needs no edit to the guide.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The guide's new clause on a plugin's tools sat just before "Two of them, `search` and `fetch`", so "them" read as two of a plugin's tools | cold-read | "Two of the core tools" |
| 1 | This record said no `.md` file states a tool count; the dated dashboard analysis and the ADR citing it, the listen-stream and client-refresh measurements and each plugin's README do (the search's `\b` matched nothing under `git grep -E`) | cold-read | "Not taken" says which documents state a count and why none gives the core catalog's current count as current |

**Not taken.**
- **Restating the counts (75 and 40) with a check that holds them to `tools.json` by scope.** It would keep the guide right, but every pull request that adds a tool would also have to edit the setup guide. The catalog changed in 22 commits in the weeks before this one. A plugin's tools would still be left out of the count. A reader checking their setup needs to know what each key shows, not the exact number.
- **A check that refuses a tool count in any `.md` file**, as check 45 refuses a suite's assertion count. Other documents do state counts, but none of them gives the core catalog's current count as current. Two give a count of the core catalog from a dated analysis: the three-dashboard analysis's "17 tools", read from `main` on 2026-09-27, and the operator-surface ADR's "13 of the 17 core tools", which cites it. The listen-stream and client-refresh pages give measured counts of one run ("49 tools before, 24 after"). Each plugin's README counts its own operations ("all seven tools for a write key"), and the records under `changes/` and `CHANGELOG.md` keep theirs. A check would have to tell these apart from a stated catalog count, and the one stated count it would have caught was this sentence.
