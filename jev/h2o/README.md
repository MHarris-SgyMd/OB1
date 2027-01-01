# jev/h2o — H2O-Lightning-4B behind the `ob1-jev/1` contract (SMD-3058)

[H2O-Lightning-4B](https://huggingface.co/h2oai/h2o-lightning-4b) (H2O.ai,
Apache-2.0) is a Qwen3.5-4B fine-tune for typed decisions: one forward pass,
a probability for every option, no generated text. On Benchmark Heaven's
open-weights board (JevBench v1.6.1, 2026-10-06) it ranks #5, with capability
75.0 and intelligence 60.0, against decider-4b v2's 64.9 and 40.1 (#24).
SMD-3058 measured it as a cheaper first pass in front of the consolidation
judge, where decider-4b had failed.

H2O serves it through a standard-library shim in front of vLLM. Each question is
rendered in the prompt the model was trained on, and read from the next token's
log-probabilities over the options' one-letter labels, at a per-type
temperature. vLLM does not run on the dogfood Mac, so `serve.py` does the same
read on PyTorch MPS, following `h2o_lightning_shim.py` and `serve_config.json`
at v1.2.3, the revision behind the card's routing table. It serves the contract
of `jev/serve.ts` and `jev/decider/serve.py`, so a caller switches models by
its tier settings alone: `OB1_JEV_BASE_URL` / `OB1_JEV_MODEL` for the shared
tier, `OB1_CONSOLIDATE_DECIDER_URL` for decide mode's own.

## Run

It runs in an environment of its own, which `jev/h2o/install.sh` makes from
what this directory pins ("The environment", below): torch, transformers,
fastapi and uvicorn, plus decider-ai for its MPS kernels. `<python>` in this
file is that environment's Python, which `jev/h2o/install.sh --check` prints.

```bash
JEV_PORT=8022 <python> -I jev/h2o/serve.py    # serves ob1-jev/1 on 127.0.0.1:8022
```

The first start downloads the revision's weights (9.1 GB), configuration and
tokenizer, never the repository's code. Every start checks the weights' sha256;
v1.2.3's is `2d51561f221e1549d91bd1c38b3512a1435dd32950d454a9f040f1d4d11497b6`,
the hash H2O's routing set names. Ready in about 7 s once cached.

Knobs:
- `JEV_HOST` (127.0.0.1) and `JEV_PORT` (8022, beside Verdict's 8020 and
  decider's 8021);
- `H2O_MODEL` (`h2oai/h2o-lightning-4b`) and `H2O_REVISION` (`v1.2.3`);
- `H2O_DEVICE` (`mps`);
- `H2O_DTYPE`: float16 on MPS, as decider runs, else bfloat16;
- `H2O_MPS_PATCH` (1): decider's MPS kernels for Qwen3.5's gated-delta layers.
  bfloat16 on transformers' reference code read 2.1 ms a token in the first
  conformance run, against 0.69 with float16 and these kernels;
- `H2O_SHARE` (1): the decisions of one request that share a context read it
  once. 0 reads every prompt whole;
- `H2O_ATTENTION` (`one-way`) and `H2O_TWO_WAY_MAX_TOKENS` (8000): the reading
  mode and the two-way length limit, under "Two-way reading" below;
- `JEV_MAX_QUEUED` (8) and `JEV_MAX_QUEUED_BYTES` (33554432, 32 MiB):
  SMD-2082's admission bound, below. A value that isn't a positive whole number
  stops the start, naming it.

## The environment (SMD-5704)

The tier's first environment was made by hand, on a Python another tool
owned. That Python was uninstalled on 2026-12-26. The running tier outlived it
until the Mac restarted two days later, when `launchd` could not start the tier
(exit code 78) and the canary's consolidation decided nothing for about 85
minutes while every container read healthy. The repository now pins the whole
environment, and one script makes it. A tier set up before that script keeps
its hand-made environment until the script is run on its machine.

- **The Python** is a standalone CPython, python-build-standalone's
  `cpython-3.14.11+20261215-aarch64-apple-darwin-install_only`, fetched from
  that project's GitHub release and unpacked only when its sha256 is
  `1484d8e95022ead98930a7adb668a33f318c23e99ac148b416d8b9c31f37fcd9`. It sits
  in the tier's own directory, so it goes only when that directory does (the
  weights are elsewhere: "Where things go", under "Deploy").
  Homebrew's Python and uv's are each removed by a clean-up of that tool's (an
  uninstall, an autoremove), and nothing there knows the tier needs one.
  Python 3.15 can't run the tier yet: torch 2.14.0, mlx 0.32.2, pydantic-core
  2.46.5 and httptools 0.8.0 have no wheels for it.
- **The packages** are `requirements-macos-arm64.txt`: 52, each by exact
  version and by the hashes of its files. The script installs them with
  `pip install --no-deps --require-hashes --only-binary :all:`, so the list is
  the whole environment and a file that is not the pinned one is refused.
