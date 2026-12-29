# 886. `ctx.call` held to the operation's bound, PR 1: declared calls, the operation's scope (SMD-5498)

PR 1 of SMD-5498, a child of SMD-3477. PR 2 lets a declared call reach another plugin's operation.

**Why.** `docs/brain-coordinator.md` ("Identity", "One bound for both implementations") gives a handler and a workflow one bound: the caller's scope intersected with the operation's, and the calls the operation's declaration lists. Before this, a handler's `ctx.call` acted with the caller's whole scope, so a write-key caller of a read operation had a handler that could write, and no manifest said what an operation calls.

**What it adds.**
- **`calls` on an operation and a hook** (`server-portable/plugin-sdk.ts`): the core operations its handler calls. Left out, it calls none.
- **The bound, as one function** (`server-portable/core/bound.ts`): `boundOf(caller, declaration)` and `boundAllows(bound, name)`. The REST core admits a caller only to an operation its key covers, so the intersection is the operation's own scope; for a hook it is capture. SMD-5501's run path, not built yet, is to reuse it.
- **`ctx.call` held to it** (`server-portable/core/plugins.ts`'s `contextFor`, which now takes the declaration):
  - an unlisted call is refused `CALL_NOT_DECLARED`;
  - a listed call past the bound's scope is refused `FORBIDDEN`;
  - the rest run with the bound's scope, the caller's name, key and agent kept for the audit row. `ctx.caller` still reports the key and its own scope, and `ctx.bound` (new) the bound's;
  - an operation's context closes as its handler settles, so a `ctx.call` through one a plugin kept past its request is refused `CONTEXT_CLOSED` and logged, never thrown (a hook's is never closed: its deferred work may run after its answer).
- **A call the bound refuses is logged** by `ctx.call`, with the plugin and the call, so a missing declaration is found even where a plugin answers the refusal as something else.
- **The load** (`manifestProblems`) refuses a `calls` entry that is no core operation, one named twice, or one past the declarer's own scope.
- **Every calling plugin declares its calls.** Eight do: adaptive-capture, agent-memory, example, family-calendar, home-maintenance, professional-crm, readwise and smart-ingest. The ticket counted seven and missed family-calendar, whose only calls are the SDK's `keepRowItem`'s, made in the SDK. Those helpers call for home-maintenance too: its three operations through `keepRowItem`, two of them through `keepItemPriority` as well. Each operation's list equals the calls a path through its handler can make for the rows it keeps, its own helpers' and the SDK helpers' included: home-maintenance's recurring tasks reopen, so its lists hold `set_item_status`, and family-calendar's leave out `keepRowItem`'s `set_item_status`, as its rows are never done nor reopened. Every one is within its operation's scope, so the narrowing refuses nothing a shipped plugin does.

**What a caller sees change.**
- **agent-memory's `writeback` stays a capture operation** (the maintainer's choice, 2026-12-22): its main callers are capture keys, agents and importers. A write key calling it now captures with capture scope. If a memory's text is already a thought, that thought is kept as it is rather than given agent-memory's labels (the core's capture-key rule), and the audit row records capture scope. Recall is unchanged: it reads agent-memory's own table.
- **adaptive-capture's `complete` is a write operation now** (the maintainer's choice, 2026-12-22). Its capture sends the outcome's own `client_key`, so a completion retried after its capture landed captures one thought. It sent it only for a key that could read, and that key's read scope reached the core through a capture operation, which the bound now stops: a capture-scope call may not send a `client_key`, whose dedup reply says whether an id exists. Of the three ways out (`complete` a write operation; capture-scoped with no `client_key`, a retry able to capture twice; the bound checked but the call run with the key's whole scope), the maintainer chose the first. `classify` became a write operation too (the maintainer's choice, review pass 2): an outcome is its classifier's, so a capture key that may classify but not complete would make outcomes no one could complete. A capture key sees none of the plugin's tools now. The plugin goes to 2.1.0, and agent-memory to 2.3.0 for its `writeback`.

**The version.** A minor, a deliberate exception the maintainer chose (2026-12-22) to MAINTAINING.md's written rule. That rule makes MAJOR a tool removed from the MCP surface and a route that stops answering a configured client, and a capture key loses `adaptive_capture_classify` and `adaptive_capture_complete` from its tools and has both routes answer 403. The exception: the brain has no live users, and the capture keys that called them are this repo's own. The Upgrading line names it.

**Tests.**
- test-plugins [1]: six load refusals.
- test-plugins [5]:
  - an undeclared capture refused for a read key and a write key;
  - a declared capture served with the bound's scope;
  - a read key with no bound in a capture operation;
  - a call past a bound's scope;
  - a hook's undeclared call, through `contextFor` and through `runHook` with a loaded hook;
  - `ctx.bound`;
  - a context kept past its request, after a handler that answered and one that threw, refused `CONTEXT_CLOSED`.
