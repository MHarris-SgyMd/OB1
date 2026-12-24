# 554. The session hook's forget reaches every brain's queue, and a missed forget can be copied again (SMD-4411)

SMD-1723 PR 3's review passes 7 and 9 named three ways a forget's text stays on a brain this machine copies to:
- a forget the hook never queued, which the first brain then refuses as `FORGOTTEN`;
- a brain with no write key at the forget's run, which got neither the forget nor the drop, so a capture queued for it earlier landed once its key came back;
- the first brain's own queue in a two-way fan-out, never dropped.

**What changed** (`recipes/session-capture-hook/session-capture.mjs`, 1.10.0).
- **`queueForget`:** a forget's queueing, shared by the hook and the new command.
  - Each brain it covers first loses its queued and given-up copies of the thought (`dropCopiesOf`). It covers every configured brain, or the `--brain` one alone, and with every brain also the queues on disk of brains no longer in the config.
  - Then the forget goes in: queued where the brain has a write key, held (`held: true`) where it has none but its `writes/` exists.
  - The brain the forget was made on is queued it too where it has a write key, whatever its queue shows, since a drain racing the drop can write a kept copy back after the drop read the queue. Where it has none, it is held the forget only if its queue still carries a copy. By hand (`sourceAlways` false) it is sent one only where its queue carries a copy, keyed or not, since the command cannot tell a forgotten id from a wrong one (review pass 2).
  - Each brain is its own step: one whose queue cannot be written is logged with the `--copy-forget` that redoes it, and the others still get theirs (review pass 2). A stray queue still carrying a copy that may have landed is logged with the command to run once its brain is back.
  - The `sent`/`sending` rule is unchanged: a copy that may have reached the brain stays, and the forget queued behind it reaches it.
- **`postWrite`:** a forget answered `FORGOTTEN` is sent again by the thought's own `client_key` (`alt`): a kept copy sent again ahead of it lands as a new thought under that key, which a forget by the brain's own id no longer reaches. `FORGOTTEN` then `NOT_FOUND` is done. A plain `NOT_FOUND` carries `notFound`.
- **`drainWrites`:** a held forget is re-dated at its first send, so a key set back after a week doesn't give it up at its first fault. A forget that lands removes the given-up copies of its thought from `writes/dead/`, where one sent again ahead of it and refused for good holds the text. Each outcome carries its file's name.
- **`fanOutPlan` and `fanOutHook`:** a forget with no target goes on to `queueForget`, and each queue it was queued into is drained, the first brain's included; a held one waits for a key.
- **`kickWriteDrains`:** at each session event, the forgets in a keyless brain's queue are marked held, so a forget queued while the brain had its key restarts its week too (review pass 2).
- **`--copy-forget <id> --from <brain>`:** builds the op the hook would have and queues it through `queueForget`. The op's `confirm` is the id, `detach_citations` is true, `--client-key` becomes its `alt`, and its `from` is `--copy-forget`. `--from`, the brain it was forgotten on, is required. `--brain` narrows it to one brain other than `--from`'s, which may be keyless if it has been copied to. It drains each queue in-process and prints every outcome under the brain's name.
  - Without `--yes` it prints, per brain, what it would do, and a warning to check the id and key against the forget's own reply, and does nothing (review pass 2: a wrong id pasted forgot a kept thought on every brain, exit 0, the command having built the `confirm` echo itself).
  - It says "nothing was forgotten" with what to try for a name that found nothing, unless a forget of that name landed ahead of it in the same drain. It says when a held forget, a kept one, one queued behind a running drain, or one a brain's queue could not take has not landed (all exit 1).
  - Exit 2 for an id or key that is no uuid, no `--from`, `--brain` the same as `--from`, an unknown brain, a `--brain` with no write key never copied to, or a config with no other brain to reach.
- **The hook's run whose config does not load:** it logs the forget it could not copy, with the `--copy-forget` (and `--client-key`) that copies it. An unreadable `key_file` or `write_key_file` is named by its setting and path.
- **`--check`:** for a brain with no write key whose queue holds copies, it warns how many wait and how many are forgets. It also names the `--copy-forget --brain` to run, before setting the key back, for a thought forgotten meanwhile on 1.9.0.
- **Review pass 3, what an operator sees:**
  - A brain whose queue cannot be written, and a stray queue's dropped or kept copy, are named in the first brain's log too, the one the README tails; a stray queue's own log is left alone. Under sync a lost forget is exit 1.
  - A forget whose name a forget landed for earlier in the same drain says "forgotten by the forget of it above", not "never copied … its text kept".
  - `--copy-forget`'s plan names a forget of the name already queued for a brain, and what this machine's logs record of a forget of it, or that they record none: the one check there is against a wrong id. Its "nothing was forgotten" line leads with `--client-key`, and says "forgotten already" last.
  - The commands the hook logs give the script's full path, and the lost forget's `--from` is named from the config where its JSON still reads.
- The README's fan-out section and `metadata.json` (1.10.0) say so.

**Held.** The hook's suite [12]:
- **Two-way fan-out:** stable and the canary share one fake store, and stable's own thought is forgotten there already. A forget through stable drops stable's unsent capture and edit of the thought. It keeps the sent copy and queues itself behind it. The copy lands again under the thought's key, and the forget, answered `FORGOTTEN`, is sent again by that key and forgets it; no thought keeps the text.
- **A canary with no write key at the forget's run:**
  - Its unsent copy is dropped, two forgets are held behind a sent copy, and `--check` warns of three copies, two of them forgets. With the key back, the drain sends the sent copy, then both forgets.
  - A held forget back-dated eight days, with the canary away at the first drain, is re-dated and kept, while the sent copy ahead of it is given up. The next drain lands the forget and removes that copy from `dead/`.
  - A keyless brain never copied to gets no `writes/`.