- **One pin is outside another's stated range.** decider-ai 1.5.0 asks for
  `numpy<2`, and numpy 1.26 has no wheel for Python 3.14, so numpy is 2.6.0.
  It is kept as a tested exception, on the two runs below (SMD-5704).
  decider-ai's releases through 1.7.0 keep the bound, and 1.10.0 has dropped
  it. A move to one that allows numpy 2 would bring that release's MPS
  kernels, which every read goes through, so it waits for the model's own move
  (SMD-4369), which measures the read again anyway.
- **The model** is `h2oai/h2o-lightning-4b` at `v1.2.3`, which is commit
  `acaf0d4ea251e54de928c75ef4352670d33192d3`, with weights of sha256
  `2d51561f221e1549d91bd1c38b3512a1435dd32950d454a9f040f1d4d11497b6`. The
  script holds a started tier's `/info` to both. It asks for the weights, and
  starts the agent, by the commit (`H2O_REVISION` in the plist): a tag can be
  moved where it is published, and a start reads the cache by the name it is
  given. A start by hand without `H2O_REVISION` asks for the tag.
- **Tested on it** (2026-12-29, an environment `install.sh` made in a scratch
  directory, serving on a spare port): `test_serve.py` passes, 104 of 104, and
  on 302 questions `conformance.py` passes: top answers agree on all 302, the
  largest probability gap per question has a median of 0.0009 and a 99th
  percentile of 0.0196, and both reads are right on 254, the figures
  "Conformance" records for the environment made by hand.
- **To move a pin,** change it in the list (its header says how the hashes are
  made) or in `install.sh`, run `test_serve.py` and `conformance.py` on the
  environment a scratch install makes (`--dir`, `--label`, `--port` and
  `--agents` keep it off the live tier), and record the result here.

## Serving: one read at a time, a bounded queue (SMD-3326)

- **One read at a time.** A request's read runs behind a lock on a single
  worker thread, never on the event loop. Two requests never interleave on the
  model, and `GET /health` and `GET /info` answer while a decide runs. The one
  thread is the hard guarantee: a request cancelled mid-read gives up the lock,
  and the next read still waits for the thread.
- **Admission, SMD-2082's knobs.** At most `JEV_MAX_QUEUED` requests are
  admitted at once, the one being read included, holding at most
  `JEV_MAX_QUEUED_BYTES` of body between them. Past either, the answer is 503
  with `Retry-After`: the admitted requests times the recent read time, at
  least 1 s. A request is refused before its body is read when its
  Content-Length shows it would pass the bound, and otherwise as soon as the
  bytes read pass it. The consolidation pass reads that 503 as an outage: it
  pauses on its own schedule, not `Retry-After`. After three pauses a one-shot
  run records the thought failed and stops the worker; a follower probes the
  tier's `/info`, which answers, and fails the thought on the next 503. Either
  way a good pair can end failed. So set `JEV_MAX_QUEUED` above the
  decide workers of every brain sharing the tier. In review pass 4 the default,
  8, lost nothing to 10 workers at a 1 s read; a bound of 1 under 4 workers
  failed two good thoughts. A body over `JEV_MAX_QUEUED_BYTES` on its own could
  never be admitted, so it gets 413, as a body over `JEV_MAX_BODY_BYTES` does,
  not a 503 that asks for a retry.
- **A caller that leaves while it waits** is dropped then (499), its admission
  and bytes released, and its request is never read. A caller that leaves while
  its body is still arriving gets 499 too. A failing check on whether the caller
  has left counts as "still here": the request is read.
- **A body that does not arrive in 30 s** is a 408, its admission and bytes
  released. Otherwise a caller that declared a body and stalled would hold its
  place until its connection closed, and eight such callers would keep the tier
  answering 503.
- **A lone surrogate is refused: 422.** JSON lets one through and no tokenizer
  reads it. One in a record, a question or an option is that decision's 422,
  read off the text itself, in both reading modes (SMD-4369; before it, one in
  a proposition or an option was a 500 a caller retried without end).
- **A context over `max_state_tokens` is refused: 422** (decided 2026-11-08).
  H2O's own shim cuts such a record to its head and tail around a `...` line
  and answers. The contract lets an adapter answer a cut it reads faithfully,
  marked `truncated: true`. This adapter treats no such cut as faithful: a
  verdict on a record whose middle went unread could settle the wrong thing.
  So the whole request gets the contract's 422, naming the decision and its
  token count, before it queues. Every result it does answer says
  `truncated: false`. The consolidation pass records that pair on the newer
  thought's claim, by the older thought's id and with the tier's words, then
  judges the thought's other pairs and goes on (`DecisionRefused` in
  `server-portable/jev.ts`). The claim ends failed, so `--retry-failed`
  revisits it. The refusal does not stop the pass, since another try would get
  the same answer. The context is both thoughts together, so a long thought can
  be refused in every pair it is in.
  - Every context is encoded to count its tokens. Its UTF-8 length is no bound,
    because the tokenizer normalizes to NFC first, which can lengthen a text:
    10,666 × U+FB2C is 31,998 bytes and 42,664 tokens.
  - The count runs on a thread of the default pool, not the event loop: 64
    contexts of 20,000 U+FB2C took 1.35 s, during which `/health` would not
    answer. A context the tokenizer cannot encode (a lone surrogate, which JSON
    allows) is a 422 naming the decision, recorded against that pair like a
    context too long.
  - The context cap of 20,000 characters keeps most text under the 32,000
    tokens. Only text past 1.6 tokens a character crosses it: a Yi syllable
    (U+A000) reads as 3 tokens, so 19,999 of them are 59,997 tokens.
  - `conformance.py` keeps the shim's cut (`Reader.truncate_state`), since
    H2O's published reads were made with it. Serving never uses it.
