# What n8n keeps of a run, where its timeouts bite, what a failed run answers and what the round trip costs (2026-12-18 UTC, SMD-5496)

The coordinator's decision record, [`brain-coordinator.md`](brain-coordinator.md), rests its run path on this measurement. It was part of that record's "Measured" section until 2026-12-21, when it moved here (SMD-5535) so the record reads as decisions; the record keeps its conclusions. On this page, "this record" means the coordinator's record, as do a row, a rule, a step, or a section such as "An interactive tool call", "Identity", "Order" or "Open questions, answered". By "the change record" it means `changes/smd-5496.md`. Making it re-runnable on demand, behind an opt-in flag, is SMD-5633. (Since 2026-12-21 this page also holds a second measurement, the round trip's runs on GitHub-hosted runners (SMD-5545), under its own heading at the end. There "the change record" is that of SMD-5545's second pull request.)

**In short**, on n8n 2.40.6 as the `orchestration` profile ships it, on one Mac, with most scenes run once:
- n8n wrote the whole request its Webhook trigger received, body and headers, to its database as each run started, with saving off as with saving on. So row 14 did not hold as the run path was then drawn, and the trigger's key was in every stored row in the clear.
- With the trigger sent an id alone and a node fetching the content, JSON that nodes carried was not found in n8n's store. It was there with progress saving on, and an `application/octet-stream` response was written to disk when the node was not told how to read it.
- n8n's execution timeout answered the caller and did not end a request in flight. The node's own timeout did.
- n8n's answer for a failed run named no node and carried no code of the brain's.
- A one-step workflow was under the 100 ms bar at p95 in most timings and over it in some. Nothing was measured on a CI runner. (Measured on runners on 2026-12-21: "The round trip on GitHub-hosted runners", below.)
- The maintainer decided on 2026-12-18 that a run's input goes by reference, and made the choices that come with it on 2026-12-21. The run path in this record is drawn to both (row 15, SMD-5535).

Measured before any of step 2 is built, on a scratch stack of its own compose project, on the same Mac as the 2026-10-28 measurement.
- **The stack:** `deploy/compose.yaml` from a checkout at main `0c8bbb2cf`, with the `orchestration` profile's n8n as it ships (2.40.6 by digest, SQLite, the profile's own settings), the real REST core and Postgres with fifty seeded thoughts, and a stub model provider. Host podman 6.2.0, the podman machine's 6.0.2, Compose 5.8.1.
- **The workflows:** hand-made, loaded through `deploy/orchestration/provision.ts` as a plugin's would be. Each is a Webhook trigger with header auth that answers with its last node, then HTTP Request nodes (version 4.2; one timing shape answers from a Set node). All four of a workflow's saving settings are off unless a table's row says otherwise: `saveDataSuccessExecution` and `saveDataErrorExecution` set to `none`, which are the two that row 14 names, and `saveManualExecutions` and `saveExecutionProgress` false. The execution's timeout is the workflow's `executionTimeout`, a node's own is its `options.timeout`, and how a node reads its response is its `options.response.response.responseFormat`.
- **The helper:** a Bun container on the stack's `egress` network. It stands in for the coordinator's dispatch hop: it POSTs to the trigger with the trigger key and hands back what n8n answers. It also serves an endpoint that answers after a given time and logs when its caller hangs up, and the content for the by-reference scenes. Every call was made from inside that network.
- **Most scenes were run once.** The change record has which were run again, the calls that have no log, and the two faults of the search's first form, both mended before any figure here.
- **The scripts, logs and timing files are kept outside the repository**; the change record says where.

## Row 14: what is in n8n's store after a run

**The search.** n8n's store here means its data directory: its SQLite database with the write-ahead log, its event logs, and a `storage/` directory. A marker string went into a run's input, once as a field and inside eight more strings. Afterwards every regular file under the n8n container's home (but its installed node modules), `/tmp`, `/var`, `/run` and `/root` (and `/dev/shm` in the later scenes) was read as bytes by the image's own Node, and a copy of the data directory was read the same way on the host. The container had changed nothing outside those directories but `/etc`. A control with every run saved, the marker in the trigger's request, was run before the first scene: the marker was found 18 times. A control for the by-reference shape was run later, after the first three by-reference scenes: the fetched marker was found 9 times. So the search finds what is there, in both shapes.

The store was read about five seconds after the run ended; in the kill and stop scenes, after n8n's next start.

n8n wrote a row for every run. With saving off the row read `running` and was marked deleted when the run ended. The row of a run cut off by a kill, or by a stop that ran out of time, read `crashed`, was rewritten by n8n's recovery at its next start, and was marked deleted.

With the input in the trigger's request:

| Scene | In n8n's store after the run |
| --- | --- |
| The run succeeds | The marker, 9 times, in the write-ahead log |
| The REST core refuses the brain call | The marker, 9 times |
| n8n sent SIGTERM while the run is in flight and killed 10 s later | The marker, 18 times |
| n8n killed (SIGKILL) while the run is in flight | The marker, 18 times |

By reference: the trigger's request carried an id alone. A node fetched the content from the helper (not from the REST core, which has no such call yet): a plain GET with the id in its address, answered with 348 bytes of JSON unless the row says otherwise. The next node sent the marker to the REST core, or in the scenes that hold a request open, the whole content to the helper; in the scenes with a larger response or an `application/octet-stream` one, it sent nothing of it.