- **`--copy-forget`:**
  - An upper-case id is lower-cased, confirmed and detaching, and forgets the canary's copy.
  - A repeat says nothing was forgotten, exit 1; one behind the hook's own forget, landing first in the same drain, does not.
  - `--client-key` reaches a thought the canary knows by its own key alone. A queued edit of the thought is dropped first.
  - The receiving brain's own id, forgotten there already, with a sent copy ahead: the copy lands again and is forgotten by `--client-key`.
  - The canary away: queued, said so, exit 1, and the next drain sends it. A drain already running: said so.
  - With no write key, `--brain canary` holds the forget, exit 1, and it lands once the key is back.
  - `--brain` leaves other queues alone. `--from` spares the brain forgotten on a hold, which a keyless brain copied to otherwise gets.
  - Without `--yes`: the plan, nothing sent or forgotten. In a two-way fan-out the `--from` brain, with a write key, is sent nothing.
  - Nine bad command lines exit 2 with nothing queued.
- **A queue a brain no longer in the config left:** its unsent copy dropped, a sent one kept and logged with its command.
- **A forget queued before its brain lost its key:** marked held at a session event, and not given up at its first fault once the key is back.
- **A brain whose queue cannot be written** (stable's, two-way): logged with its command, and the canary still gets the drop and the forget.
- **A hook run with an unreadable `write_key_file`:** it names the setting, the path, the lost forget and its `--copy-forget --client-key --from stable`.
- **Review pass 3:** ids and `--client-key` with letters, upper-cased, are lower-cased (the earlier case's ids were digits alone, so it held nothing). The unwritable-queue case checks the canary's queued edit was dropped, not sent, and exit 1 under sync, and is skipped as root. The stray queue's lines are in the first brain's log and none is made in the stray root. The repeat's plan names the queued forget and the log's record of it, and its drain says "forgotten by the forget of it above", never "its text kept". A plan for an id no log records says so.
- **Mutants:** the first commit's eleven, each failing the case that holds it:
  - the first brain's queue not dropped;
  - a keyless brain's queue not dropped;
  - no hold;
  - a hold without `writes/`;
  - the plan skipping a forget with no target;
  - no `--check` warning;
  - the command without `--client-key`'s `alt`, or without the drop;
  - no "stays queued";
  - no uuid check;
  - a keyless `--brain` taken.

  Review pass 1 added thirteen more, each failing too:
  - the first brain not queued the forget;
  - `FORGOTTEN` not sent again by the key;
  - a held forget not re-dated, or not marked held;
  - `dead/` not cleaned;
  - "nothing was forgotten", or the running drain, unsaid;
  - `--brain` dropping everywhere;
  - `--from` ignored;
  - a stray queue not dropped;
  - a keyless `--brain` refused;
  - the lost forget unsaid;
  - the bare errno.

  The first set, re-anchored, still fails on the reworked code; its keyless-`--brain` mutant is gone, the rule having been reversed.

  Review pass 2 added nine more, each failing too:
  - the `--from` brain sent the forget by hand;
  - no `--yes` gate;
  - `--brain` as `--from` taken;
  - one brain's failure stopping the rest;
  - a keyless brain's forgets not marked held;
  - a stray sent copy unsaid;
  - the repeat's "nothing was forgotten" said;
  - the redo advice naming the first brain as `--brain`;
  - the lost forget's advice without `--from`.

  All 32 were run again over the whole diff at this pass.

  Review pass 3 added eight more, each failing too: the notices not in the first brain's log; a lost forget exit 0 under sync; "forgotten above" unsaid; the queued forget, or the log's record, unsaid in the plan; the id, or `--client-key`, not lower-cased; the lost forget's `--from` not filled in. The two pass-2 mutants whose code it moved were run again, each failing.

**Tidied while the files were open.** Four docblocks brought up to what three review passes made their functions do, a closure called once inlined, a dead count dropped, and the test section's stale comments, one label and one wrap mended.

**Not here.**
- **The automatic route the ticket also named,** a repeated forget's `FORGOTTEN` read as "forgotten here; copy it": it needs the hook on `PostToolUseFailure`, which the fan-out doesn't install. The command is the explicit route.
- **A brain out of the config at the forget's run:** its queue on disk loses its unsent copies, but it is held no forget; a sent copy there is logged with the `--copy-forget --brain` to run once it is back.
- **A wrong id or `--client-key` given by hand:** it forgets the thought it names on each brain the forget is sent to. Nothing here can check it (a brain answers whether a name is forgotten only by forgetting it); the plan before `--yes` and the `--from` rule bound it.
- **A forget held for weeks then landing on a thought captured again on purpose** under the same key: the forget wins, by design.
- **A forget queued while its brain had a key, the key then taken away:** it is marked held at the next event the hook captures on (a turn's Stop, a compaction, a session's end), so with none before the key is set back its week runs from when it was queued, and a first fault after a week gives it up (pass 2's adversary, its harness running no such event).
- **A held forget for a brain whose key is never set back:** it stays in `pending/`, and `--check` warns while the brain is in the config.
