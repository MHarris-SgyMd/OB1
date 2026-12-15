# 578. The judge model's passes yield to extraction where they share its slot or load another model beside it — consolidation joined during an inflow no longer slows extraction on such a server (SMD-4495)

**What changed.**

- `server-portable/model-call.ts`: each pass's model calls in the process are counted from asked to settled, a wait for a slot included, and `watchPassCalls(pass, fn)` tells a watcher the count at once and at each change.
- `db/sleep.ts`:
  - **The rule** (`YIELD_WHY`), read once at the start from the configuration: on a local chat endpoint the judge's model is not extraction's (both call `cfg.chat.base`), or extraction's background share of its model is one slot, as `OB1_BACKGROUND_SLOTS` and `OB1_MODEL_SLOTS` count it. Where it applies, the start says `yield:` and why.
  - **The gate:** a third gate beside the live gate and re-embed's turn gate, one a period, in the admit of consolidation and of a model subject sweep (`judgeAdmit`). It is closed while an extraction call is asked for or running, and for `YIELD_GRACE_MS` (1 s) after the last one ends, which covers the writes and the next claim between two of a worker's thoughts. A stretch of extraction's calls (less than the grace apart) closes it for `--max-wait` at most, the CLI's under `off` too; it then opens for a turn of the grace, the passes waiting at it let through, and closes again while extraction's calls go on, the cap counted afresh. A yield's closure has the claim in hand read again before the next call, as a pause's does.
  - **When:** from consolidation's start in a period, however it joined, or a model sweep's where a statement holds consolidation, begun before its first call, to the period's end however it ends; said in the log as the gate first closes (`consolidation and a model subject sweep now yield to extraction's calls, for the rest of the period`). A drain between two captures ends nothing.
- `db/README.md` and `deploy/README.md` describe the rule, the lines, the cap, and a host Ollama the brain counts wrong.
- `db/test-live.ts`: a new section **[38y]** in the sleep shard — the rule's cells by dry run, then four runs — and the scaffold's stub serves a second model and records each call's end.

**Why.** SMD-4468 let consolidation join while writes kept arriving. Its review pass 2 measured, on a stub server of one slot, extraction falling behind captures every 4 s that main kept up with, and consolidation finishing no sooner. This record's stub runs extended that harness: the brain's own slot share installed as the CLI does, a judge model of its own, and a load's cost at the server. Captures every 4 s for 300 s, 20 backlog thoughts, extraction 2–3 s a call, the judge 2 s:

| Shape | Extraction wait, median (s): before SMD-4468 / main / this | Consolidation wait, median (s): before / main / this | Loads |
| -- | -- | -- | -- |
| One slot, one model | 25.6 / 64.4 / 14.5 | 640 / 620 / 590 | – |
| One slot, every 6 s | 16.9 / 15.6 / 12.4 | 469 / 385 / 399 | – |
| One slot, a judge model of its own | 13.4 / 64.7 / 15.0 | 618 / 631 / 608 | – |
| …and a 5 s load | 13.5 / **439** / 20.6 | 638 / 1010 / 657 | 1 / 141 / 13 |
| Four slots, two models, a 5 s load | – / 428 / 19.0 | – / 1011 / 641 | – / 139 / 9 |
| Four slots, one model | 13.1 / 13.3 / 13.0 | 426 / **254** / 255 | – |

Main's swap case extracted 18 of 74 captures by the inflow's end. The four-slot, one-model row is SMD-4468's gain, kept.

The maintainer's choices (2026-11-21):
- **The mechanism.** "Extraction first" in the slots' order changed nothing: 65.6 s. With one worker per pass, extraction never has a call queued at the moment its own call frees the slot. A gate on extraction's calls in hand was prototyped and measured instead.
- **The rule:** one slot, or two models. Always yielding gave back SMD-4468's gain where slots are spare (consolidation's median 420 s against 254 s); yielding only where told one slot left the two-model swaps, the canary's shape (a 7B extracting, a 27B judging).

**Beyond the decision, as built.** The first build yielded from the backlog join until extraction's pool drained. A brief drain between captures ended it for the rest of the period, and started the subject sweep, which asks the judge's model too: extraction's median rose to 22 s, with 37 loads in the swap case. So the yield runs from consolidation's start to the period's end and holds the subject sweep as well, and the cap keeps a thought stalled on long calls, or captures extraction never catches up with, from holding either for good.

**Limits.**
- A host Ollama answering one call at a time while the brain counts four is not seen with one model: compose's note on `OB1_MODEL_SLOTS` already asks for the host's `OLLAMA_NUM_PARALLEL` to be raised to it.
- Decide mode (`OB1_CONSOLIDATE_DECIDER`) is not read: its verdicts go to the decide tier, another server, and are held all the same.
- Two or more consolidation workers are all let through at each turn, so the judge's share past a cap grows with them.
- A pass's start-up probe of its model, and its probes after a failed call, are not held.
- The rule reads the brain's own slot count, not the host's slot broker's: under the broker (SMD-3379) it applies as it would without one, and the broker's residency rule orders loads on its own.
- Under captures extraction never catches up with, the judge gets a turn of a second per `--max-wait`, or the gaps.
- Each turn lets a judge call through, which on a server that swaps models costs two loads: the yield pays only where `--max-wait` is well above a load's cost. At a 3 s cap with a 5 s load it gave nothing over main (review pass 2's run-it: extraction's median 678 s against 687 s); at the shipped 60 s, 23 s against 437 s.

**Review passes.**

| Pass | Finding | Caught | Fix |
| -- | -- | -- | -- |
| — | The yield ended at a drain between captures and the subject sweep ran unheld (extraction 22 s, 37 loads) | run-it (own) | the yield runs to the period's end and holds the sweep, before review |
| 1 | Under two or more extraction workers the gate stayed open from the first cap to the period's end (extraction 149 s against 21 s for one worker) | run-it | past the cap a turn of the grace, then closed again; [38y]'s cap case runs two workers, bounded |
| 1 | The two-model clause yielded on a hosted provider, where nothing loads in turn | cold read, walkthrough | local chat endpoints only; [38y]'s rule cells |
| 1 | A cap reached in the grace marked the next stretch, which ran with the gate open | cold read, run-it | the cap marks nothing; the turn replaced the mark |
| 1 | The yield began at the poll after consolidation's start, its first calls unheld | cold read | begun in `start("consolidate")` |
| 1 | `--max-wait` reached the yield only with the slots' hook in (`off` kept 60 s) | cold read, walkthrough | the CLI passes it as `yieldCapMs` |
| 1 | The watcher outlived a period that threw | cold read | ended in a `finally` |
| 1 | The sweep's yield rested on 3 calls in [38y] | cold read | 5 or more subject questions asserted in the window |
| 1 | The changelog said consolidation finished no sooner, against the record's real run; the host Ollama advice contradicted compose's | walkthrough | the trade stated; raise the host's `OLLAMA_NUM_PARALLEL` |
| 1 | The record said both models stayed loaded in both real arms; main's lost the 7B twice to another brain's embedder | own check | stated |
| 1 | Decide mode held needlessly; consolidation workers all let through at a turn; probes unheld; no switch of its own; the stall-clock sentence | cold read, walkthrough | named as limits, or put right |
| 1 | A stalled thought hung on one slot parked extraction 466 s once | run-it | not this change: the stalled join's race, seen on main too |
| 2 | A model sweep ran unheld where a statement holds consolidation and the sweep has its turn alone | cold read | its own start begins the yield |
| 2 | [38y]'s cap bound left room only for a turn timer firing on time, and extraction could idle into a grace | cold read | eight a turn, extraction slower than the captures (the old behaviour: 90 against 56) |
| 2 | The header, a JSDoc and the upgrade sentence lagged pass 1 (the local clause, the turn, "a share of two or more" alone ending the two-model clause); a dry-run cell read `OB1_CHAT_LOCAL` from the runner | cold read | put right |
| 2 | The gate's timers fuzzed on a virtual clock, 300 seeds × 4,000 changes: never closed past the cap, never closed idle past the grace, never open with calls past the grace (pass 1's bug shape: 18M breaches) | run-it | — |

**Measured after.**
- **A real server** (the maintainer's choice of check): a scratch brain on the maintainer's Mac's Ollama as it runs (`OLLAMA_NUM_PARALLEL=3`, `OLLAMA_MAX_LOADED_MODELS=2`, shared with the stable and canary brains), qwen2.5:7b extracting and qwen3.8:27b judging, as the canary does, vectors stubbed; 20 backlog notes, a capture every 6 s for 300 s, 1,200 s a run, one run each:

  | | Main | This |
  | -- | -- | -- |
  | Extraction call, median | 7.2 s | 3.6 s |
  | Extraction wait, median / max | 121.6 / 206.5 s | 23.1 / 76.2 s |
  | Extracted by the inflow's end | 27 of 49 | 47 of 49 |
  | Consolidation wait, median | 394 s | 599 s |
  | Thoughts judged / subjects asked in the run | 51 / 15 | 40 / 19 |
  | Changes of the loaded set (`/api/ps`, each second) | 15 | 5 |

  No load came between extraction's and the judge's calls: both models fitted side by side. In main's arm another brain's embedder loaded twice (at 244 s and 320 s), putting the 7B out each time (`OLLAMA_MAX_LOADED_MODELS=2`), and at 249 s the server emptied; each model was back within 2–4 s. None came in this arm's. Beside a median wait 100 s longer, those reloads are small, but they are main's arm's alone. The 27B's calls beside the 7B's halved the 7B's speed on the one GPU, so the server behaved as one slot. The trade is the one decided: extraction keeps up, and consolidation judges about a fifth fewer thoughts in the same time while captures come.
- **Two extraction workers** (review pass 1's run-it scenarios, rerun on the fix): extraction's median wait 23.4 s with a judge model of its own and a 5 s load on one slot (pass 1's code 149 s, main 437 s), 14.1 s with one model on one slot (49 s, main 117 s); none judged before its neighbours were extracted.
- **Pauses, outages and a second period** (review pass 2's run-it shapes at the shipped cap, two workers, one slot, a judge model of its own, a 5 s load): extraction's median wait under six live writes and two live captures 152 s against main's 464 s (19 loads against 143); under a 70 s embedding outage, vectorless captures re-embedded in turns, 29 s against 423 s; a second wave of captures in a later period 30 s against 247 s, the yield begun again there. One model on four slots, the rule off: as main (63 s against 68 s, the same calls).
- Stub runs: `~/.cache/smd4495/` on the maintainer's Mac (harnesses `harness/zz-run4495.ts` and `harness/zz-real4495.ts`, outputs `out/`).
- test-live [38y]: the rule's cells and four runs, 5 assertions, in the sleep shard; ten mutants, each killed.

**Tidied while the files were open.** Two tidy readers by slice after review pass 2: every description of the yield brought to "from the start of either to the period's end", the hosted-provider sentence made exact (`OB1_BACKGROUND_SLOTS` holds a hosted endpoint too), long lines rewrapped, the start line's word on the order said only where the order line is, the judge-pass test named once, a dead store and two never-read stub fields dropped.
