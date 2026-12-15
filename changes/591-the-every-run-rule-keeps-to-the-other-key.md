# 591. The every-run rule keeps to the other key's claim row (SMD-4579)

**What changed.**

- `db/extract-entities.ts`: the rule that runs at a run's first pass returns a finished row only when another extraction key's finished claim row for the thought is the later one. Its second sign, the other key's lineage row on the thought's entities, is gone.
- A switch is as it was. `--switch-key` to a key used before still returns a finished row with no lineage row of that key at the thought's fingerprint, so it returns a thought another model wrote outside the pools. The operator has then asked for the brain under that key.
- `db/test-live.ts`, section [10]: one new row, and the row for a key moved back by hand changed. `deploy/README.md` and `db/README.md` say what a run leaves.

**Why.** The lineage sign was added in SMD-2607's review pass 2 for a brain switched back before that fix, with a thought read under the other key and then edited. It is true as well of any thought another model was run over on purpose with no pool. Both dogfood brains hold such thoughts.

**Measured, on the brains.** Read on 2026-11-25, counts, key names and dates only:

| | stable | canary |
| --- | --- | --- |
| Recorded key | `extract:qwen2.5:7b@p2` | `extract:qwen2.5:7b@p2` |
| Extraction keys with claim rows | 1 | 1 |
| Finished rows another key's claim row finished later (the rule now) | 0 | 0 |
| Finished rows whose entities carry another key's lineage (the sign removed) | 22 | 22 |

All 22 are under `extract:qwen3.8:27b@p2`, their lineage dated 2026-09-23, after the recorded key had finished them, with the 27B's mentions and edges standing alone. What ran the 27B over them is not known. A run with the sign would have read the 22 again under the 7B, unattended. Neither brain had run a tree with the sign.

They are not the long-document gold's corpus, as this change's first commit and its ticket supposed from `evals/fixtures/longdoc-grades.json`'s account of itself ("mixed 7B/27B extraction"). Counted on both brains the same day:

| | stable | canary |
| --- | --- | --- |
| The fixture's 16 thoughts on the brain | 16 | 16 |
| Of them, among the 22 | 0 | 0 |
| The fixture's 309 entities on the brain | 302 | 302 |
| Of them, mentioned only by the 22 | 0 | 0 |

So the gold was never at risk from the rule. What was: 22 readings a larger model made on purpose, replaced by the default model's with nothing said.

**Measured, on a scratch Postgres.** In section [10], after the switch back: one thought's entities written under a third key with no claim row for it. A run under the recorded key makes no call and returns nothing, `--status` counts none, and the thought keeps that reading.

| Mutant | Result |
| --- | --- |
| The lineage sign put back in the every-run rule | [10] fails two rows: the run makes 1 call and the outside reading is replaced by the recorded key's |

**Measured after.** The `claims` shard of `db/test-live.ts`, 255 of 255.

**Given up.** On a brain switched back before SMD-2607, a thought the other key's pool read and that was then edited (its row there pending again) is returned by no run. A switch made since returns it. Neither dogfood brain was ever switched back, and no other brain is known to be in that state.

**Not taken.** Keeping both signs with a way to mark a reading as meant to stand. It needs a new mark and a writer for it, to protect a case no brain is in.

**Corrected.** The first commit's message and code comment called the 22 the gold's corpus. The count above was read after it; the comment is changed, and the message stands as written.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | `deploy/README.md` gave "an eval's corpus" as its example of a reading written outside the pools, the guess the count had refuted. | cold-read | The example is gone. |
| 1 | The SMD-2607 record, in the same release, still describes the every-run rule with two signs. | cold-read | It gains one line that points here; the rest stays as history. |
| 1 | The run's line said "another extraction key's pool read", while `--status`, `--dry-run` and the line for a key recorded meanwhile said "another extraction key read since". | cold-read | All four say the pool's. |

**How it was missed.** SMD-2607's review asked whether the rule could loop and whether an eval wrote under an extraction key. It did not count what the brains already held. The counts above were first read after the merge.