| Scene | In n8n's store after the run |
| --- | --- |
| The run succeeds | The id, once. Nothing of the content |
| The REST core refuses the brain call | The id, once. Nothing of the content |
| The refused node set to pass its error on | The id, once. Nothing of the content |
| The execution's timeout (3 s) passes while the second node holds the content in a request | The id, once. Nothing of the content |
| n8n sent SIGTERM with 90 s to finish while the second node holds the content | The id, once. Nothing of the content. n8n waited, the run finished and n8n exited 0 |
| n8n killed while the second node holds the content | The id, twice. Nothing of the content |
| The store read while the second node holds the content, and after | The id, once, both times. Nothing of the content |
| Only the two settings row 14 names set off (progress saving is then off by n8n's default) | The id, once. Nothing of the content |
| The content 243 KB of JSON | The id, once. Nothing of the content |
| **Progress saving on**, the other three off | **The marker, 9 times while the second node held it, and 18 times after**; the id, 3 and 4 times. n8n's row for the run held the content, during the run and after |
| **The response sent as `application/octet-stream`**, 300 KB (the content 860 times over) | **The whole response, in the clear, in a file under `storage/`**, and the id |
| A response of that type, 348 bytes (the content once) | The whole response, in a file under `storage/`, and the id |
| The 300 KB response of that type, the node told to read it as text | The id, once. Nothing of the content |
| The 348-byte response of that type, the node told to read it as JSON | The id, once. Nothing of the content |

What it says:
- **n8n wrote the trigger's whole request to its database when a run started, with saving on and with saving off.** Those are the per-workflow settings that were run. The row's data held the request's body and its headers. With saving off, n8n marked the row deleted when the run ended, with a deletion time an hour in the past, and left its data in place.
- **The trigger key was in every row, in the clear**, as a header of the stored request: in all 3,169 rows of a copy taken before the first hard-delete pass, and in every row of each other copy. The brain key was in no row, and nowhere in the store's files in the clear: the workflow's nodes send it as a credential, and it never passes through the trigger. n8n keeps a credential encrypted in the same database, and `deploy/compose.yaml` notes that n8n writes its encryption key into the same directory.
- **An id sent to the trigger was stored** in each by-reference scene that searched for it: once, or more where n8n wrote the row again.
- **The row goes at a hard-delete pass, and the bytes outlive it.** The first pass after a start of n8n came about 15 minutes after it, both times it was seen. n8n's row for the first run was still in the database 17 minutes after the run, since three restarts of n8n in between had each started the wait again. Once that pass had ended, none of the 2,539 marked-deleted rows was left. Under a minute later, three of the four markers from the removed rows were still in the database file, nine times each. SQLite then counted 2,771 of the file's 4,223 pages free; which pages held the bytes was not read. The three were still there 15 minutes later, after two kills and two starts of n8n, and gone two hours and about 13,000 runs after that. No bound on their stay was seen.
- **JSON that a node fetched or sent was not found in the store**, after the run in nine scenes and during it in one: with all four saving settings off, or the two that row 14 names; HTTP Request nodes; bodies of 348 bytes and of 243 KB.
- **With progress saving on, it was there**: the fetched content was in n8n's row for the run while the run was in flight, and after it.
- **A response sent as `application/octet-stream` was written to disk, with saving off, at 348 bytes and at 300 KB.** n8n put each in a file of its own in the clear. The fetching node was set as in the JSON scenes, and the response's content type differed. With the node told to read the response as JSON (the 348 bytes), nothing was written. Told to read it as text (the 300 KB), nothing was found written at the one read after the run. No other content type was run.
- **Such a file was gone within about 15 minutes of its run.** Two were seen gone together with n8n's row for their run, one of them after it had outlasted the run's end and a clean stop and start of n8n. Three more were timed by the count of files alone. After that no file held the content; what the disk beneath keeps of a removed file was not read.
- **What spaces hard-delete passes after the first was not established.** A script watching the count of stored files saw one removal between 30 minutes 40 seconds and 30 minutes 55 seconds after a pass, the next 15 minutes after that, and a third 12 seconds after its file was made; it was stopped in its third round. A fourth removal, 122 minutes after another start, fell in a minute that also held a stop of n8n with a run in flight. `deploy/compose.yaml`'s note on n8n's pruning has a 15-minute sweep and an hour's buffer, which fits the deletion time an hour in the past.

So **row 14 did not hold as the run path was then drawn.** "An interactive tool call" had the coordinator POST the run id and the input to the trigger (step 4), and that request is what n8n wrote down. "Identity" said the run id is never saved in n8n; sent to the trigger, it was. With the trigger sent an id alone, row 14 held in these scenes for JSON that nodes carried with progress saving off, and did not hold for an `application/octet-stream` response left to the node, nor with progress saving on.

**Decided by the maintainer on 2026-12-18: a run's input goes by reference.** Three options were put: that the input go by reference; that row 14 be amended to allow content in n8n's store until its hard-delete pass and in its file afterwards; and that a way be looked for to keep n8n's store off disk or to stop the write, of which nothing was measured. The author recommended the first, and the maintainer chose it. It read: "the trigger gets only a handle and the workflow's first node fetches its input from the REST core. This is the shape that measured clean. It costs one more brain call per run, and the handle itself still sits in n8n's store for a while." When it was chosen, that shape had been run in three scenes (a success, a refusal and a kill, each with 348 bytes of JSON) and had no control. The control, eleven further by-reference scenes, the two findings against the shape (progress saving, and an `application/octet-stream` response), and the timings with two brain calls all came after the answer. They were put to the maintainer, who made the choices they bear on on 2026-12-21 ("Open questions, answered", 9).

**The run path in the record is drawn to the decision** (SMD-5535, 2026-12-21): row 15, "An interactive tool call", the webhook's, the task's and the chained run's input, "Credentials", "Identity", "Data", the lint's rules and "Order" step 2.

Not measured, and the first four the look SMD-5609 holds: n8n's global `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none` (the 2026-10-28 run's setting) in place of the per-workflow ones; n8n on Postgres; a version after 2.40.6; whether any n8n setting stops the row being written at the start, or keeps a file in memory; a node of another type than HTTP Request; the node told to read a response as a file; a response of another type than JSON and `application/octet-stream`; the store read at more than one moment of a run; whether a stop of n8n with a run in flight removes marked-deleted rows; what is left of a stored file's bytes once n8n removes it; n8n while it starts up; swap or a memory dump; Docker's own engine.