- **Held** by `test_serve.py`, with the standard library alone: no model and no
  web framework, since `serve.handle` is the whole of `POST /decide`. Portable
  server runs it in CI. Twenty-two mutants, one per mechanism, each fail it:
  eight worker threads, the read on the event loop, no count bound, no byte
  bound, no refusal before the body, no drop while waiting, no check at its
  turn, no 422, bytes never released, a body over the byte bound alone answered
  503, a body stream that breaks and escapes, a caller check that raises and
  escapes, tokens estimated from bytes, a 409 for the model's own name, a
  cancelled waiter's acquire left running, no body deadline, the token count on
  the event loop, an encode failure escaping, a per-chunk deadline, the prompt
  built without the record, an unset knob refused, and an unencodable context
  answered 400.

**Measured on the dogfood Mac** (2026-11-08, MPS float16, the real model, the
hardened adapter on a spare port with `JEV_MAX_QUEUED=4`):

| What | Result |
| -- | -- |
| One request (3 decisions, one context) | 0.37 s warm, 0.93 s the first |
| 7 requests at once | 4 answered, one after another, at 0.46, 0.84, 1.24 and 1.63 s; 3 got 503 with `Retry-After: 4` |
| `/health` during that burst | 31 of 31 answered, the slowest in 1 ms |
| 19,999 × U+A000 | 422 in 10 ms, naming decision 0 and its 59,997 tokens |
| 19,000 × U+1F600 (an emoji) | answered, under 32,000 tokens, in 17 s |
| `server-portable/jev.ts`'s `jevDecideMany`, 70 decisions | split under the 64 cap, every one answered, in 4.1–6.0 s; the 422 reached the client as its `http` error |

Through the client, a context of 4-byte characters stops at the client's own
check first: JavaScript counts each as two UTF-16 units, so 19,000 of them pass
its 20,000-unit cap. Python counts code points, so the adapter would accept
them.

## Two-way reading (SMD-4369)

From v1.3 H2O's weights answer under two attention patterns. One-way is the
causal read every earlier release has. Two-way lets the model's eight
full-attention layers (every fourth of its 32) read the prompt in both
directions, its Gated DeltaNet layers staying causal, so the answer slot sees
the record, the question and the options whole. H2O recommends two-way and
serves it through its own build of vLLM. This adapter reads it in one forward
pass: `transformers`' Qwen3.5 text model takes `attention_mask` by layer type
and uses it as given, so the full-attention layers get an all-attend mask.

```bash
H2O_REVISION=v1.4.2 H2O_ATTENTION=two-way JEV_PORT=8023 \
  <python> -I jev/h2o/serve.py
```

- **The default is one-way, at `v1.2.3`.** Nothing changes until
  `H2O_ATTENTION=two-way` is set (`one-way`, or H2O's `causal` and
  `bidirectional`, are read too; another word stops the start).
- **It needs weights trained for it.** A revision whose `serve_config.json`
  has no `two_way.probe_reference` (any before v1.3) is refused at start, and
  so is a `two_way` block without temperatures of its own: the two-way `rules`
  value says a judgement was read at that block's.
- **It checks itself at start, with H2O's own check.** `serve_config.json`
  records the release weights' two-way answers to three fixed probes at
  temperature 1. The adapter reads the same probes both ways and serves only
  if its two-way answers are within `two_way.probe_tolerance` (0.05) of them
  and at least 0.05 from its one-way answers on some question. The start line
  says both numbers; at v1.4.2 on this Mac they are 0.0012 and 0.0967.
- **It shares no prefix.** A two-way prefix is not reusable, so every question
  of a request reads its record again, whatever `H2O_SHARE` says. Decide mode
  asks one question a pair and pays nothing for that; a request asking eight
  of one pair reads it eight times.
- **It has a length limit of its own, on the whole prompt.** A two-way read's
  attention grows with the square of its length, and the question and its
  options are part of that length. A prompt over `H2O_TWO_WAY_MAX_TOKENS`
  (8000, the longest read measured here: 7,821 tokens in 6.7 s) gets a 422
  naming the prompt and the setting. The model's limit on the record
  (`max_state_tokens`) stays what it is, with its own 422, in both modes.
  `/info`'s `max_tokens` is the smaller of the two, so under two-way a record
  just under it can still be refused once its question is added: the 422 says
  the prompt's count. `H2O_TWO_WAY_MAX_TOKENS` is read only under two-way.
- **A request of many questions takes a pass each.** The client's deadline is
  30 s and a second a decision (`server-portable/jev.ts`), and it packs up to
  64 decisions a request. At 4,200 tokens a two-way pass is 3.3 s, so more than
  about a dozen questions of one long record pass the deadline, and the tier
  still reads them all. Decide mode sends a few a request. A caller that asks
  many sets its own `timeoutMs` or sends fewer a request; nothing here does it
  for the caller yet.
