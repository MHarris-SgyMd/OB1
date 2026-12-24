# 713. test-live's shards rebalanced off ci-parity's 600 s limit, and a row near its limit named in the run's last lines (SMD-4882, SMD-4788)

**What changed.**
- **The shards** (`SHARDS` in `db/test-live.ts`), by the section times of main's runs 48854444836, 48857443455 and 48872192110 (each section's header timestamp to the next one's in its CI cell's log, the median of three):
  - [38s], the scheduler's subject sweep (128 s), mostly its clock, from sweep to the rest, where it ran first (SMD-3306);
  - [38t], re-tag under the scheduler (64 s), from the rest to extract;
  - [29], db/retag.ts (59 s), from the rest to long;
  - [8], [37], [41] and [48], four short sections (~25 s) that ran on the rest's CPU, from the rest to sweep.

  By those times sweep goes from ~517 s of sections to ~413, the rest from ~427 to ~408, long from ~352 to ~411 and extract from ~326 to ~390; claims (~422) and sleep (~420) are untouched. [33] and [35] stay in the rest, after the sections that write the tickets they check.
- **What moved with them** (review pass 1). Each moved section cleans up after itself or starts from a scaffold that clears what it reads. Three things a section checked by its place now hold elsewhere:
  - [48] no longer runs after [16]'s re-apply of migrations 102, 111, 120 and 130 and their restore, so the rest checks that restore only through the sections still after it there, [38s] among them;
  - [33] and [35] no longer see [8]'s and [29]'s writes, which every shard's `[end]` drift check still reads;
  - [51]'s comment named [29] for the enhanced-thoughts columns a full run leaves; they are [18]'s, which it cannot drop, and [52] after [51] reads one.
- **Where a new section goes.** The `SHARDS` docblock says it: to the shard with the most room by main's CI section times, the rest keeping more room than the others since it grows most on the Mac under load.
- **A row near its limit.** `row` writes a row that passed in nine tenths of `ROW_LIMIT` or more (540 s of 600) to a file main makes and exports as `PARITY_NEAR`, before it reads the environment its rows' names are told apart by; every lane writes there:
  - `near_limit` lists them, sorted, after the run's verdict line, under a line that says what to do: shorten or split each, a test-live shard by moving sections in `SHARDS`. A row whose name doesn't say what it ran carries that too, a typecheck as `db (tsc --noEmit), 545 s`.
  - Main makes the file once its traps are set, so any exit removes it. A lane run by hand writes nothing, and so does one left running after main has gone, but for a row that finds the file an instant before main removes it and so makes it again.
  - `drop_lanes` removes the file at the run's end, by a second name, `NEAR_MADE`, that main does not export (`export -n`, should the caller's shell have exported it). The first draft removed it by `PARITY_NEAR`, and in a real run the database-free lane's `test-parity-lanes.ts`, which inherits it, removed the run's file mid-run through its `stop_lanes` cases, so the run named no row; the suite now passes its cases an environment without either name.
- **Docs.** `ROW_LIMIT`'s comment; the `SHARDS` docblock and [51]'s comment; the workflow's db-live matrix comment; the lanes suite's header; db/README.md's sweep line and the lanes suite's line.

**Why.**
- **Sweep** set every run's length: 506–529 s in three runs on a quiet Mac (loads 3–6), 557 s at a load of 34, with [38p] alone 349 s of its ~517 s on CI. Its time is mostly real clocks, so it barely grows under load, and it left under 100 s to the limit even quiet (SMD-4882).
- **The rest** grew most under load: 429–490 s quiet, 588 s at a load of 34, against ~427 s of sections on CI. It runs 66 sections and over 1,300 assertions on the CPU (SMD-4788).
- **The first move alone** ([38s], [38t] and [29]) brought sweep to 380–401 s, but left the rest at about the same CI time (~432 s) and so the most load-sensitive: 539 s in a run that started at a load of 18 and stayed there, while the others ended in 453–464 s. The four short sections took ~25 s of the rest's CPU to sweep, which had the most room.

**Held.**
- **The moves.** Seven full ci-parity runs on the Mac: six on this branch, each moved section passing in its new shard every time ([38s], [38t] and [29] in all six, the four short sections in the last four), and one control on main's shards:
  - **The first move alone** ([38s], [38t], [29]): at a load of 18 that stayed high, sweep 401 s and the rest 539 s, the others 453–464 s; at a load of 15 that fell, sweep 380 s and the rest 462 s, the run 471 s.
  - **With the four short sections too**, at a load of 4–5: every shard in 405–434 s and the run 439 s; then twice more with a 470 s limit (below), every shard in 402–439 s.
  - **Under load made by eight CPU-busy loops** (8.6 at the start, 15.4 at the end): the rest 456 s, sweep 415 s, the others 435–446 s, the run 472 s. The sleep shard failed SMD-4509's lint-sweep row, a known flake in a shard this change leaves as main has it; the sighting is on that ticket.
  - **The control, main's shards** under the same loops (11.4 at the start, 13.8 at the end): sweep 518 s, the rest 460 s, the run 523 s.

  So sweep, which set the run's length, ended about 100 s sooner, and the run under the same load about 50 s sooner, in one pair of runs. The rest ends about where main's does under the same load, inside the 500 s SMD-4788 asks for at a load of 15. The rest's 587–600 s in that ticket came with other sessions' runs beside it, which SMD-4712's lock has stopped since.