Inferred and not run: `import-on-demand.per-pipeline.json`, the shipped template with a Webhook trigger, has header auth and all four saving settings off, so its key (`N8N_WEBHOOK_KEY`) would be in n8n's rows the same way. And `orchestration-tool.md` says a run's data is deleted up to about 2¼ hours after it leaves the profile's window: that speaks of rows, and here bytes stayed in the file after their rows had gone.

## Timeouts

A workflow called an endpoint that answers after a set time, and a second node after it called a witness endpoint, so a hit there says the workflow went on. One run of each row.

| The workflow | The endpoint answers after | What the trigger's caller got | The request in flight | The next node |
| --- | --- | --- | --- | --- |
| Execution timeout 3 s, the node's own 120 s | 1 s | 200 after 2.1 s | Answered | Ran |
| Execution timeout 3 s, the node's own 120 s | 20 s | 500 after 3.3 s | **Left open for the whole 20 s** and answered then, n8n still connected to it | Did not run |
| No execution timeout, the node's own 3 s | 20 s | 500 after 3.3 s | Ended by n8n at 3.0 s | Did not run |
| Execution timeout 3 s, the node's own 8 s | 20 s | 500 after 3.1 s | Ended by n8n at 8.0 s, five seconds after it had answered | Did not run |

n8n's execution timeout answered the caller and stopped the workflow before its next node, but it did not end the request already in flight. The node's own timeout did, also after the execution's had fired. The by-reference scene with an execution timeout showed the first of these again (500 after 3.0 s, the request open its whole 20 s). Every request here began as its run began. In the two rows where the node's own timeout was longer than the execution's and the endpoint answered late, the request outlived n8n's answer, by 17 s and by 5 s. So a node's own timeout past the execution timeout does not stop a call outliving n8n's answer, and both can sit within a deadline. The lint's rule then said "each HTTP Request node's own timeout within it", where "it" can be read as the deadline or as the execution timeout; no scene set a node's own timeout within the execution's. (Rule 7 now orders them, a node's within the execution's and that within the deadline, chosen on 2026-12-21; that order itself was not run.)

## What the trigger's caller gets when a run fails