- **A revision not trained for it is refused before its weights are fetched.**
  The start reads `serve_config.json` alone first, so `H2O_ATTENTION=two-way`
  on the default `v1.2.3` stops in under a second, naming the revision.
- **`/info`'s `rules` says the mode.** It is `198e4c78db4c23dd` one-way, as it
  always was, and `72fa9c992f907dc0` two-way, so a judgement's lineage says how
  it was read.

That this read is H2O's two-way read at the length of our pairs is held by
`conformance.py --two-way` (under "Conformance"). Whether two-way judges this
brain's pairs better than `v1.2.3` read one-way is not measured yet, so the pin
and decide mode's settings stay as they are.

## How the contract maps onto H2O's questions

- **choice:** the question becomes H2O's instructions, and each option a line
  `A) id: description`. The tier's option descriptions are worded for decider's
  "It is …" and begin with their own id ("unrelated: the two are about …"), so a
  description that begins with its id and a colon loses that prefix. Otherwise
  the line would read `A) unrelated: unrelated: …`.
- **binary:** a yes/no question in the shape of H2O's own: "Answer true or
  false based only on the record.", with true the proposition and false "It is
  not the case that " followed by the proposition.
- **INSUFFICIENT_EVIDENCE:** H2O has no abstain option, so the tier's own option
  is reported at probability 0, with logit -10,000 since JSON has no -inf. A
  caller abstains by its own cutoff on the top probability, as H2O's routing
  table does.
- **The yes/no floor** is not applied. As shipped, the shim reports every yes/no
  answer at 0.801 or more for benchmark runs. The tier reports probabilities as
  read, which is H2O's routing mode (`SHIM_NOUL_FLOOR=0`).
- **A shared context is read once.** For the decisions of one request that share
  a context, the prompts' common token prefix is read once. Each question's tail
  then continues from a copy of that cache, as vLLM's prefix cache does for the
  shim, and each question still sees only the record and itself. Decider's
  `DECIDER_PACK=1` instead puts the questions in one row, and that moves
  answers. A start-up check compares a shared read with whole reads and refuses
  to serve if they differ.

## Conformance

For the 3,474 questions behind its card's routing table, H2O publishes two
things: the questions as the model saw them, and each one's label
log-probabilities from the shipped shim over vLLM (`routing_reproducibility/`,
made at v1.2.3). `conformance.py` reads a stratified sample through `serve.py`'s
reader and compares top answers and probabilities.

```bash
<python> -I jev/h2o/conformance.py <routing_reproducibility dir> --n 300
```

