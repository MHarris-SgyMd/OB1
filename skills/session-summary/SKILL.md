---
name: session-summary
description: |
  At the end of a work session with Daemonic Brain connected, write ONE summary
  thought — what was asked, what was decided, what changed, and the ids of
  the thoughts the session retrieved as its provenance — through
  capture_thought with derived_from and source. Fires when the user wraps up
  ("wrap up", "we're done", "capture this session", "summarise the session"),
  when a PR is merged or a task is closed, or when the conversation is about
  to end and a decision or a shipped change has not been written down.
author: Michael Harris
version: 1.2.0
---

# Session Summary

## Problem

Capture in Daemonic Brain happens one thought at a time, when an agent chooses to
call `capture_thought`. A session that searched the brain six times, made a
decision and shipped a change leaves nothing behind unless someone says "write
it down". The next session starts from search results, not from the conclusion.

This skill is the agent's half of the fix: one considered summary at wrap-up,
with the retrieved thoughts named as its sources. The
[`session-capture-hook`](../../recipes/session-capture-hook/) recipe is the
floor under it — a hook that derives a mechanical summary whether or not the
agent wrote one. Install both: the hook never misses, the skill says more.

## Trigger Conditions

- The user wraps up: "wrap up", "we're done", "park this", "capture this
  session", "summarise the session", "what did we decide".
- A milestone closes: a PR is merged, a ticket moves to Done, a release is cut.
- The conversation is ending and a decision, a measurement or a shipped change
  made in it is not yet in the brain.

Do not fire on a session with nothing to record (a question answered from the
brain and nothing decided), or when the user has said not to capture.

## Process

1. **Collect the ids.** Every Daemonic Brain search result printed an `ID:` line;
   every capture answered with `id <uuid>`. Gather the ids of the thoughts you
   actually read or built on — not every result that scrolled past. If you
   captured thoughts during the session, include their ids too.
2. **Write the summary** as one thought, in prose a stranger can use later:
   - **Asked** — what the user wanted, in one or two sentences.
   - **Decided** — each decision and the reason; what was declined and why.
   - **Shipped** — what changed: PR or commit, ticket, the rule or number that
     moved. Name files only when the reader must go there.
   - **Open** — follow-ups filed, questions left.
   Lead with the decision. Keep it under about 300 words. No transcript, no
   tool output, no file contents, no secrets — if a credential appeared in the
   conversation, it does not appear here.
3. **Capture it** with `capture_thought`:
   - `content` — the summary.
   - `derived_from` — the ids from step 1. The server validates each; an id it
     does not know refuses the capture, so pass only ids you saw printed.
   - `source` — the harness: `claude-code`, `codex`, `cursor`, or the client's
     name in that shape (lower-case, digits, hyphens).
   - `support` — when your key can read (a capture-only key is refused it),
     the summary's support record: how each source bears on it. One entry per
     thought from step 1 that you actually read or built on, with
     `source_id` the id, `relation` `summarises` (or `supports` where the
     source is evidence for what you concluded, `assumes` where you took it
     as given without checking it), and `set` a number. Put sources in one
     set when the summary needs all of them; give a source a set of its own
     when it would stand on that source alone. `coverage` is `unknown`
     unless you know these are all its sources. Leave out `fingerprint` and
     each `source_fingerprint`: the brain stamps the versions it holds. At
     most 200 entries, and a source at most once in a set. A record past
     either rule refuses the whole capture before anything is written (an
     input error, or `REFUSED_INPUT`): nothing is saved, the summary neither.
     Fix the record — fewer entries, each source once in its set — or send
     the summary without `support`. A record the brain refuses once the
     summary is written (a source it does not hold, say) leaves the summary
     standing: the reply says why the record was not written, and
     `derived_from` still names its sources.
   If a summary for this session already exists (you captured one earlier and
   the session went on), pass its id as `supersedes` instead of writing a
   second one.
4. **Confirm** in one line: the id, how many sources it names, whether its
   support record was written, and that it supersedes an earlier summary if
   it does. Do not paraphrase the summary back.

## Output

One thought in the brain per session, retrievable by what the session did,
whose `metadata.source` names the harness and whose `derived_from` names the
thoughts the session read — so the `trace_provenance` SQL function (migration
025) walks from it to them, and `find_derivatives` from any of them answers
"which sessions used this". Both are database functions, not MCP tools; a
search result marks a superseded hit.

## Notes

- **Provenance is the point.** A summary without `derived_from` is a note; with
  it, it is a record of how the brain was used, which is what a later
  consolidation pass and the memory-utilization report read.
- **`support` says how, `derived_from` says which.** `derived_from` alone
  reads as "consulted": `thought_support` lists those sources and judges
  nothing. A support record says which sources suffice, so the summary reads
  supported while one whole set stands, and unsupported once every set has
  lost a source to a newer version, a delete or a forget
  ([docs/support-records.md](../../docs/support-records.md)). Name only the
  sources you used: a source you name in a set and did not need makes the
  summary fall with it.
- **The hook and the skill coexist.** When both run, the session has two
  summaries: the agent's considered one and the hook's mechanical one, each
  naming the same sources. That is fine — they are different kinds of thought,
  and the hook's `source` lets a reader weigh them apart. Do NOT `supersede`
  the hook's thought while the session runs: the hook captures again at each
  compaction and at the end (SMD-2012), one thought per episode of the session
  (SMD-2013), and each capture supersedes the id the hook itself last wrote
  for that episode — so a checkpoint you replaced mid-session is
  superseded twice, and your summary and the hook's final one both stand as
  current. If you want one, supersede the hook's summary from a LATER session,
  once this one has ended and its final thought exists (your key can read and
  write); the hook's capture-only key may supersede only what it wrote itself,
  so it cannot replace yours. Pass the hook's id as `supersedes` only when you
  are sure of it.
- **A capture-scoped key cannot run this skill** — it has no search. The skill
  runs under the session's own key; the hook runs under its capture key, and
  sends `derived_from` alone: a capture-only key is refused `support`.
- **Other clients.** Cursor, Windsurf or a ChatGPT connector with the write
  tools can use this skill as written; set `source` to the client's name.