| What happened | HTTP status | Body |
| --- | --- | --- |
| A node failed (the REST core answered it 400, `REFUSED_INPUT`) | 500 | `{"message":"Error in workflow"}` |
| The same, the node set to pass its error on (`onError: continueRegularOutput`) and answering as the last node | 200 | `{"error":{…}}` with `message` (the REST core's own body inside it, its code with it), `name`, `stack`, `code` and `status` |
| The execution's timeout passed | 500 | `{"code":0,"message":"There was a problem executing the workflow"}` |
| The node's own timeout passed | 500 | `{"message":"Error in workflow"}` |
| n8n killed while the run was in flight | none | The connection is reset (4 s and 25 s after the kill was asked for, in two scenes) |
| n8n sent SIGTERM while the run was in flight, with the 10 s it gets today | none | n8n held the run and the connection; the connection was reset 10 to 11 s after the stop was asked for |
| n8n sent SIGTERM with 90 s, the run needing 15 s more | 200 | The run's own answer: n8n finished it, then exited 0 |
| A wrong trigger key, or none | 403 | `Authorization data is wrong!`, with no content type |
| No workflow is published at the path | 404 | JSON with `code` 404 and a hint |
| n8n's container is stopped | none | Its name does not resolve on the network (podman); the call fails in about 0.1 s |

- **n8n's own answer for a failed run named no node and carried no code of the brain's.** A failed node and a node's timeout answered the same bytes. A node set to pass its error on answered 200 with the brain's code inside the error's message, and named no node either; that answer held a stack trace with the image's paths, and no key.
- **A reset connection was the only sign seen of a run lost after the hand-off.** A 403, a 404 or a name that does not resolve each mean that attempt ran nothing.
- **Compose gives n8n no stop grace of its own**, so a stop or restart gives it the default 10 s. In the one scene, n8n held the run for those 10 s and the connection was reset as they ended.
- **After a start n8n was healthy again in about 12 to 44 s** (seven starts, at different loads), and its name did not resolve while its container was stopped. At one read of the helper after each of the three restarts that cut off a run, 28 to 41 s after the start, n8n had not run the cut-off execution again.

Four older statements in this record do not agree with these rows or with the timings below. Each has a note beside it and none is re-decided here: "the failing node's name where n8n's answer gives it" (the run rows, and the sixth answered question); "so nothing runs beside it unseen" (the deadline); "drops the webhook connections in flight at once" (an n8n restart); and the seventh answered question's figures.

Not measured: a trigger call while n8n starts up, or during its stop grace; a fetch of the input that is refused; a trigger set to answer otherwise than with its last node; a node of another type than HTTP Request; when a kill's signal landed; a request that begins late in its run.

## The round trip on the real path

Timed from a container of its own on the stack's `egress` network, through the helper as the hop, so no call crossed from the podman machine to the host: 30 warm-up calls, then 300 one after another, then 300 eight at a time, as on 2026-10-28. The brain call is `list_thoughts` with a limit of one, a read that goes to Postgres. No run is opened, closed or checked by the REST core on these calls: that is not built. Every figure is in milliseconds, p50 / p95.

A script waited 90 minutes for the Mac's one-minute load average to stay under 6, and it did not. So there are six timing runs at the loads that were had, and none was under 6. The loads named are the Mac's, read as each timing run began and ended. The podman machine's own load average, in the reads that were kept (one as each shape began and one as it ended; a shape timed twice keeps only its second pair), was 5 to 12 in run 1, 3 to 6 in runs 2 to 5, and 4 to 9 in run 6. Runs 1 and 6 began 53 and 91 seconds after a start of n8n; the others, more than an hour after one. Runs 5 and 6 timed some shapes twice, and both timings are given.

One at a time:

| Shape | Run 1, load 28 to 46 | Run 2, load 11 to 13 | Run 3, load 11 to 12 | Run 4, load about 7 | Run 5, load about 7 | Run 6, load 8 to 10 |
| --- | --- | --- | --- | --- | --- | --- |
| Caller → REST core | 9.3 / 17.4 | 4.2 / 6.9 | 3.3 / 5.3 | 2.5 / 5.0 | not run | not run |
| Caller → hop → REST core (the floor) | 10.0 / 18.0 | 4.2 / 7.3 | 3.1 / 4.8 | 2.4 / 5.0 | 2.6 / 4.0 | 2.2 / 3.5 |
| Caller → hop → n8n: trigger → answer | 113.3 / 170.7 | 58.5 / 89.5 | 55.7 / 76.5 | 45.7 / 64.8 | not run | not run |
| Caller → hop → n8n: trigger → one brain call → answer | 140.3 / 317.8 | 63.2 / 95.6 | 55.5 / 78.8 | 47.5 / 66.4 | 42.1 / 54.5, and 44.0 / 63.3 | 73.6 / 106.2, and 50.6 / 70.3 |
| The same, two brain calls | not run | not run | not run | 65.9 / 89.0 | 49.1 / 74.6, and 49.1 / 68.5 | 71.6 / 98.3, and 71.6 / 102.4 |
| The same, three brain calls | 194.3 / 331.7 | 80.9 / 112.3 | 70.3 / 102.7 | 57.8 / 82.0 | 59.2 / 86.2 | 80.1 / 108.5 |
| One brain call, every run saved (n8n's default) | 129.5 / 216.3 | 65.0 / 95.2 | 53.7 / 75.7 | 45.9 / 60.8 | not run | not run |
| One brain call, the caller straight to n8n (no hop) | 177.5 / 277.1 | 54.2 / 78.2 | 55.7 / 79.7 | 40.6 / 54.3 | not run | 61.7 / 85.5, and 45.5 / 60.2 |

Eight at a time:

| Shape | Run 1 | Run 2 | Run 3 | Run 4 | Run 5 | Run 6 |
| --- | --- | --- | --- | --- | --- | --- |
| Caller → REST core | 25.7 / 51.6 | 8.9 / 25.6 | 8.6 / 13.6 | 6.3 / 14.7 | not run | not run |
| The floor | 30.2 / 55.1 | 9.9 / 15.6 | 6.9 / 14.0 | 5.4 / 11.5 | 4.8 / 9.7 | 5.9 / 10.0 |
| Trigger → answer | 626 / 3,436 | 258 / 379 | 198 / 313 | 159 / 201 | not run | not run |
| One brain call | 568 / 880 | 277 / 397 | 229 / 333 | 198 / 269 | 165 / 211, and 197 / 262 | 248 / 365, and 220 / 331 |
| Two brain calls | not run | not run | not run | 237 / 334 | 199 / 277, and 217 / 296 | 284 / 429, and 214 / 286 |
| Three brain calls | 689 / 1,063 | 352 / 511 | 292 / 425 | 250 / 340 | 244 / 305 | 309 / 415 |
| One brain call, every run saved | 973 / 1,841 | 272 / 385 | 253 / 368 | 171 / 226 | not run | not run |
| One brain call, no hop | 817 / 1,075 | 225 / 297 | 226 / 307 | 160 / 200 | not run | 302 / 452, and 187 / 241 |

What it says:
- **A workflow with one brain call was under 100 ms at p95 in six of its eight timings**: 55 to 66 ms at a load of about 7, 79 and 96 ms at 11 to 13, 70 ms at 8 to 10. It was over twice: 106 ms in run 6, in the same run that later gave 70, and 318 ms at a load of 28 to 46.
- **With two brain calls it took 69 to 89 ms at p95 in runs 4 and 5, and 98 and 102 ms in run 6**, the run begun 91 seconds after a start of n8n. It was not run at the higher loads. That is the shape of a one-step workflow once a run fetches its own input (the decision of 2026-12-18). Beside one brain call in the same run, the second call cost from 8 ms less to 32 ms more at p95.
- **The figure moves between runs and within one, and the Mac's load does not order it.** Most of the call is n8n's own (40 to 70 ms at p50 over a floor of 2 to 4, in runs 2 to 6). Run 6, at a Mac load of 8 to 10, was slower in its first timings than run 3 at 11 to 12 on the three shapes both timed, and faster in its repeats: one brain call gave 106 and then 70 ms at p95, minutes apart. It began 91 seconds after a start of n8n, as the slowest run began 53 seconds after one. The podman machine's load is known beside four of run 6's seven timings through n8n, and was 8.5 to 9.1 beside a slow three-call and a slow two-call timing and 9.1 falling to 5.9 beside the two fast repeats; the three reads beside its first timings were lost. So neither load explains the spread within run 6. A recent start of n8n may, and it was not separated.
- **A further brain call cost 7 to 9 ms at p50** in runs 2, 3 and 5, and 27 ms in the loaded run 1. The order of the shapes was not kept in runs 4 and 6: in run 4 two calls came out slower than three, and in run 6 the first timing of one call came out slower than both timings of two.
- **At the lowest load one brain call was above the 2026-10-28 figure** (36 ms at p50 and 46 at p95, against a stub, with saving off globally) by 6 to 11 ms at p50 and 8 to 20 at p95: 42 to 48 and 55 to 66 here, on the real REST core.
- **One at a time, saving off in the workflow's settings cost the same as saving every run** in the three runs after the loaded one that timed both (63 / 96 against 65 / 95, 56 / 79 against 54 / 76, 48 / 66 against 46 / 61), which fits the store's finding: n8n wrote a row either way. Eight at a time the two were mixed, and in the loaded run saving every run was the slower (973 / 1,841 against 568 / 880).
- **The hop's own cost does not show.** The caller straight to the REST core and through the hop differed by less than a millisecond at p50 in each of the four runs that timed both. Straight to n8n and through the hop is the poorer test: the no-hop shape was timed last in four runs, and in run 6, timed first and next to last, it differed from itself (86 and 60 ms at p95) by more than it differed from the shape with the hop.
- **Eight at a time, n8n served 13 to 48 executions of the one-brain-call shape a second** through the hop, the most at the lowest load, with p50 at 165 to 568 ms. Calls queue inside its one process, as on 2026-10-28.
- **None of the 25,800 timed calls failed**, 19,800 of them through n8n. The longest took 7.9 s, in the loaded run; in the other five, 0.65 s. Warm-up calls were not timed.
- **Memory:** n8n held 408 MB at a quiet read and 473 MB after run 6.

So **the 100 ms bar is not shown to hold.** One brain call met it on this Mac except under heavy load and once at a middling one. Two brain calls, the one-step workflow under the decision of 2026-12-18, met it in runs 4 and 5 and were at 98 and 102 ms in run 6: once under, once over. Nothing was measured on the CI runner the bar is set for. The bar is the maintainer's decision of 2026-10-28 and stands as decided; whether it moves for a one-step workflow that is now two brain calls is not decided. (2026-12-21, SMD-5545: a stand-in for this path was timed on GitHub-hosted runners, in the entry below. It was at or under the bar on some runners and over it on others, so "not shown to hold" stands. Later that day the maintainer decided the form of the bar for CI's step: this record's eleventh answered question.)

(Measured on 2026-12-21, in the entry below: GitHub-hosted runners, with a load under 1 as each timing began.) Not measured: a machine with its load under 6; a GitHub-hosted runner; the coordinator's real dispatch, which is not built (the helper forwards one request and holds no caps); the REST core's own work for a run (opening it, resolving it on each call, closing it), which is not built; the fetch of a run's input as the REST core will serve it (the two-call shape stands in for it with a second `list_thoughts`); the MCP server's hop.

## The round trip on GitHub-hosted runners (2026-12-21 UTC, SMD-5545)

**In short**, five runs of `.github/workflows/n8n-round-trip.yml` on main, each started by hand and each on a runner of its own; four at the kit's defaults and one with 1800 s from n8n healthy to the timing:

- No call failed: 24,000 timed and 1,200 warming, 12,000 of the timed through n8n. No stall: the longest timed call through n8n took 1,124 ms, with eight in flight.
- **One at a time, a workflow with one brain call was at or under 100 ms at p95 in three runs of five. With two brain calls, the one-step workflow under the decision of 2026-12-18, it was in four of five.** A shape is counted in a run only when each of its two turns is at or under the bar.
- **The result went with the runner's processor.** On an AMD EPYC 9V74 (runs 1 and 2) one brain call was over the bar in both runs and two brain calls in one. On the three other processors, in these five runs, both shapes were at or under it. The turns' medians were close, 57 to 81 ms; the difference was the slow tail. A diagnostic the same day found the tail on an AMD EPYC 9V74 runner to be the disk under n8n's data ("Why the tail", below), and a second put it in n8n's database commits ("What n8n's own logs say of the tail", below). In the diagnostics the two AMD EPYC 7763 runners, with no such tail, were over the bar with two brain calls in three of their four timings with n8n's data on disk. A job does not choose its runner.
- With eight in flight the same turns were 375 to 837 ms at p95.
- **What was timed stands in for part of the run path**: no run is opened or closed and nothing is admitted, since that is not built. So these figures do not show the built path under the bar, and "not shown to hold" above stands. On these figures a step that fails above 100 ms at p95 would pass or fail by the runner it drew.

**The runs.** The kit is `evals/n8n-round-trip.ts` and the script `.github/ci/n8n-round-trip.sh`, as SMD-5545's first pull request merged them; `evals/README.md` ("The n8n round trip, timed where CI runs") says what is timed and how a figure is read. Each turn is 30 warming calls, 300 timed one at a time and 300 timed with eight in flight, and each shape has a turn in each of two rounds, the second round in the reverse order. Beside the 2026-12-18 table this differs in more than the machine: four of that table's eight shapes; a new n8n every run, started about two minutes before the timing (half an hour in run 5); and the load is the runner's own. Every figure is in milliseconds. The samples are kept outside the repository; the change record of SMD-5545's second pull request says where.

| | Run 1 | Run 2 | Run 3 | Run 4 | Run 5 |
| --- | --- | --- | --- | --- | --- |
| Run | 50835011676 | 50839112176 | 50847040576 | 50848196982 | 50849739857 |
| Started | by hand, on main | by hand, on main | by hand, on main | by hand, on main | by hand, on main |
| Main's commit | `0628f4e35` | `dd4f77436` | `dd4f77436` | `dd4f77436` | `dd4f77436` |
| Timed at (UTC) | 15:35 | 15:56 | 16:35 | 16:41 | 17:17 |
| Processor | AMD EPYC 9V74 | AMD EPYC 9V74 | Intel Xeon 6973P-C | AMD EPYC 7763 | Intel Xeon Platinum 8573C |
| CPUs, memory | 4, 15.6 GiB | 4, 15.6 GiB | 4, 15.6 GiB | 4, 15.6 GiB | 4, 15.6 GiB |
| Load as the timing began, and ended | 0.84, 4.23 | 0.40, 3.88 | 0.53, 3.90 | 0.55, 3.36 | 0.44, 3.14 |
| n8n's image pulled in | 39 s | 47 s | 35 s | 43 s | 39 s |
| n8n healthy from its start in | 10 s | 10 s | 8 s | 11 s | 10 s |
| Wait asked for | 120 s | 120 s | 120 s | 120 s | 1800 s |
| Timing began after n8n's start, healthy | 130 s, 121 s | 131 s, 121 s | 127 s, 120 s | 132 s, 121 s | 1810 s, 1801 s |
| Failed calls, warming ones too | 0 | 0 | 0 | 0 | 0 |

One at a time, p50 / p95, with the p95's interval for the two n8n shapes (the 277th to the 293rd of a turn's 300 sorted calls, which allows only for which calls were drawn). `one` and `two` are a workflow with one and with two brain calls, `core` is the caller straight to the REST core, and `hop-core` the same through the hop:

| Shape | Run 1, round 1 | Run 1, round 2 | Run 2, round 1 | Run 2, round 2 | Run 3, round 1 | Run 3, round 2 | Run 4, round 1 | Run 4, round 2 | Run 5, round 1 | Run 5, round 2 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `one` | 61.2 / 148.6 (111.1 to 210.2) | 57.4 / 109.7 (85.9 to 141.6) | 64.2 / 132.6 (113.2 to 153.3) | 62.9 / 175.6 (151.4 to 236.0) | 58.9 / 70.4 (68.3 to 72.5) | 57.9 / 70.7 (68.6 to 75.4) | 75.2 / 94.3 (90.1 to 102.9) | 71.0 / 87.9 (85.3 to 91.4) | 73.5 / 89.5 (86.9 to 98.6) | 69.6 / 85.0 (84.0 to 87.2) |
| `two` | 63.5 / 89.4 (81.8 to 106.8) | 62.8 / 85.6 (79.0 to 101.2) | 69.1 / 119.3 (89.2 to 163.8) | 71.0 / 190.8 (172.4 to 224.6) | 62.6 / 74.4 (72.0 to 78.0) | 58.3 / 71.4 (68.6 to 74.4) | 80.0 / 95.5 (93.2 to 101.4) | 78.1 / 96.0 (91.4 to 105.0) | 81.3 / 96.1 (93.8 to 100.9) | 76.4 / 94.3 (89.0 to 97.5) |
| `core` | 1.6 / 1.9 | 1.6 / 1.9 | 1.7 / 2.2 | 1.7 / 2.3 | 1.8 / 2.4 | 1.7 / 1.9 | 2.2 / 3.3 | 2.1 / 2.6 | 2.1 / 2.5 | 2.0 / 2.4 |
| `hop-core` | 1.7 / 2.2 | 1.7 / 2.1 | 1.9 / 2.7 | 1.9 / 3.5 | 1.8 / 2.4 | 1.7 / 2.2 | 2.3 / 3.6 | 2.2 / 2.8 | 2.2 / 2.8 | 2.2 / 2.8 |

With eight in flight, p50 / p95:

| Shape | Run 1, round 1 | Run 1, round 2 | Run 2, round 1 | Run 2, round 2 | Run 3, round 1 | Run 3, round 2 | Run 4, round 1 | Run 4, round 2 | Run 5, round 1 | Run 5, round 2 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `one` | 344.7 / 617.6 | 330.8 / 480.0 | 425.9 / 836.8 | 361.7 / 713.3 | 293.4 / 375.5 | 304.0 / 375.2 | 442.0 / 550.0 | 413.5 / 538.1 | 400.9 / 514.9 | 389.6 / 482.7 |
| `two` | 355.4 / 488.1 | 356.6 / 545.1 | 472.2 / 794.3 | 398.3 / 754.6 | 313.9 / 396.3 | 306.2 / 376.2 | 456.7 / 573.5 | 453.4 / 567.9 | 418.7 / 513.6 | 411.1 / 525.1 |
| `core` | 7.7 / 11.9 | 7.5 / 11.7 | 7.9 / 13.4 | 8.0 / 12.4 | 7.2 / 12.8 | 7.7 / 12.7 | 10.3 / 17.0 | 10.0 / 14.4 | 8.7 / 13.8 | 9.2 / 15.4 |
| `hop-core` | 7.4 / 11.0 | 8.6 / 14.3 | 8.1 / 11.5 | 8.6 / 12.9 | 7.2 / 10.5 | 7.7 / 13.5 | 10.6 / 15.2 | 12.0 / 19.8 | 9.9 / 16.3 | 10.1 / 14.8 |

What it says:

- **The bar is read against the one-at-a-time p95.** The maintainer agreed that on 2026-12-21. The author's reasons in proposing it: the ceiling of 2026-10-28 rests on one-at-a-time figures, and the workflows timed that day were 199 to 434 ms at p95 eight at a time.
- **The tail, not the median, decided each run.** Calls over 100 ms, of a turn's 300 one at a time: 8 to 29 in run 1 and 19 to 69 in run 2, the two on an AMD EPYC 9V74; 0 or 1 in run 3; 0 to 12 in run 4; 1 to 9 in run 5. In run 2 each shape's second turn had the higher p95 and more calls over 100 ms than its first, so the tail did not ease as n8n ran on.
- **By each p95's interval the counts are thinner.** Both of a shape's turns had the interval wholly at or under the bar in two runs of five with one brain call (runs 3 and 5) and in one with two (run 3). In the other runs counted at or under, an interval reached across the bar.
- **The slow calls were scattered.** A call's time went with the one before it by a correlation of 0.03 to 0.29 over the twenty n8n turns, where 300 independent calls would give within about 0.11 of none; 13 of the 20 were beyond that, weakly.
- **The control did not move with it.** The caller straight to the REST core was 1.6 to 2.2 ms at p50 in every run, so neither the REST core nor a slow machine, as that row sees one, accounts for the tail.
- **The long wait.** Run 5 timed an n8n started half an hour before, and was at or under the bar in every turn (85.0 to 96.1 ms at p95). It was slower than run 3, timed two minutes after a start (70.4 to 74.4). It drew a processor no other run had, so the wait is not told from the runner.
- **One run was made before the workflow was on main**, on 2026-12-20, from a branch whose push started it: on an Intel Xeon 6975P-C, one brain call was 60.0 and 57.2 ms at p95 and two were 62.8 and 62.2. It is not one of the five; `evals/README.md` has it.
- **n8n's image** took 35 to 47 s to pull on a runner, and n8n was healthy 8 to 11 s from its start.
- **Why the tail: the disk under n8n's data, on the runner that showed it.** A diagnostic on a branch, not one of the five runs, timed the round trip three times in one job on one runner, each timing called an arm here: n8n's data on disk, then in memory (a tmpfs), then on disk again, each on an n8n made from nothing, with the host's CPU counters and the kernel's pressure figures read every second. Three such runs were started together and drew an AMD EPYC 9V74, an AMD EPYC 7763 and an Intel Xeon 6975P-C. No call of 43,200 timed failed.
  - **On the AMD EPYC 9V74** the tail was there on disk, gone in memory and back on disk. On disk the n8n turns were 95.4 to 188.7 ms at p95, with 132 and then 151 calls of 1,200 over 100 ms; in memory they were 72.9 to 77.3 ms, with 4 of 1,200. On disk the kernel counted tasks wholly stalled on I/O for 1.5 to 4.0 s of each n8n turn of about 40 s, and the CPUs waiting on I/O 3.2 to 7.0% of the time; in memory, under 0.1 s and under 0.3%.
  - **Steal's figure shows nothing where it matters.** Steal, the CPU time a host gives to another guest, read 0.0% in every turn of all three runs. On the two runners with the Azure kernel, the AMD EPYC 9V74 among them, its counter stood at 0 from boot, so it is not known to count there; on the one with the AWS kernel it counted. What tells against a neighbour taking CPU is the tail going with the data in memory and coming back, and the kernel's CPU pressure being no higher in the disk arms: on the AMD EPYC 9V74 runner about 12 to 16% of a turn on disk, 18 to 19% in memory.
  - **On the Intel Xeon 6975P-C** there was no tail on disk or in memory (1 call of 1,200 over 100 ms in each arm), and tasks were stalled on I/O for 22 to 30 ms a turn on disk.
  - **On the AMD EPYC 7763** the disk added little (p95 90.2 to 109.8 ms on disk, 88.2 to 98.4 in memory), and its higher medians stayed with the data in memory: 72 to 79 ms there, against 46 to 49 on the Intel runner. The kernel counted tasks waiting for a CPU for 7.9 to 8.9 s a turn against 4.4 to 4.9, but its turns were as much longer, and as a share of a turn the two were alike (18 to 21% against 17 to 19%). So the runner was slower and these figures do not say why; its disk was not the matter. With two brain calls it was over the bar in three of its four turns on disk in this diagnostic (101.4, 109.8 and 101.1 ms) and at or under it in both in memory (98.4 and 96.8): with a p95 this near the bar, a few milliseconds either way decided it.
  - **With n8n's data in memory every n8n turn on all three runners was at or under the bar.**
  - A probe, a plain write of 4 KiB with its fsync, took 0.11 to 0.29 ms at the median on all three runners' disks; the longest of 300 was 16.6 and 29.0 ms on the AMD EPYC 9V74's and 1.6 ms or less on the others'. n8n's data directory held its SQLite database with a write-ahead log, and an event log. n8n writes a row as each run starts, with saving off ("Row 14: what is in n8n's store after a run", above).
  - It is one runner of that kind, read on, off and on again in one job; the two runs on main on that processor showed the same tail. The processor's name marks the kind of host. Why that host's disk stalls was not read; what of n8n's writes costs most is the next point's.
- **What n8n's own logs say of the tail: the time is outside the workflow's own run, in n8n's database commits.** A second diagnostic on a branch, the same day, ran the same three arms and had n8n speak. Its database layer logged every statement slower than 2 ms, and its event log stamped each run's start, each node and the run's end. Both logs were reduced on the runner to times, a verb and a table name, and neither was kept: a statement's parameters can hold a run's data. Three runs were started together and drew an AMD EPYC 9V74, an AMD EPYC 7763 and an Intel Xeon Platinum 8573C. No call of 43,200 timed failed. What follows is of the one-at-a-time calls, 1,200 an arm.
  - **On the AMD EPYC 9V74 the tail was there on disk, gone in memory and back on disk, as before:** 157 calls over 100 ms, then 5, then 197; p95 86.0 to 222.4 ms on disk and 76.0 to 80.0 in memory.
  - **The slow calls' extra time was outside the workflow's own run, not in the brain's calls.** n8n's event log stamps each run's start and end. The slow calls' time above their turns' medians, by the kit's samples, was 14.5 and 20.4 s in the two disk arms. Of it 77% and 76% was in the gap from the run before's end to this run's start; 1% was in the workflow's run, whose HTTP nodes are the brain's calls; and 22% and 23% was in neither, so after the run's end and before the answer. The gap also holds the time the call before spent after its own run's end, so where one call's share of it ends and the next one's begins is not read.
  - **n8n's statement log puts it in commits.** On disk it logged 251 and then 254 `COMMIT`s slower than 2 ms, 10.0 and 13.2 s of them, the longest 361 and 365 ms; in memory 3, of 13 ms together. The other long statements were writes outside a transaction, each a commit of its own: updates of the run's row (144 and 153, 5.1 and 6.6 s) and inserts into n8n's statistics table (315 and 328, 6.1 and 7.3 s; one took 494 ms, the longest statement logged). One read was long too, the select on `workflow_published_version` (75 and 77, 2.6 and 3.2 s, up to 363 ms; never over 20 ms in memory). A read makes no commit, so its time was spent waiting: a logged time takes in time queued behind another statement.
  - **The logged statements are of a size with the slow calls' extra time.** The statements logged inside the slow calls came to 15.1 and 21.2 s; those calls' time above their turns' medians was 14.5 and 20.4 s. The two are of a size and no more is claimed: a statement that waited behind another is counted with it.
  - **Where each shows.** Of the statements of 30 ms or more, in calls that have a timed call before them: a commit's time showed in the call then starting (185 of 208); an update of the run's row showed in the call just ended (all 111), so it is made before that call's answer; a statistics insert, made after the answer, showed in the next call (79 of 103), whose statements waited behind it. A time "showed" where the call's sample was above its turn's median by half the statement's time or more. By chance about a fifth would: 21% and 24% of all calls in those arms were 15 ms or more above their medians. The insert reaches the next call only because the kit sends that next call the moment the last one ends; what a caller that pauses between calls would meet was not measured.
  - **Why a commit waits on the disk.** n8n 2.40.6 opens SQLite with a write-ahead log and sets no sync level, and a connection opened the same way in its image runs at the full level: every commit waits for the log to be synced. Its settings for SQLite are the file, the pool's size and a vacuum at start; none is the sync level. With every saving setting off, as the timed workflows have them, a run still makes five commits: three transactions before the workflow starts (the run's row and its data, then its status twice), the update that marks the run deleted, and the statistics insert. That count is from a log of every statement on a throwaway stack, not from a runner.
  - **The writes were the same on every runner and their cost was not** (the first diagnostic's disk counters): 88 to 108 MB in 5,200 to 6,800 writes for each n8n turn of 630 calls, about 150 KB a call (the counters are read at the sample nearest each turn's edge; read at the sample before the edge, the highest turn is 100 MB and 6,000 writes). A write took 1.2 to 2.5 ms on average on the AMD EPYC 9V74's disk, which was busy 15 to 30% of the time, 0.14 to 0.15 ms on the AMD EPYC 7763's and 0.04 to 0.08 ms on the Intel Xeon 6975P-C's. These are means. By the probe above, the median write with its fsync on the AMD EPYC 9V74's disk was within the others' range (0.21 and 0.25 ms, against 0.11 to 0.29); its longest writes were what differed.
  - **On the two other runners the tail was small; the database was part of it on one and little of it on the other.** The Intel Xeon Platinum 8573C had 12, 9 and 7 calls over 100 ms in its three arms and 12, 4 and 7 slow commits; the statements logged inside those few calls came to 0.4, 0.1 and 0.2 s beside 0.7, 0.5 and 0.4 s above the medians. The AMD EPYC 7763 had 38 on disk, 36 in memory and 74 on disk again, and the statements logged inside them came to 0.2, 0.2 and 0.4 s beside 1.1, 1.2 and 2.0 s above the medians; three turns of its last arm were over the bar (100.4, 105.1 and 105.3 ms).
  - **On every runner most of a call was outside the workflow's run:** the gap before its start was 52 to 69 ms at the median over each arm's calls, beside 10 to 12 ms in the HTTP nodes. What n8n does in that time beyond its statements was not read.
  - **The workflow's own run hardly moved with the runner or the disk.** From its start to its end by n8n's event log, over all 36 turns of the nine arms, it was 9 to 12 ms at p95 with one brain call and 15 to 20 ms with two. The gap before it was 66 to 214 ms at p95 over the same turns. So in what was timed here, what a runner changes is n8n's share of a call.
  - **Two limits on that.** These figures are with the statement log on, and on the slow disk the run's own p95 was 9 to 12 and 17 to 20 ms against 9 to 10 and 15 to 16 in memory. And in the built path the brain's own work for a run, its opening, admitting and closing, lies outside the workflow's run too and is not timed. The maintainer's decision on the form of the bar in SMD-5507's step is this record's eleventh answered question.
  - It is again one runner of the slow kind, and all of it, the five runs and both diagnostics, was within one day. The statement log was on in every arm, memory's too. Why that host's disk stalls was not read.
  - **A processor's name stands for a kind of host, and the files say a little more of the kind.** Both diagnostic runners of the slow kind had the Azure kernel and showed their disk as `nvme0n1` (the two runs on main on that processor kept no disk's name); the AMD EPYC 7763's and the Intel Xeon Platinum 8573C's, with the same kernel, showed as `sda`. The Intel Xeon 6975P-C, in both its runs, had the AWS kernel and 15.3 GiB where every other runner had the Azure kernel and 15.6 GiB, and in its diagnostic its disks showed as NVMe too, so the disk's name alone does not mark the slow kind.

Older lines that these runs and the decision bear on each have a dated note beside them, and their own words stay. In the record: its opening; the 2026-10-28 note on stalls; the 2026-12-18 "In short"; "Order" step 2; the seventh answered question; the bar and "Work not done" under "Not decided here"; and the first line of "Related". On this page: its opening, the 2026-12-18 "In short", and the closing paragraph and the "Not measured" list of "The round trip on the real path".

Not measured: the built run path, whose step SMD-5507 adds; a red run on a runner; why that kind of host's disk stalls; n8n's statements under 2 ms on a runner, and what it does before a workflow starts beyond them; calls spaced apart, as a caller that pauses would send them; a run on another day; the workflow's own run with n8n's statement log off; the same processor twice, with and without the long wait; a runner of another size or image.