On 302 questions (2026-10-17, float16 with decider's kernels):
- top answers agree on all 302;
- the largest probability gap per question has a median of 0.0009 and a 99th
  percentile of 0.020;
- both reads are right on 254.

H2O's own two passes over one vLLM server differ by a median of 0.0005 and a
99th percentile of 0.016, so the port reads as the shim does. The check passes
at 98% of top answers agreeing and a median gap of at most 0.01. The routing set
is on the model's repository: Plumb (Apache-2.0) and Eikos (CC-BY-4.0)
questions, with sources in its `ATTRIBUTION.md`. Fetch it into a directory of its
own; it is only read.

**The two-way read has a reference of its own** (SMD-4369). H2O publishes its
per-row results on the Decision Index 0.3 public suite, the dataset
`h2oai/h2o-lightning-4b-decision-index`: each request as sent and the
probabilities answered, read two-way on vLLM at v1.4.1, whose weights v1.4.2
keeps. `--two-way` draws choice questions from it by seed in four strata of
prompt length, reads each two-way, and compares the probabilities at the
shipped temperature. A stratum is counted in this tokenizer's tokens, on the
whole prompt, and the last runs to the tier's own two-way limit
(`H2O_TWO_WAY_MAX_TOKENS`, read as the tier reads it). The start-up guard holds the read on three probes of
about a hundred tokens; this holds it at the length of the pairs decide mode
sends.

```bash
H2O_REVISION=v1.4.2 <python> -I jev/h2o/conformance.py \
  --two-way runs/h2o-lightning-4b/results.jsonl.gz
```

On 240 questions (2026-11-18, v1.4.2, float16 with decider's kernels), top
answers agree on all 240:

| Prompt tokens | Questions | Gap: median | Largest | A read |
|---|---|---|---|---|
| under 500 | 60 | 0.0006 | 0.0155 | 0.29 s |
| 500 to 2,000 | 60 | 0.0008 | 0.0168 | 1.01 s |
| 2,000 to 4,300 | 60 | 0.0029 | 0.0130 | 2.21 s |
| 4,300 to 8,000 | 60 | 0.0003 | 0.0172 | 7.02 s |
| all | 240 | 0.0010 | 0.0172 | |

It passes at the same bar, over the whole sample and in each of the two long
strata on its own, and each of those must be full: a stratum of one question
would pass on it, so `--n` is at least 50. Two more things fail the arm
outright: a read that is not a probability per option, and a request this port
counts, in tokens, otherwise than H2O's engine read it. A row carries what the
engine read (`usage.processed_input_tokens`): every question of the request a
prompt of its own, the record read again under each. The port renders and
counts the same, so a prompt it renders differently, or a record the engine
read in part, shows there and not as a gap blamed on the read. A row with no
such count fails too. On this sample all 240 requests count the same, among
them requests of up to 32 questions.

Left out, each counted in the run's first lines: yes/no questions (that run
applied the shim's yes/no floor, 0.801, which this port never applies); a row
read one-way; a row whose record or question H2O cut to fit
(`effort_used.state_selection`); a question answered from two reads blended
(`effort_used.reread`, the Decision Index profile's); a row holding a lone
surrogate; and a line that is no row. A prompt over the two-way limit is
counted and not read. This file has none of the middle four. The file is 115 MB of public benchmark
rows under each benchmark's own licence (the dataset's `LICENSE.md`); fetch it
into a directory of its own, and it is only read.

## SMD-3058: in front of the consolidation judge

Run over the judge's 444 pairs on 2026-10-17. `evals/README.md`, "Settling the
judge's easy pairs", has the tables.

- **As a cheap first pass behind the 7B,** the judge both dogfood brains run, it
  fails SMD-3058's rule when gated on its own confidence. Gated on P(outdates),
  it met the rule on the first 444 pairs: the 7B read only the possible
  supersessions, and at a ceiling of 0.5 the gate settled 93% of the candidates
  at the 7B's accuracy. It then failed the confirmation on 533 fresh pairs. It
  was 10 pairs less accurate than the 7B on the pairs it settled, all on
  relates_to links, which it calls unrelated more often. The cascade is
  declined.
- **Its one-pass verdicts come close to the judges'.** On the 170 labelled pairs
  its loosest band settles, it is right on 140, against the 7B's 143 and the
  27B's 156.
- **As the judge itself** (explored after the run), it is right on 259 of 324
  labelled pairs, where the 7B gets 239 and the 27B 263. It proposes 52 of the
  62 true supersessions (the 7B 2, the 27B 23), with 32 false proposals (3 and
  17). SMD-3114 measures it deciding supersession, with an LLM writing only the
  proposal.
- **The binary shape is this adapter's choice, not H2O's.** SMD-3058's "same
  subject?" question did poorly in it: it settled 93 pairs unrelated and was
  right on 33. It is the first thing to vary before another binary workload.

## SMD-3115: deciding in the consolidation pass

This section is the mode as decide versions 1 to 5 ran it, where the writer
wrote a whole-thought proposal. Since version 6 (SMD-4446) the pass asks the
writer for the settled parts of a pair instead: "The pass key", at this
section's end, and `db/README.md`, "Decide mode".

SMD-3114 measured H2O deciding supersession while an LLM writes only the
proposal, and the maintainer adopted it on 2026-10-18 as the consolidation
pass's decide mode, to be reviewed on the canary. With
`OB1_CONSOLIDATE_DECIDER=h2o-lightning-4b`, `db/consolidate.ts` asks this tier
prompt 4's five verdicts as one choice for every pair. When the top verdict is
outdates it asks `OB1_JUDGE_MODEL` only to write the proposal, two-sided with
the part rule, and both quotes must check out in the texts. Anything else leaves the pair at H2O's best verdict that proposes
nothing. A proposal records H2O's P(outdates) as its confidence, under the
pass's usual floor of 0.5. Since version 3 (SMD-3151) the writer is asked only
when that P(outdates) clears the floor: under it a proposal could not be
recorded, and the pair takes the relation H2O's distribution gives at the
floor, as a quote that fails does, else its edge is closed. Since version 4
(SMD-3203) the writer is first asked the mediated-pair test's link step
(`docs/subject-anchored-claims.md`) about such a pair, and version 4 about an
evolves the pass would store. A pair linked only through a third subject, or by
one thought naming the other's subject in passing, is related at most, and no
proposal is written for it. Since version 5 (SMD-3306) the pass folds H2O's
evolves into related before it chooses: a work thread's edges give evolves, so
the link step is asked only of an outdates at the floor.

**The record rule** (decide version 2, shelved 2026-10-18; the pass runs version
5, version 1's writer with its quotes read without markdown and asked only at
the floor, SMD-3151, behind the link step, SMD-3203, H2O's evolves stored as
related, SMD-3306) came from
the canary's first proposals.
There, 38 of 48 outdated a Linear ticket, 35 of those tickets already said Done,
and 23 gave the ticket's work being completed as the whole reason. The
maintainer's model: a done ticket stands as a historical record of past
understanding, and so does a session summary or a change record. Any later
source can outdate what it understood, by saying something different about the
same subject. Its work being reported done never does. Measured on the canary's
proposals, version 2 missed its bar twice, so it stays in
`evals/eval-judge-propose.ts` (`--record-rule`, `--v2-quotes`) for SMD-3116's
writers and is not the pass's.

## Deploy: a host process for decide mode (SMD-3326)

PyTorch MPS runs only on the host, so on a Mac the adapter runs beside the
stack, as Ollama's Option B does (decided 2026-10-25). Decide mode reaches it
through a setting of its own, so the shared tier (`OB1_JEV_*`, which capture's
genre facet asks) can serve another model (a tier per caller, decided
2026-10-26):

```bash
# deploy/.env
OB1_CONSOLIDATE_DECIDER=h2o-lightning-4b
OB1_JUDGE_MODEL=qwen3.8:27b                                   # the writer SMD-3114 measured
OB1_CONSOLIDATE_DECIDER_URL=http://host.containers.internal:8022   # host.docker.internal under Docker Desktop
OB1_CONSOLIDATE_DECIDER_LOCAL=1
```

Unset, `OB1_CONSOLIDATE_DECIDER_URL` falls back to the shared tier at
`OB1_JEV_BASE_URL`, with `OB1_JEV_LOCAL`, and `OB1_JEV_MODEL`, when set, must
then name the decider; brains set up before SMD-3326 keep working that way.

**Moving such a brain to its own tier,** unset `OB1_JEV_BASE_URL`,
`OB1_JEV_LOCAL` and `OB1_JEV_MODEL`, or point them at another tier. Left at
:8022, they keep H2O the shared tier: preflight still dials it on every start
and fails the start when it is down, and capture's genre facet keeps asking
it. Unset, the genre facet is off.

**Keep it running.** `jev/h2o/install.sh` installs the tier as a LaunchAgent
(SMD-5704). The agent starts the adapter at login, restarts it when it exits,
and logs to `~/Library/Logs/ob1-h2o-tier.log`.

```bash
jev/h2o/install.sh            # make the environment, install the agent, start the tier, check its answer
jev/h2o/install.sh --check    # change nothing: is what runs what this checkout pins?
```

Run it from a checkout at the commit the brain runs: a release's tree, not a
worktree with work in progress. It installs that checkout's `serve.py` and
pins. Where two brains share the tier (stable and the canary reach the same
:8022), it is one tier with one set of pins: install it, and check it, from
the checkout you mean it to follow, since `--check` from the other brain's
checkout reads its pins and an install from there moves the shared tier.

Before a first install, or one that changes the list: about 1.2 GB of disk for
the environment (and 9.1 GB for the weights where they are not cached), the
network for github.com and pypi.org (and huggingface.co for those weights),
and no one-shot consolidation run in progress (the switch, below).

**Where things go.** The plist goes to `~/Library/LaunchAgents` and the log to
`~/Library/Logs`. What the tier runs, the weights apart, goes into
`~/.local/share/open-brain/h2o-tier`, outside any checkout, so a worktree that
moves or goes takes nothing with it:

- `env-<id>/python/` is the standalone Python with the pinned packages, where
  `<id>` names the Python's pin and the list;
- `app-<id>/` is this checkout's `serve.py` and `contract.py`, laid out as a
  checkout lays them (`h2o/serve.py` under `contract.py`), where `<id>` names
  their bytes. `serve.py` reads `contract.py` beside itself and one directory
  up, and refuses two that differ, so both places are inside this directory;
- `backups/` holds each plist an install replaced.

The weights, 9.1 GB, are in Hugging Face's cache, `~/.cache/huggingface`, where
`serve.py` reads them. A clean-up of `~/.cache` takes them, and the running
tier goes on answering until its next start, which then fails: the agent starts
offline (`HF_HUB_OFFLINE=1`). `--check` reads the cache for that reason: it
asks for `serve.py`'s list of files offline and by the pinned commit, as the
agent's start does, and looks for `model.safetensors` in the answer.

**What an install does,** in order. One install runs in a directory at a time:
a lock, `install.lock`, a link whose text is the run's process id. It is never
taken over. A run that was killed outright leaves it, the next run says so
with whether that process is still there, and you remove it.

1. **The environment.** One that is as pinned is kept. Otherwise one is made
   whole under a name nothing has: the Python fetched and checked, then the
   packages. A directory that is there and is not as pinned (its Python
   removed, a package moved, a build that was killed) is never changed, since a
   plist may still run it: the next name is used, `env-<id>-2`.
2. **The copies** of `serve.py` and `contract.py`, by the same rule: an
   installed copy that was edited is left, and `app-<id>-2` is made.
3. **The weights,** fetched when the cache does not answer for them, by
   `serve.py`'s own list of files.
4. **The switch.** It fills `com.openbrain.h2o-tier.plist.example`, copies the
   plist in place to `backups/`, unloads the agent, loads the new plist, and
   waits for `/health` (`--wait`, 300 s; the unload itself is waited on for
   20 s, or `--wait` when that is less). Then `/info` must name the pinned
   revision and weights, and `launchd` must be running this plist's program.
   The tier is down from the unload until the new one has loaded the model,
   and the install says so before it unloads. "Run" gives about 7 s for a
   start with the weights cached; on the dogfood Mac on 2026-12-29, beside
   the live tier and Ollama's models, one start of a second tier took 87 s
   and another under 40 s. Sleep's consolidation waits an outage out. A one-shot
   run retries for 65 s, then records its thought failed ("When the tier is
   down"), so let one end before a switch.

**When the new tier does not answer as pinned,** the plist it replaced is put
back and started again, and the script exits 1. That covers a program that
ends at its start (it gives up at once, naming the exit code or the signal), a
tier that does not answer within `--wait`, one that names another revision or
other weights, another process answering on the port, and a plist `launchd`
refuses. A hangup, an interrupt or a termination while it waits does the same
and exits 129, 130 or 143 (131 for a quit); a second signal does not cut the
way back short,
and neither does output nobody reads (a closed terminal, a pipe whose reader
left). An install never changes a directory an earlier one finished, so the
old plist still runs what it ran. With no plist before, none is left. A switch
that fails at the end of `--wait` leaves the machine without a tier for that
wait and then the old tier's own load: over five minutes at the default, and
up to eleven when the old tier is as slow to load as the wait allows.

**Run again, it does nothing** when the environment, the copies, the weights
and the plist are as pinned, `launchd` runs that plist's program on that copy
of `serve.py`, and the tier answers. The plist file alone is not enough: it
says what `launchd` would load next, not what it runs now.

**The check** prints a line each for the Python, the packages, `serve.py`,
`contract.py`, the weights, the plist, the agent and the tier's answer, and
exits 1 when any differs. An install makes them as the checkout pins, starting
the tier again where it has to; where the `agent` row says the label is loaded
from another plist, or on another port, the install refuses and says what to
do. A Python that is gone is named by its path. The packages are read by name
and version; their hashes were held when they were installed.

**After a restart of the machine, check that the tier answers:**
`jev/h2o/install.sh --check`, or `curl -s http://127.0.0.1:8022/health`. Give
it a minute or two after login: it answers once it has loaded the model, and
until then the check's `tier` row differs while its `agent` row reads ok. The
stack's containers read healthy while it is down. In `launchctl print
gui/$(id -u)/com.openbrain.h2o-tier`, a `last exit code` of 78 means the
program the plist names can't be run, and nothing reaches the log because the
program never started. A pass that has waited on the tier for
`OB1_OUTAGE_NOTICE_MINUTES` (15) is said by an open item in the brain ("An
outage said", below); a notification on the Mac is SMD-5704's next pull
request.

**A tier set up by hand before the script** has its `serve.py`,
`contract.py` and environment directly in `~/.local/share/open-brain/h2o-tier`.
The first install leaves them where they are and copies the hand-made plist to
`backups/`, so that plist can be put back. Remove them once you no longer mean
to go back to it. The install's last lines name the directories of its own
making that the label no longer uses; these hand-made files are not among
them. To go back: the hand-made plist is the oldest file in `backups/`.

```bash
cp ~/.local/share/open-brain/h2o-tier/backups/<the oldest> ~/Library/LaunchAgents/com.openbrain.h2o-tier.plist
launchctl bootout gui/$(id -u)/com.openbrain.h2o-tier
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.openbrain.h2o-tier.plist    # again, if launchd refuses it at once
```

The copy comes first: launchd does not read the file again until it is
loaded, so the tier is down only from the second line to the end of the old
tier's own load.

**Another tier, for a trial,** needs a label of its own: `--label`, with
`--port`, and `--dir`, `--agents` and `--log` to keep its files apart.

```bash
jev/h2o/install.sh --label com.openbrain.h2o-tier-trial --port 8029 \
  --dir ~/.cache/h2o-trial/tier --agents ~/.cache/h2o-trial/agents --log ~/.cache/h2o-trial/tier.log
launchctl bootout gui/$(id -u)/com.openbrain.h2o-tier-trial    # when done: it is kept alive, about 9.8 GB, until this
```

`launchd` knows an agent by its label alone, so an install whose label is
loaded from another plist than the one it would write is refused before it
makes anything. So is one that would move a loaded label to another port (a
trial that forgot its `--label`), one whose label is loaded from a plist that
is gone, one whose plist is a symbolic link, and one run as root. A trial that
forgets its `--port` stops at the switch, since the first tier still answers
there. A directory named through a link, or with a doubled slash, is the same
directory: the script writes each as its real path, which is how `launchd`
reports the plist it loaded.

To move the tier to another `serve.py` or another pin, run the install from
the checkout that holds it. Directories nothing uses any more are left, and
named by every `--check` and by an install that ends well or finds nothing to
do: never one that a plist in `~/Library/LaunchAgents` names or `launchd` is
running, whatever checkout the check is run from, and none at all while
another install is at work. Each is said with whether a plist in `backups/`
still names it. One that none names can go; one that a copied plist names can
go with that copy, once you no longer mean to put it back. A second tier whose
plist is kept somewhere else, sharing the directory, is not seen by that list.

To remove the tier: unset `OB1_CONSOLIDATE_DECIDER` and its `_URL` and `_LOCAL`
in each brain's env file first (left set, the pass decides nothing while the
containers read healthy). Then `launchctl bootout
gui/$(id -u)/com.openbrain.h2o-tier`, delete the plist from
`~/Library/LaunchAgents`, the tier's directory, its log
(`~/Library/Logs/ob1-h2o-tier.log`) and, when no other tier reads them, the
weights (`~/.cache/huggingface/hub/models--h2oai--h2o-lightning-4b`). A trial
tier goes the same way, under its own label and paths. One adapter serves every
brain on the machine (stable and the canary reach the same :8022), and its
queue bound holds them all. The script makes the tier of a Mac with Apple
silicon; a compose service for Linux hosts is SMD-5705.

To try it by hand instead:
`JEV_PORT=8022 <python> -I jev/h2o/serve.py`.

- **When the tier is down.** Preflight's decide tier row dials
  `OB1_CONSOLIDATE_DECIDER_URL` on every server start and warns when nothing
  answers. The server still starts, since only the consolidation pass asks this
  tier, and capture and search don't wait on it. Until it answers, the
  consolidation pass decides nothing:
  - A follower (sleep's) checks the tier at its start. It waits for one that
    does not answer, and refuses one serving another model or not answering as
    the tier.
  - A one-shot `bun db/consolidate.ts` makes no start check. Each worker
    retries its first thought (pauses of 5, 15 and 45 s), records that thought
    failed, and stops; the rest stay pending for the next run. A tier serving
    another model (its 409), or a URL that is not a tier and answers a 4xx,
    stops every worker at the first call, marks nothing failed, and names
    `OB1_CONSOLIDATE_DECIDER_URL` and the decider. A URL that answers 200
    outside the contract fails each thought it is asked about instead.
- **An outage mid-pass** is handled like the judge's: a follower checks the
  writer's chat endpoint and then the tier's `/info` before it claims anything,
  and waits out an outage of either.
- **An outage said.** Once a pass has waited 15 minutes on the tier or the
  model server (`OB1_OUTAGE_NOTICE_MINUTES`; 0 for never), the coordinator
  opens an item in the brain, which the agenda shows: one for the outage,
  naming the passes that wait and since when. It closes the item once the pass
  is back for five minutes (its row marks its provider's next answer that
  refuses nothing; a tier back with a refusal is not back), and leaves one you
  settled yourself as you set it. One pause shorter than the set time opens
  nothing; an outage's waits add up until the pass has been back five minutes.
  The item says a pass waits, not which of the two it waits on: preflight's
  decide tier row dials the tier and says (`db/outage-notice.ts`, SMD-5704). A
  `consolidate` follower run by `OB1_PASSES=workers` writes no row while it
  waits at its start, so that one wait is not seen; the sleep scheduler's is.
  What keeps the item open once the tier is mended, and what else the watch
  does not see: `deploy/README.md`, "After a reboot".
- **The pass key** is `consolidate:h2o-lightning-4b+<writer>@p4d8`, so turning
  decide mode on, or moving to a new decide version, starts a fresh pass over
  the pool. Since version 6 (SMD-4446) the writer names the settled parts of
  a pair the tier calls outdates, each recorded as a proposal for review
  (migration 151), and a whole-thought proposal is the exception
  (`db/README.md`, "Decide mode"). Whole-thought proposals are reviewed as
  the judge's are (`bun db/consolidate.ts --list`, then `--accept` or
  `--reject`); the parts are listed (`bun db/consolidate.ts --parts`, the
  `list_settled_parts` tool, `GET /v1/settled-parts` and the GUI's Settled
  parts page), and each of those surfaces decides one too
  (`--accept-part` and `--reject-part`, the `review_settled_part` tool,
  `POST /v1/settled-parts/{id}/review`, and the page's own forms). Each row's lineage records the decider, the
  writer, decide mode's prompt hash, and what each model said.
- **Memory and co-load** (measured 2026-11-09 on the dogfood Mac, 64 GB:
  `evals/eval-jev-coload.ts --n 30` against the deployed :8022, beside
  Ollama's embedder and the 27B writer, `OLLAMA_NUM_PARALLEL=3`,
  `OLLAMA_MAX_LOADED_MODELS=2`):
  - The tier's footprint is 9.8 GB (`footprint -p`), steady through the run.
    With the 7B and the 27B loaded beside it, the box had 6.1 GB free.
  - The tier evicted nothing: it isn't an Ollama model and never asks Ollama
    to load one. Ollama evicted one of its own models at each load, since
    `OLLAMA_MAX_LOADED_MODELS=2` holds two of the three. Loading the 27B
    evicted the embedder, and the embedder's reload evicted the 7B. That's
    SMD-3034's churn between Ollama's models, which the tier neither causes
    nor relieves.
  - The three share the GPU, so each slows while the others run:

    | Call | Alone: calls, p50 / p95 | Beside the other two: calls, p50 / p95 | p50 ratio |
    | -- | -- | -- | -- |
    | Embedding | 30, 22 / 45 ms | 285, 44 / 54 ms | 1.99× |
    | 27B chat, 16 tokens | 10, 863 / 10,512 ms | 9, 1,437 / 1,465 ms | 1.67× |
    | Decision | 30, 116 / 148 ms | 36, 366 / 387 ms | 3.15× |

    The 27B's p95 alone includes a model reload.
  - Decide mode itself, measured on the real model on a spare port with a stub
    writer, judged 1.7–1.8 pairs a second for one or two brains, since the
    tier reads one request at a time. Nothing failed at the default
    `JEV_MAX_QUEUED=8`.