- **The near-limit line:** `db/test-parity-lanes.ts` [14]: rows that passed in 540 s or more of a 600 s limit are listed, a typecheck's among them, each with its seconds; a 539 s row, a failed one and one with no seconds are not; with no file, or main's removed, the row prints and nothing is written or made; `drop_lanes` leaves a file it only inherited and removes the one its run made. A real run with a 470 s limit (`OB1_PARITY_ROW_LIMIT=470`, nine tenths 423 s) listed sleep (430 s) and claims (439 s), no other shard, and left no file behind. The same run on the first draft listed none.
- **Mutants.** Eleven of the near-limit line, each against the suite. Ten are killed:
  - the threshold strict, the whole limit, or a fixed 60 s margin (review pass 2);
  - failed rows listed, or rows with no seconds;
  - the file made again once removed;
  - `near_limit` silent, or printing its heading over an empty file (review pass 2);
  - `drop_lanes` removing the file by its exported name (the first draft), or leaving it.

  One survives, the export dropped: the suite runs `row` and `near_limit`, not `main()`. The real runs above hold it. Nor does the suite run `main()` to see `NEAR_MADE` exported, which would let a suite a row runs remove the file again; since review pass 1 the suite passes its cases neither name, so it cannot be the one that does.
- **Held by no case.** That the near-limit list is sorted (the tidy reader's mutant reading it unsorted passed, [14]'s rows being in order already), and a SvelteKit typecheck's `bun run check` beside its directory, which no case lists. Found by the tidy read, and left.
- **Repo checks.** The checker, `changes.sh --self-check`, db's typecheck and `test-parity-lanes.ts` (49 of 49) pass; shellcheck finds in `ci-parity.sh` only what it finds on main.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | `row`'s comment said a lane left running after a hangup writes nothing and leaves nothing, but a row ending between main's removal and its own check makes the file again | cold-read | the comment says so |
| 1 | The suite dropped `PARITY_NEAR` from its cases' environment but not `NEAR_MADE`, so an export of it in `main()`, which no case sees, would let the suite's `stop_lanes` cases remove the run's file again | cold-read | the suite drops both |
| 1 | The record said all seven runs moved every section; the control moved none, and the four short sections moved in four | cold-read | it says which runs moved what |
| 1 | [51]'s comment said [29] leaves the enhanced-thoughts column in the rest, and called [51] its shard's last section; [19b] leaves it, and [52] follows [51] | cold-read | reworded |
| 1 | What the moved sections checked by their place ([48] after [16]'s migration restore; [33] and [35] after [8]'s and [29]'s writes) went unsaid | cold-read | "What moved with them" says it |
| 2 | [14] held neither the threshold's proportion (a fixed 60 s margin agrees with a tenth at 600 s alone) nor that an empty file prints no heading | cold-read | [14] tests a 470 s limit (422 s not listed, 423 s listed) and an empty file |
| 2 | Pass 1's comment put the race the wrong way round: the row that makes the file again found it just before main removed it; and the record said such a lane writes nothing, with no caveat | cold-read | both say it the right way round |
| 2 | `NEAR_MADE` stayed exported when the caller's shell had exported it, so "does not export" held only usually | cold-read | `export -n NEAR_MADE` |
| 2 | The SHARDS docblock still said [38t] "is the rest's", and `ROW_LIMIT`'s comment that the longest shard "is near the limit" | cold-read | "went to the rest"; "was near the limit, until SMD-4882 …" |
| 2 | "Every run" ends ~50 s sooner rested on one pair of runs | cold-read | "the run under the same load, in one pair of runs" |
| 3 | The near-limit heading had no subject or verb and said "cut or move" of rows a typecheck could be; a typecheck's line was its directory alone; the list came in the order rows ended | cold-read | the heading says what to do, a row carries what it ran where its name doesn't, the list is sorted |
| 3 | Main made the near-limit file before its EXIT trap was set, so a signal in between left it in PARITY_TMP | cold-read | made after the traps, `NEAR_MADE` cleared at main's start |
| 3 | `ROW_LIMIT`'s comment had a 96-column line; the SHARDS docblock said "with nothing else running" where the record says loads 3–6, and its rule for a new section left out that an unlisted one runs in the rest; the workflow's matrix comment didn't say [38s] went back; the README's sweep line didn't name [50]-[52] | cold-read | rewrapped, reworded, said |
| tidy | Pass 1's row and [51]'s comment named [19b] for the enhanced-thoughts columns a full run leaves; [19b] adds its column in a database of its own and drops it, and it is [18], which cannot drop the columns it adds to `thoughts` | cold-read | [18], in the comment and "What moved with them" |
| tidy | Nothing holds that the near-limit list is sorted, or a SvelteKit typecheck's `bun run check` beside its directory | cold-read | named under "Held by no case", and left |
| tidy | The record's "Docs" bullet left out the `SHARDS` docblock, [51]'s comment, the workflow's comment and the suite's header; `NEAR_MADE=''` at main's start had no word on why | cold-read | both said |

**Tidied while the files were open.** Comments and wording only:
- in `ci-parity.sh`, six comments: a sentence with no subject, an "it" with none, a heading's old word, a 103-column line, and two that left out a name;
- a dangling clause in the workflow's matrix comment, and the README's sweep line;
- two lines of the `SHARDS` docblock and the lanes suite's header for [14];
- the record's longest bullet as sub-bullets, and its "some" given its noun, as the docblock's.

No code changed: the scripts' and the workflow's lines that are no comment, and both suites as Bun transpiles them, are the same.

**Not taken.**
- **A seventh shard.** It would add a CI job, and on the Mac a lane and a Postgres more, which loads every other lane; six shards fit inside ~425 s of sections each.
- **Shortening [38p]'s waits.** It is sweep's floor at 349 s, most of it the outage back-offs it exists to wait out. Cutting them changes what it holds; moving short sections around it is enough for now.
- **Splitting the rest's [16]** (207 s): one section, and the rest has room without it.