- test-plugin-ports: a capture key's `classify` and `complete` are 403, the two completions' race runs on a write key, and the thresholds row loses the capture key's `lesson`.
- test-rest-sql: its rows that reach the core through `contextFor` directly declare their principal's own scope and every call, as `ctx.call` stood before.
- test-plugins-sql: its hand-built hooks declare `capture_thought`.
- Every plugin suite passes with each shipped plugin's calls declared and nothing more.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | An operation's context kept past its request (module state, a timer) still called the core with that request's caller and bound, unchecked; there before this PR too | cold-read | the context closes as the handler settles, and a later `ctx.call` throws; a [5] row |
| 1 | A handler could branch only on `ctx.caller.scope`, the key's, while its calls run with the bound's: the pattern adaptive-capture used before would be refused | cold-read | `ctx.bound` says the bound; plugins/README says to branch on it; a [5] row |
| 1 | agent-memory's `writeback`, called with a write key, now captures as a capture key, which the docs did not say | cold-read | kept, the maintainer's choice; the fragment and plugins/README say what changes |
| 1 | The SDK's item helpers answered a call the bound refused as `failed` alone, so a missing declaration would fail silently | cold-read | they logged it (moved into `ctx.call` in pass 3) |
| 1 | adaptive-capture's README still described a capture key completing, and a leaked capture key moving thresholds; family-calendar declared `set_item_status`, which its rows never reach; the record still said `ctx.call` acts with the caller's whole scope; plugins/README said a write key writes nothing through a read operation, true of `ctx.call` alone; one [5] message claimed the narrowing where its row tests the declaration; bound.ts's comment left out the no-bound case | cold-read | each corrected |
| 2 | Pass 1's closed context threw from an async `ctx.call`, a rejection: a kept context called from a timer would leave it unhandled, which stops the server on Bun, every client with it | cold-read | a closed context answers `CONTEXT_CLOSED`, logged, never thrown; the [5] row covers a handler that answered and one that threw |
| 2 | adaptive-capture's `classify` stayed open to capture keys, and its description told them to complete next, which now answers 403: their outcomes would stay open for good, as an outcome is its classifier's | cold-read | `classify` is a write operation too, the maintainer's choice |
| 2 | The version's reason misread MAINTAINING.md: its contract makes MAJOR a tool removed and a route that stops answering a configured client, which a capture key now meets | cold-read | the maintainer, asked again with the rule's words, kept a minor as a stated exception, written in the record |
| 2 | agent-memory's README still said a write key's write-back merges its keys; the plugin-building spec and the example's README did not mention `calls`; the docs said a hook's context lasts its deferred work, where it is never closed; the record's step-2 list had no built marker; a code comment said the close reached all of `ctx`, where it covers `ctx.call`; the helpers' log line named no call and worded `FORBIDDEN` as a missing declaration | cold-read | each corrected; agent-memory to 2.3.0, both plugins' dates |
| 3 | The Changelog's Upgrading line named neither change a caller meets (a capture key refused adaptive-capture's two tools, agent-memory's `writeback` no longer merging), though the minor's exception rested on it naming them | cold-read | named |
| 3 | `ctx.call` logged a refused call only inside the SDK's item helpers, so a plugin's own call that a missing declaration refused failed silently, and the example answers a refused `fetch` as `NO_SUCH_THOUGHT` | cold-read | `ctx.call` logs `CALL_NOT_DECLARED` and `FORBIDDEN` itself, naming the plugin and the call |
| 3 | No row ran a loaded hook through `runHook`, so a hook handed every call would have passed | cold-read | a [5] row runs a hook with no `calls` through `runHook` |
| 3 | The Tests paragraph was behind the rows the passes added and the plugin suites' changes; the `ctx.call` doc still said a read operation's write is `FORBIDDEN` and left out `CONTEXT_CLOSED`; the item helpers' docs, plugins/README and the agent spec did not say what an operation must list for them; a home-maintenance count and a pass 1 row were short | cold-read | each brought up to date |
| 4 | plugins/README told a plugin to branch on `ctx.bound.scope` for a `client_key`, which a capture operation's bound never allows: following it, a retried capture captures twice | walkthrough | it says what a call may send follows the operation's scope, and an operation that needs a `client_key` is a write operation; the SDK's `bound` doc likewise |
| 4 | The docs gave no rule for answering a refusal of the plugin's own making (`CALL_NOT_DECLARED`, `CONTEXT_CLOSED`, the bound's `FORBIDDEN`), and copying the example answers it as the caller's input (`NO_SUCH_THOUGHT`) | walkthrough | plugins/README: throw, so it is answered `FAILED`; assert the item helpers' `did`; await them |
| 4 | The `calls` load rules sat under review rules, though the server refuses them at start for every manifest in the tree, and the one-name-once rule and capture's not reaching read were said nowhere; the helpers' calls were listed three ways; several field lists and the agent spec's sample left out `calls` | walkthrough | the rules under "Checked when the server starts", the helpers' calls said one way, `calls` in each list and the sample |
| 4 | The record said SMD-5501's run path reuses the bound, which is not built; two table rows were short of their commits | cold-read | "is to reuse"; the rows completed |
| tidy | Text four passes left behind: the await rule and the helpers' calls said twice in plugins/README, a "no longer" and an "as before" a reader of the merged file cannot follow, the record's "the ticket counted seven" not saying which plugin it missed, comments citing a review pass with no ticket, a doc comment saying two refusals are logged where three are | cold-read | 27 items from two readers by slice and 1 of mine, each shown to change no code: the touched TypeScript compiles the same |
