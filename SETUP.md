# Setting up Daemonic Brain

Daemonic Brain is one compose stack on infrastructure you control: the
forwarder and proxy in front, the REST core, the MCP server, the operator GUI,
Postgres with pgvector and the migrator, and the profiles beside them. It grew
out of Open Brain, whose guide builds the brain on supabase.com; it has grown
its own tools and schema since, and needs no Supabase account or CLI, and no
Deno ([`FORK.md`](FORK.md) has where it came from).

This file is the operator's reference: the two decisions, what leaves the box,
where to run it for real. [`docs/01-getting-started.md`](docs/01-getting-started.md)
walks the same stack at a beginner's pace, one verified step at a time, and
connects each AI client. The compose stack is the brain's one deployment
(SMD-2282's decision 6, SMD-2288): there is no single-process, Workers or
Kubernetes build of it, and no Edge Function build (`MAINTAINING.md`,
"Deploying").

## Two decisions to make first

Both are free right now and expensive after your first captures. Neither has a
good default that suits everyone.

### 1. Where the models run, and therefore the vector width

`thoughts.embedding` is a fixed-width column, and the model that fills it must
produce exactly that many numbers. Changing either later means a schema migration
**and re-embedding every row** — which costs an API call per thought. Changing
the model at the *same* width is the case `db/reembed.ts` handles, in parallel
and resumably; changing the width is not, yet.

One more per-thought cost exists and is **off until you turn it on**: entity
extraction (`db/extract-entities.ts`, migration 016) sends every thought to the
metadata model once — a long thought in windows sized to that model, each call
with an answer budget (`OB1_EXTRACT_CHUNK_TOKENS` overrides the derived window;
preflight prints it), and at most 24 windows of any one thought
(`OB1_EXTRACT_MAX_WINDOWS`; a longer one is extracted over its opening and
recorded as partial) — and every new capture after that. Locally that is compute;
on a hosted provider it is money per thought and every thought's text leaves
your machine. `db/README.md` has the measured cost and quality. A second
optional pass builds on it: consolidation (`db/consolidate.ts`, migration 029)
asks the same model whether two thoughts that share a subject contradict each
other, and files the conflicts as proposals for you to accept or reject — up to
a few calls per thought, both thoughts' text per call, and nothing changes in
the store until you accept one.

A third opt-in feature stores data rather than spending model calls, and is also
**off until you turn it on**: the query log (`OB1_QUERY_LOG=on`, migration 034).
With it on, the server records one row per search — the query text, its arguments
and the ids returned — one per follow-up fetch, edit or delete of a returned
id — and, since FORK.md change 90, one per id a capture or edit names as its
source (`derived_from` / `supersedes`), whether or not a search returned it:
every source a synthesis cites is a row, and the link to a search is made when
the log is read, not when it is written. Since migration 123 it also records one
row per agenda call: the calling key, its scope (source, project, label, `mine`)
and flags, and the tickets and items it was shown, in order; since migration 126,
one per plan_context call: the request, the thoughts it returned and the tickets
on its board. Together they let a
retrieval change be replayed against what the brain was actually asked
(`evals/eval-replay.ts`) and show whether callers use what comes back
(`evals/eval-utilization.ts`). It is
**personal data at rest**: every query you typed. It adds no new external
destination and makes no model or provider call —
the rows land in the same database your thoughts already live in, so where the
stack runs on a cloud host they are on that host, not on your machine. And
nothing reads it on the capture or search path; the write is best-effort and
never fails a search. `prune_query_log()` enforces a retention window
(`OB1_QUERY_LOG_RETENTION_DAYS`, default 30), and `evals/export-queries.ts`
redacts the log to ids and query text — no thought content — before it becomes a
fixture (the query strings are still your own words, so a committed export
fixture carries them; only the synthetic gate fixture is content-free). A self-hosted role needs `query_log` `INSERT` to record it
(`db/README.md`, "Grants for a capturing role").

| Model | Width | Note |
| --- | --- | --- |
| **`qwen3-embedding:4b`** | 2560 → **1024** | **The default.** Best measured on real data — 0.903 MRR vs `embeddinggemma`'s 0.873 over 441 real issues with full descriptions and comments — and the only local model that embeds a long capture whole. Costs ~5x the latency and 2.5 GB. Truncation is automatic. |
| `qwen3-embedding:0.6b` | 1024 | 0.918 MRR at 639 MB — nearly the 4B's accuracy for a quarter the size. The value pick. |
| `embeddinggemma` | 768 | 0.916 MRR at 621 MB, the fastest of the three. Was the default until real-corpus measurement moved it to third. |
| `openai/text-embedding-3-small` | 1536 | Hosted. Cheap, and still unmeasured here — see [`evals/`](evals/README.md). |
| `bge-m3` | 1024 | Ties `embeddinggemma` on retrieval; pick it if your notes are multilingual. |
| `nomic-embed-text` | 768 | The obvious small default, and measurably worse — 5th of 10 on the synthetic set, 9th of 11 on the 97-issue table. |
| `mxbai-embed-large` | 1024 | Measured here: 0.882 MRR on the 97-issue real-corpus table, 10th of its 11 rows and below `nomic-embed-text`'s 0.890 there (`evals/README.md`; the 441-issue build measured two models, not this one). The retired `recipes/local-ollama-embeddings` ranked it first of its three on four text pairs — the toy and the corpus disagree (SMD-2138). |
| `rjmalagon/gte-qwen2-1.5b-instruct-embed-f16` | 1536 | Unmeasured here; community-published, not an official Ollama model, and `db/config.mjs` knows no width for it, so a wrong `OB1_EMBEDDING_DIM` beside it is caught by `preflight.ts --deep`'s provider probe or, without that, when the first vector is refused. The retired recipe's only measurement was four text pairs — run `evals/eval-real.ts` before choosing it (SMD-2138). |
| `openai/text-embedding-3-large` | 3072 | **Exceeds pgvector's HNSW limit of 2000.** The column works, but no index can be built, so every search becomes a full table scan. Truncatable to 1536 with `OB1_EMBEDDING_DIMENSIONS=on`. |

#### Using a model that is too wide to index

pgvector's HNSW index tops out at 2000 dimensions, which rules out most of the
strongest embedding models — until you ask the provider for a shorter vector:

```bash
OB1_EMBEDDING_MODEL=qwen3-embedding:4b
OB1_EMBEDDING_DIM=1024
OB1_EMBEDDING_DIMENSIONS=on        # send the OpenAI `dimensions` parameter
```

That is the best-scoring configuration measured here. Without the flag, the
server refuses the 2560-wide vector rather than storing something the index
cannot cover.

**It is off by default, and only safe for models trained for Matryoshka
truncation** — `embeddinggemma`, `qwen3-embedding`, `openai/text-embedding-3-*`.
Providers apply the parameter to *any* model and return a shortened vector with no
warning: Ollama will happily give you 256 numbers for `all-minilm`. On a model not
trained for it, retrieval quietly gets worse — measured at roughly twice the MRR
loss of an MRL model at the same width. `preflight.ts` warns when you truncate a
model not known to support it, and refuses outright if the provider ignores the
parameter and returns the wrong width.

Set `OB1_EMBEDDING_MODEL` and `OB1_EMBEDDING_DIM` together. `migrate.ts` refuses a
mismatched pair, and the width is recorded in `ob1_config` so `preflight.ts`
catches a later disagreement rather than letting search quietly degrade. The
server also refuses a vector the column cannot hold, rather than surfacing an
opaque cast error from Postgres.

#### Running the models locally instead

Every capture makes two calls: an embedding, and a metadata extraction that
produces the `topics`, `people`, `type` and `action_items` behind
`list_thoughts`'s filters and the `thought_stats` tallies. Pointed at OpenRouter
(`OB1_LLM_BASE_URL` with a key set) both go there, which means **the text of
every thought you capture leaves your machine**; the shipped default is the
local endpoint above, refused until you declare it local.

Both are configurable, and both speak the OpenAI-compatible shapes that Ollama
exposes at `/v1` — so a fully local brain is a URL change, not a code change:

```bash
# deploy/.env — every commented line is the default; the profile needs ONE line set
OB1_LLM_LOCAL=1                             # the endpoint is on this box — declared, never guessed (below)
# OB1_LLM_BASE_URL=http://ollama:11434/v1   # compose's own fallback: the profile's service
# OB1_EMBEDDING_MODEL=qwen3-embedding:4b
# OB1_EMBEDDING_DIM=1024
# OB1_METADATA_MODEL=qwen2.5:7b
# leave OPENROUTER_API_KEY empty
```

```bash
# deploy/instance.ts check first (deploy/README.md, step 2): up runs only when it passes
bun --no-env-file deploy/instance.ts check -f deploy/compose.yaml --profile local-models &&
  podman compose -f deploy/compose.yaml --profile local-models up --build
```

That profile adds an `ollama` service and a one-shot job that pulls both models
(~7.2 GB on first run). No credential is sent to a loopback provider — the server
omits the `Authorization` header entirely.

**On macOS, install Ollama natively instead.** A Linux container on Apple Silicon
gets no Metal passthrough, so containerised inference runs on CPU. Native Ollama
uses the GPU and host memory, leaving the podman VM untouched:

```bash
brew install ollama
ollama serve                                     # its default, 127.0.0.1:11434, is enough
ollama pull qwen3-embedding:4b && ollama pull qwen2.5:7b
```

Leave Ollama on its loopback default: on podman machine and Docker Desktop the
container's `host.containers.internal` / `host.docker.internal` reaches the
host's loopback (measured on podman 5, libkrun), and `OLLAMA_HOST=0.0.0.0` would
put an unauthenticated model API on every interface for nothing. (On Linux
Docker the container reaches the host by its bridge address, so there Ollama
must listen on that address or all — that is the case the compose
`local-models` profile exists for.) Then point the server at the host rather
than the compose network, and skip the profile:

```bash
# deploy/.env
OB1_LLM_BASE_URL=http://host.containers.internal:11434/v1   # docker: host.docker.internal
OB1_LLM_LOCAL=1                                              # …and it is on this box
```

#### What may leave the box

Every one of those calls carries a thought's full text. Before any of them is
made, the **egress gate** (`server-portable/egress.ts`, SMD-1903) decides
whether the text may reach the endpoint at all, and the policy is yours to
state in words rather than implied by which URL you typed:

- `OB1_EGRESS_POLICY=deny` — **the default.** Nothing reaches an endpoint that
  is not declared local unless an `OB1_EGRESS_ALLOW` term names it.
- `OB1_EGRESS_POLICY=allow` — everything leaves unless an `OB1_EGRESS_DENY`
  term names it.
- `OB1_EGRESS_POLICY=off` — no gate.

"Local" is **declared, never guessed** from the address: `OB1_LLM_LOCAL=1` says
the embeddings endpoint is on this machine or its private network, and
`OB1_CHAT_LOCAL=1` says the same of a chat endpoint of its own (one at the same
base is the same box: either knob declares it). A loopback URL, `host.containers.internal` and the
stack's own `ollama` service are all remote to the gate until the flag says
otherwise — which is why both blocks above carry the line. A refused capture is
not lost: it lands with its text and fingerprint and no vector, the reply says
so and names the rule, the decision sits on the row's audit entry, and the
servers' vector mender fills the vector in once the policy allows the call — a
changed policy takes effect when the server restarts (SMD-2889).
Nor is a capture whose provider is down (stopped, unreachable, timing out or
answering 5xx): it lands the same way, the reply saying the provider was
unavailable, and the mender gives it its vector once the provider answers — 8
rows a tick per server, every `OB1_VECTOR_MEND_INTERVAL` (60 s unless set;
SMD-2888, SMD-2889). A refused search says which tool works without a model call
(`search_thoughts_keyword`). Terms are `unit:value`, comma-separated — `actor`
(the access key's name), `source`, `type`, `topic` (a row's metadata, known to
the passes and the re-embed, not at a first capture), `marker` (a literal in the
text), `plugin` (a plugin's model call, `ctx.model`: under `deny` only a
`plugin:<name>` term lets one out; under `allow` a row's `source:`, `type:` or
`topic:` deny term, or another key's `actor:`, never holds one, so hold it with
`plugin:`, `actor:` or a marker, SMD-4195) — and a term that does not parse
fails preflight and closes the gate.
Preflight prints the mode and, per endpoint, what leaves; `deploy/.env.example`
has the block.

The gate judges the base you set, so no call that sends a thought's text
follows a redirect: a 3xx would carry the text to wherever it points. Unlike
a refusal or an outage, a redirect fails the call, as a 4xx does. On the
embeddings endpoint that fails the capture, which is not stored. On a chat
endpoint of its own the capture is stored untagged, as a 4xx there leaves it.
The error names where the redirect pointed: set the base there, and the gate
judges that address (SMD-2908). `preflight.ts --deep` shows one before it
costs a capture.

**With protected health information in the brain, keep every endpoint on the
box** — Options A or B above, both declared local — and leave the policy at its
default. The gate is deterministic on purpose: a classifier that tells PHI from
not-PHI 98% of the time is a compliance failure two times in a hundred, so no
detector may widen what leaves; one may only narrow it (the second-opinion hook
in `egress.ts`). Until a local model strong enough for every task is in place
(SMD-1880, SMD-1901), a hosted chat model behind an allowlist is the only
half-way shape, and the allowlist names what may leave, not what may not.

#### Half local: embeddings at home, tagging elsewhere

The two calls need not share a provider. `OB1_LLM_BASE_URL` is where the
embedding goes, and where the chat calls — metadata extraction, the chunk
blurbs, the supersession judge — go too unless `OB1_CHAT_BASE_URL` names
another endpoint. The text of every capture then stays on the host for the
vector and leaves only for tagging; or a second local runtime that serves chat
only sits beside Ollama:

```bash
# deploy/.env — local embeddings, hosted chat
OB1_LLM_BASE_URL=http://host.containers.internal:11434/v1
OB1_LLM_LOCAL=1                              # the embeddings endpoint is on this box; the chat one is not
OB1_EMBEDDING_MODEL=qwen3-embedding:4b
OB1_EMBEDDING_DIM=1024
OB1_CHAT_BASE_URL=https://openrouter.ai/api/v1
OB1_CHAT_API_KEY=sk-or-…
OB1_METADATA_MODEL=openai/gpt-4o-mini        # a model the CHAT endpoint serves
OB1_EGRESS_ALLOW=marker:#public              # what may leave for tagging — under the default nothing else does
```

A credential belongs to an endpoint: a different chat endpoint gets
`OB1_CHAT_API_KEY` and never inherits `OB1_LLM_API_KEY`, so a local chat model
beside a hosted embedder is not handed the hosted key. A user and password in
a base URL (`https://user:pass@proxy.example/v1`, a Basic-auth front) are that
endpoint's credential too: sent as `Authorization: Basic`, unless a key is set,
which is sent as `Bearer` in their place (SMD-2885). `OB1_JEV_BASE_URL` and
`OB1_TELEGRAM_API_BASE` follow the same rule. `preflight.ts` prints a
row for each endpoint, fails a hosted one with no credential of its own, and probes
each by name — a local one on every start, a hosted one with `--deep` — so a
chat endpoint that is down is named on its own row while the embeddings row
still passes (SMD-1875); a local one whose name resolves with nothing answering
yet warns and the server starts all the same — degraded until it answers, for
the embeddings endpoint; captures untagged until it answers, for the chat one
(SMD-2890). Local there is local by name (loopback, a private address, a host
alias, `ollama`) or declared local under any name, so a second Ollama container
or a LAN host with `OB1_LLM_LOCAL=1` — or, for a chat endpoint of its own,
`OB1_CHAT_LOCAL=1` — needs no key and is probed too (SMD-2893). Note what leaves the host under this
shape: a capture's full text, for tagging — and only the captures the gate
lets through. Under the default policy the hosted chat endpoint is refused for
every thought until an `OB1_EGRESS_ALLOW` term names what may go (above); the
last line does that for thoughts carrying a `#public` marker, and the rest land
untagged with the reason recorded.

#### These two were chosen by measurement

`qwen3-embedding:4b` and `qwen2.5:7b` are not the smallest or most obvious picks —
they are what won a benchmark, and the embedding model won it on a real corpus
rather than a synthetic one. The harnesses are in [`evals/`](evals/README.md) so
you can re-run them when better models appear, or against your own notes.

The short version:

- **`qwen3-embedding:4b` needs its query instruction**, and the server sends it
  automatically. This is not a detail: prompted it scores 0.933 MRR, unprompted
  **0.860** — worse than a model a quarter its size. (Both figures are from the
  older 97-issue corpus; the prompted-vs-bare pair has not been re-measured on the
  rebuilt one, but the size of the gap is not in doubt.) The templates live in
  `db/config.mjs` keyed by model name, so changing model changes prompt, and
  preflight's existing model-change warning covers both.
- **`embeddinggemma`** ties the best retrieval MRR (0.975) on the synthetic set and
  is the only 768-dimension model to do so.
  `nomic-embed-text` — the obvious small default, and what this guide recommended
  first — placed 5th of 10. The gap is almost entirely on **long thoughts with the
  decision at the end**: change only the final sentence of a long note and
  `nomic-embed-text`'s vector barely moves (cosine 0.982), so the note becomes hard
  to find by its conclusion. `embeddinggemma` moves properly (0.816). This is a
  documented failure mode of embedding models generally, not a quirk of this
  benchmark — see [`evals/`](evals/README.md).
- **Ollama caps embeddings at 2048 tokens by default, and the knob is
  `num_batch`.** `bge-m3` and `snowflake-arctic-embed2` advertise 8192 and embed
  2048; `ollama show` reports the model's capability, not what you get. The cause is
  batch size, not context: llama.cpp needs an embedding to fit in one batch. So
  `num_ctx` does nothing — not as a request option, not in a Modelfile, not as
  `OLLAMA_CONTEXT_LENGTH` — but `num_batch` does. Bake it in so it applies to the
  OpenAI-compatible endpoint this server calls, which cannot pass request options:

  ```bash
  printf 'FROM bge-m3\nPARAMETER num_batch 8192\nPARAMETER num_ctx 8192\n' > Modelfile
  ollama create bge-m3-long -f Modelfile     # then set OB1_EMBEDDING_MODEL=bge-m3-long
  ```

  **The server now handles this for you**: a capture above `OB1_CHUNK_TOKENS` is
  split into overlapping windows, each embedded separately, so the whole note stays
  searchable regardless of the provider's batch. Unset, the rule follows the
  model's measured window: a 2048-token model windows everything over 1200 tokens
  at 1200, as before; `qwen3-embedding:4b`, which embeds far more than that whole,
  windows only captures over 4096 tokens — still at 1200 a window, because the
  whole vector was measured to hold to about that length and larger windows were
  measured to buy nothing (`evals/README.md`, SMD-1305). `preflight.ts` prints the
  rule and where it came from. Windows already written stay until an edit or a
  backfill re-embed pass ([change 50](changes/050-the-chunk-limit-follows-the-model-s-window.md)). Short thoughts are untouched. Raising `num_batch`
  is therefore optional — it lets each window be larger, nothing more; a model
  rebuilt that way has a new name, so set `OB1_CHUNK_TOKENS` for it.

  It also sidesteps the harder problem. Even with the batch raised, a single 8K-token
  embedding cannot surface its own final sentence: the model embeds all of it and the
  ending is diluted away, which is a property of the model and has no configuration
  fix. Chunking avoids it by never asking one vector to represent that much text.
- **Check the context window before anything else.** Every 512-token model tested
  scores 1/3 on long thoughts and every 2048+ model scores 2/3 or 3/3 — a hard cut,
  with no error when a thought is silently truncated. Use `ollama show <model>`,
  not the model card: Ollama serves `nomic-embed-text` at 2048, not the advertised
  8192.
- **`qwen2.5:7b`** was the only extraction model with no structural failures
  (45/48). `llama3.2` scored 42/48 and produced exactly the faults seen on real
  captures: a type outside the enum, and a capture with no topics at all.
- **Avoid reasoning models here.** `qwen3:4b` takes 17.8s per extraction against
  ~2s, because it emits thinking tokens first. This call runs on every capture.
- **Bigger barely helps extraction, and costs latency.** `qwen2.5:14b` scored
  identically to the 7B at 1.7× the time. `gpt-oss:20b` did score best (83/84 vs
  81/84) but takes ~6.7s per capture against ~1.2s, and still invented a person the
  7B did not. Worth it only if captures are batched.
- **Bigger is not possible for embeddings.** `qwen3-embedding:4b` emits 2560
  dimensions, above pgvector's HNSW limit of 2000 — the column works but no index
  can be built. The largest usable one, `qwen3-embedding:0.6b`, scored below
  `embeddinggemma` despite more parameters and 16× the context.
- **`qwen3.5:0.8b` is the fast option** — 0.56s per capture against 1.4s, zero
  structural failures, four points less accurate, and **1.0 GB**. Worth it if you
  capture often or are tight on memory. The rest of the `qwen3.5` ladder (2b, 4b,
  9b) all score below the default, and the 2b invents people.
- **`qwen2.5:7b` is the default, and is not the top scorer.** `qwen3.8:27b` is —
  the only model to reach a perfect 84/84, at 3.5s per capture and 18 GB. The
  default scores 81/84 at 1.4s and 4.7 GB with the same zero structural failures;
  the three-point gap is field-level accuracy, not invented people or empty topics.
  The asymmetry with the embedding default is deliberate: the embedding width is
  permanent and decides whether a thought can be found at all, while this model has
  no schema dependency and can be changed between two captures. Set
  `OB1_METADATA_MODEL=qwen3.8:27b` for the perfect score — nothing needs
  re-embedding when you change your mind, which is exactly why it is not the
  default. The supersession judge (`db/consolidate.ts`) is the harder task and
  has its own knob, `OB1_JUDGE_MODEL`, so it alone can run on the larger model
  while every capture's tagging stays on the default. Extraction has the mirror
  knob, `OB1_EXTRACT_ESCALATE_MODEL`: a call the default runs away on — one it
  cannot finish (`finish_reason: length`) — is remade once on the larger model
  with no penalty, rather than retried on the default under one. The 27B never
  looped on the thoughts the 7B could not finish, and a whole-pass 27B run was
  no faster than the 7B's (44–47 s a call against 33), so the escalation spends
  it only on the failures, not as the default. It loads the 27B beside the 4B
  embedder — 28 GB on the dogfood Mac, and with `OLLAMA_MAX_LOADED_MODELS=2` a
  capture mid-pass can evict one and pay its reload — so leave it unset on a box
  that cannot hold both. Reasoning is off by
  default: `think: false` is silently ignored on the OpenAI-compatible endpoint, so
  the server sends `reasoning_effort: "none"` — without it a thinking model
  multiplies capture latency with no warning.
- **Reasoning models are wrong for this, consistently.** `qwen3:4b` 17.8s,
  `deepseek-r1:8b` ~34s per capture against ~1.2s — and R1 also scored lower
  (78/84) with one unusable response. DeepSeek's and Kimi's flagship weights
  (404 GB and ~1T parameters) do not run on a workstation at all; Kimi has no
  smaller variant in Ollama.
- **The hosted defaults are unmeasured.** `openai/gpt-4o-mini` and
  `openai/text-embedding-3-small` are carried over from upstream and have not been
  benchmarked. `deepseek/deepseek-chat` via OpenRouter is a cheap, plausible
  alternative. The harnesses in [`evals/`](evals/README.md) work against any
  OpenAI-compatible endpoint — point them at OpenRouter with a key to settle it.
- **Extraction runs at `temperature: 0`.** It was previously unset, so it sampled
  at the provider default and the same note could gain or lose a field between
  captures. Override with `OB1_METADATA_TEMPERATURE` if you want variety.

If you use a weaker model anyway, the server copes: unknown `type` values are
normalised to a known alias or `observation`, with the original kept in `type_raw`
so drift stays visible rather than fragmenting your filters.

The metadata model is the safer of the two to change your mind about: it has no
schema dependency and no re-embed cost, so you can swap it whenever you like.

A same-width model from a *different family* is the nastiest case: the vectors are
numerically valid and semantically unrelated to what you already stored. Nothing
errors; retrieval just gets worse. Preflight warns when the configured model
differs from the recorded one.

### 2. Access keys and scopes

The endpoint is protected by keys you mint. Two things worth getting right at the
start, because the URLs end up pasted into client configs:

```bash
cd server-portable
bun keygen.ts --name laptop  --scope write   # captures and searches
bun keygen.ts --name chatgpt --scope read    # searches only
bun keygen.ts --name session-hook --scope capture   # captures only — for a hook
```

Each prints the key **once** plus a `name:scope:sha256` line for
`MCP_ACCESS_KEYS`. Store the hashes; the server only ever compares digests, so the
config is not itself a credential.

Prefer `--scope read` wherever a client only needs to search. A read-only key does
not get a permission error from `capture_thought` — the tool is never registered
for it, so it does not appear in `tools/list` at all.

The mirror image is `--scope capture`: `capture_thought`, `set_priority` and
`clear_priority` on a thought the key captured (SMD-3664), and the open-item
writers (`open_item`, `update_item`, `set_item_status`, `propose_item_close` and `decide_item_close`) on an item it opened (SMD-3665) — no search, no
update of a thought, no delete. It is the key for a session-end hook or an import
pipeline, a credential that sits in a config file on a machine you do not watch;
a leak of it can add a thought, state how much its own thoughts matter and keep
its own to-dos, and cannot read one
([`recipes/session-capture-hook`](recipes/session-capture-hook/)).

A fourth, `--scope forward`, calls no tool: every server refuses it as a
caller. It is for the MCP server's own use when it forwards a client's key to the
REST core, which reads it in a header of its own (`x-brain-forwarder`) and
records it as who carried the request (SMD-2284), continuing that request's
`traceparent` (SMD-2287). Alone in that header it asks one thing, whether
callers still stand (`POST /v1/callers/standing`, SMD-4493): whoever holds it
can learn of any key's digest whether that key is revoked or still listed, and
so test a guess at a key; and of any caller's name, whether an operator has
ordered that name's listen streams ended (`end_listen_streams`), and when.
Nothing more. Give it to no client.

Two more, `--scope run` and `--scope coordinate`, are no caller's either: they
are for the run path the coordinator's record draws
([`docs/brain-coordinator.md`](docs/brain-coordinator.md), SMD-3477). n8n
holds a run key per plugin. Alone, it grants nothing; with an open run's id,
it acts as that run's caller, held to the run's bound, and it fetches a run's
input (SMD-5501). The coordinator holds the coordinate key: it reports a
run's end with it, and will open the runs of declared tasks. The REST core
reads that one at the report of a run's end alone (SMD-5501), which the
coordinator's dispatch makes where `OB1_DISPATCH_KEY` is set (SMD-5504), and
every server refuses it as a caller's key. List a run key's line in
`MCP_ACCESS_KEYS` only for a plugin whose n8n workflows provisioning loads
([`plugins/README.md`](plugins/README.md), "Loading into n8n"), and a
coordinate line only with the dispatch key (`plugins/README.md` has the
steps, and `deploy/.env.example` the settings): a stack needs neither otherwise. A release from before these scopes
(before 2.4.0) fails its preflight on either line, and its `api` does not
start. So a rollback to one, or a brain still on one, would be down. Take the
lines out before rolling back.

That matters because the key can travel in the URL (`?key=…`). Claude Desktop's
custom connectors are URL-only, so Daemonic Brain keeps that form — but query
strings reach access logs, browser history and shell history. A read-only key limits what
a leak is worth. See [issue #216](https://github.com/NateBJones-Projects/OB1/issues/216).

#### Giving someone else access

Someone you share the brain with gets a key of their own, never a copy of
yours:

```bash
cd server-portable
bun keygen.ts --name household --scope read   # reads, changes nothing
```

Its line joins the others in `MCP_ACCESS_KEYS` in `deploy/.env` ("Configure"
below), and the `up` of "Bring it up" runs again so the servers read it: a
`restart` keeps the environment they started with. Their client connects to
`/mcp` with their key. Unless they use this machine, that is through a TLS
proxy or tunnel, as "Connect a client" says, since by default nothing outside
your machine can reach the stack. A key of their own records their writes as
theirs in the audit, and you can revoke it alone (`revoke_agent_key`, as
"Configure" says) without touching your own clients.

Classify it `agent` (`SELECT set_agent_kind('household', 'agent');`, as
"Configure" says), never `operator`. The operator kind is yours. Its writes
carry the highest trust, and it alone does the owner's acts, among them
force-releasing a claim, setting the priority weights or the work-claim cap,
resetting a capture stamp, and listing every key's logged searches.

Pick the scope knowing it is the whole of what they get:
- **`read`** reads everything the brain keeps but other keys' searches, and
  changes none of it: every thought and to-do, the claims and priorities, the
  records of every plugin named in `OB1_PLUGINS` (the meal plan, the calendar,
  the contacts), and, with `OB1_QUERY_LOG` on, the searches it made itself.
- **`capture`** adds thoughts, keeps its own to-dos and calls the plugins'
  capture operations, and cannot search or read what the brain holds.
- **`write`** does what your own write key does, update and delete included,
  but at its own kind's trust and without the operator's powers.

There is no narrower key: no scope for one plugin, one table or one person's
thoughts. Every key that may read sees every row, the logged searches aside
(SMD-5056), since a brain is one operator's (SMD-1716), and a plugin's
operations take these same scopes. That
is why meal-planning's household server, whose key could read the list and
tick items off and do nothing else, was not ported (SMD-2920). Someone who
should see only part of what you keep needs a brain of their own.

## Prerequisites

- podman or docker, with compose
- **Either** an [OpenRouter](https://openrouter.ai) API key with a few dollars of
  credit, **or** nothing at all if you use the `local-models` profile — in which
  case budget about 7 GB for the model downloads instead
- [Bun](https://bun.sh) 1.4+ to mint keys and run the tests

## Steps

### 1. Configure

```bash
cp deploy/.env.example deploy/.env
openssl rand -hex 24                                    # POSTGRES_PASSWORD
bun server-portable/keygen.ts --name laptop --scope write
bun server-portable/keygen.ts --name mcp-forwarder --scope forward   # the MCP server's own key
```

Put each `name:scope:sha256` line in `MCP_ACCESS_KEYS`, comma-separated, and
keep the laptop key somewhere safe — it is not recoverable. The forward key's raw
value goes in `OB1_FORWARDER_KEY`: the MCP server at `/mcp` calls the REST core
with it beside each client's key, and compose refuses the stack without it
(SMD-2287). It grants nothing as a caller.

The name becomes an agent on first use, with a stable id recorded against every
write (`thought_audit.canonical_agent_id`). The id survives rotating the key —
keep the name, change the digest — and renaming it — keep the digest, change the
name. To revoke a key without editing this file and restarting, take its digest
and run `SELECT revoke_agent_key('<digest>', 'why');` against the database; it
takes effect within a minute and the agent's history stays queryable.

Classify each key once — `SELECT set_agent_kind('laptop', 'operator');` —
as `operator` (a key you hold), `agent` (a key an agent holds) or `ingested`
(an importer copying external text). Every write through it is then audited
with that kind and with a trust ceiling the content cannot claim above
(`thought_audit.actor_kind` and `trust`; migration 046, SMD-1730). Until a
key is classified its rows say unknown, and preflight's `audit events` counts
them; `SELECT backfill_thought_audit_events();` fills the rows written before
the classification. A key can be classified before its first request.

An approval for the agent runner counts only from an operator-kind key
(SMD-5000). On a stack that is already running, one command makes such a key
(SMD-5658). It mints the key, adds its line to `MCP_ACCESS_KEYS` after a 0600
backup of the env file, recreates the api, checks `/v1/whoami` from inside the
api's container and classifies the key `operator`. If a step before the
classification fails or is interrupted, it puts the env file back (unless
another hand changed it meanwhile, which it says), recreates the api on it and
removes the key file; if whoami already reached the REST core, the name stays
registered, and it says to take another `--name` next time. A classification
that isn't read back is said, with the psql call to make. It writes the raw key
to `~/.config/open-brain/operator.key` (0600) and never prints it.
`scripts/agent-runner/approve.ts` reads the key from that file.

```bash
bun --no-env-file deploy/operator-key.ts --env-file deploy/.env --name maintainer \
  -- podman compose -f deploy/compose.yaml
```

Give it the stack's compose command after `--`, the one its `up` runs, with
the same files, profiles and project. It refuses a command whose `up` of the
api would recreate or create the api or any service the api depends on, as the
stack stands (compose's `--dry-run`, Docker Compose 2.17 or later), so the
recreate it makes changes the api's keys and nothing else. A file that changes
only other services (the proxy's `/api` route, say) passes, and that `up`
leaves those services as they are.

The shipped defaults are **local**: `qwen3-embedding:4b` at 1024 dimensions for
embeddings and `qwen2.5:7b` for metadata, both via Ollama, with no credential
needed. To use OpenRouter instead, set all four — `OB1_LLM_BASE_URL=https://openrouter.ai/api/v1`,
`OPENROUTER_API_KEY`, and both models — not the key alone: with the URL unset
the compose file points the server at the stack's own Ollama and the key is
sent there (`deploy/.env.example`, Option C). The models are changed as a pair,
since a local model name sent to a hosted endpoint 404s on every capture and
silently stores no topics, people or type; `scripts/check-consistency.ts`
fails on that combination in the defaults. To mix them on purpose — local
embeddings, hosted tagging — give the chat calls their own endpoint with
`OB1_CHAT_BASE_URL` and `OB1_CHAT_API_KEY`; see "Running the models locally"
below. Whichever you choose, say which endpoints are on this box
(`OB1_LLM_LOCAL=1`, `OB1_CHAT_LOCAL=1`): by default a thought's text never
reaches an endpoint that is not declared local — see "What may leave the box"
below.

### 2. Bring it up

```bash
# deploy/instance.ts check first (deploy/README.md, step 2): up runs only when it passes
bun --no-env-file deploy/instance.ts check -f deploy/compose.yaml &&
  podman compose -f deploy/compose.yaml up --build     # with a provider named in deploy/.env

# …or, for the fully local path:
bun --no-env-file deploy/instance.ts check -f deploy/compose.yaml --profile local-models &&
  podman compose -f deploy/compose.yaml --profile local-models up --build
```

The check refuses an `up` that would act on another brain. Every stack is the
compose project `open-brain` unless its env file names another, so a second
brain on the same machine (a test stack beside the one you use, say) needs a
`COMPOSE_PROJECT_NAME` of its own in its `deploy/.env`, and a `SERVER_PORT` of
its own while the first holds 8000. The check names whichever is missing.

Seven services in order (nine with `local-models`): Postgres with pgvector, a migration job that applies the
schema and exits, then the REST core, which builds the server image (internal unless
`deploy/compose.api-public.yaml` is named), the MCP server at `/mcp`, which hands every tool call to the REST
core, the operator GUI at `/dashboard`, which reads the brain through the REST core too, and the proxy in front of
them with the forwarder that publishes its port. The REST core runs `preflight.ts` before it
serves, so a misconfiguration crashloops rather than starting and failing on your
first capture. To run a *release* rather than a checkout build — the published
`ob1-server` and `ob1-migrate` images, Ollama pinned by digest — see
[`deploy/README.md`](deploy/README.md), "Pinning a release".

After a reboot, Docker brings the stack back by itself once its daemon starts
at boot. Podman does so only once its `podman-restart.service` is enabled,
which it was not on a podman machine measured here: see
[`deploy/README.md`](deploy/README.md), "After a reboot" (SMD-2760).

### 3. Verify

```bash
OB1_SMOKE_KEY=<your-raw-key> ./deploy/smoke.sh
```

### 4. Connect a client

```
http://127.0.0.1:8000/mcp?key=<your-raw-key>
```

From a client on this machine — Claude Code, at user scope so every project
sees it:

```bash
claude mcp add --transport http --scope user open-brain http://127.0.0.1:8000/mcp --header "x-brain-key: <your-raw-key>"
```

`/mcp` is the server's path on the stack's proxy. The bare root, which
answered until v2.0.0 for clients configured before the proxy, is the proxy's
404 since (SMD-2532); move those with `deploy/README.md`, "Moving a client to
/mcp".
`127.0.0.1` rather than `localhost`, since the port binds the IPv4 loopback
only. By default nothing outside your machine can reach it: the port in front
of the proxy is the one the stack publishes without its opt-in profiles (n8n's profile adds
one, also on loopback), and it binds `127.0.0.1`; the database and Ollama are not published at all (`deploy/README.md`, "What is reachable from where").
A claude.ai or Claude Desktop custom connector (Settings → Connectors → Add
custom connector) connects from Anthropic's side, not from your machine, so it
needs a TLS proxy or a tunnel in front. One on this host (caddy, cloudflared,
`tailscale funnel` — `tailscale serve` reaches your tailnet alone) dials
`127.0.0.1:8000` itself, and the loopback default serves it. Only a proxy on another machine needs `SERVER_BIND=0.0.0.0` in
`deploy/.env` — it opens the stack's one published port, in front of the proxy, to the
network, with the key in clear on every request until the proxy.

Whatever stands in front must carry an event stream without buffering it or
cutting it. The MCP server answers in event streams, and holds one open for
each connected client that asks for one, as Claude Code does, with a comment
written on it every 15 seconds (SMD-4347): the stream's end, when the MCP
server is stopped or replaced, is what has a client list its tools again.
Cloudflare's documentation says its quick tunnel does not carry event streams.
What was measured through one, with a probe client and not a real one: four
streams carried and read for under a minute each (SMD-4493); and one held 50
minutes and then ended, not by the server and for a cause not shown, where two
beside it, straight through the published port, lasted the hour (SMD-5202,
once). A named tunnel, Tailscale Funnel and a TLS proxy were not measured. A
client whose stream is cut opens it again and lists again, and Claude Code's
documentation has a client that reopens five times in an hour wait about six
hours for a new list, its calls going on meanwhile (`deploy/README.md`,
"What the servers log").

A write key sees every tool; a read key sees all but the ones that write. `capture_thought`,
`update_thought` and `delete_thought` are never registered for a read key, so
they do not appear in `tools/list` at all rather than failing when called.
Opening the connector URL in a browser shows `Method Not Allowed`: the endpoint
serves POST only, and that answer is expected. `capture_thought` returns the
new thought's id, which is what the other two take.

### 5. Open the dashboard

```
http://127.0.0.1:8000/dashboard
```

Sign in with a read or write key: the brain's counts and newest thoughts, every
thought a page at a time by its filters, search by meaning or by exact text,
what changed and who changed it, supersession proposals, settled parts, the
worker queue, the query log, its status (version, migrations, sizes, the workers' heartbeats),
any thought, and the pages of the plugins `OB1_PLUGINS` turns on.
A capture-only key is refused there, since it reads nothing. Behind a TLS proxy
or tunnel, set `OB1_PUBLIC_ORIGIN` in `deploy/.env` to the https origin first,
or the sign-in form is refused, the page naming the plain-HTTP address the
dashboard takes it from instead; once it is set, sign in there and not at
`127.0.0.1`, where the form is refused the same way, the page naming the origin. A stack configured
with the authorization server (`COMPOSE_PROFILES` naming `auth`) offers no key
sign-in: it signs the operator in through the authorization server, with the
password `provision.ts --init` wrote, `OB1_AUTH_OPERATOR_PASSWORD` in
`deploy/.env` (`dashboard/README.md`). On the brain's machine, its break-glass
port, `http://127.0.0.1:8001/dashboard/` (`BREAKGLASS_PORT`), takes an access key
whatever the authorization server's state, for when it is down — at that address,
not `localhost`, which it refuses.

### 6. Optional: workflows beside the brain (n8n)

For ingestion that runs on its own — a mailbox polled on a schedule, a
tracker synced — the `orchestration` profile runs n8n beside the stack
(`docs/orchestration-tool.md`). n8n reaches the brain through its REST
core, `http://api:8000` (SMD-2295), with no write key; a template's brain credential
is pinned to `api`, and provisioning refuses one pinned anywhere else. A
plugin's workflow, where provisioning loads one, calls the REST core's run
listener with its plugin's `run` key, in a credential pinned to
`run.ob1.internal` (SMD-5502). The profile's
import runner is the one part that writes brain tables, as the pipeline
does from a checkout, behind a key its allowlist bounds. Two kinds of template ship (SMD-2212):
- **An act tool:** `linear_file_issue` on `/mcp/ob1-act`. It loads when
  `N8N_LINEAR_API_KEY` is set.
- **The import template:** one instance per pipeline in
  `deploy/orchestration/pipelines.json`, run by the profile's import runner
  over `deploy/imports/<pipeline>/`. That file holds the four export importers
  (`grok`, `instagram`, `blogger`, `x-twitter`; SMD-2493), each run weekly
  and a no-op until an export is put in its folder. Classify the runner
  before the first export goes in (`deploy/imports/README.md` gives the
  command); the other
  import recipes add theirs as they convert.

Once, `--init` writes its secrets into `deploy/.env`. For the act tool, put a
Linear key with write access in `deploy/.env` as `N8N_LINEAR_API_KEY` (a key
of its own, not board-sync's) before provisioning, or provision again after.
A capture key is optional until a template captures into the brain; none
ships yet. It is made with `cd server-portable && bun keygen.ts --name n8n
--scope capture && cd ..`: the key goes in as `N8N_BRAIN_CAPTURE_KEY`, and
the line it prints is appended to `MCP_ACCESS_KEYS`, comma-separated. A
template sends it to the REST core, `http://api:8000`, as `x-brain-key`
(SMD-2295). Then:

```bash
bun deploy/orchestration/provision.ts --init
podman compose -f deploy/compose.yaml --profile orchestration up -d
bun deploy/orchestration/provision.ts
```

With `N8N_LINEAR_API_KEY` set, an AI client reaches the act tool at
`http://127.0.0.1:5678/mcp/ob1-act` (5678 is `N8N_PORT`'s default; any
template's endpoint is at `/mcp/<path>`), with the header
`x-n8n-key: <N8N_MCP_KEY>`. That endpoint carries workflow tools; the
brain's own tools stay on the connector above. `deploy/README.md`,
"Orchestration", has the keys, backups, the run-history window and upgrades.

The licences, as this project reads them (not legal advice): n8n is under its
Sustainable Use License, Daemonic Brain under Open Brain's FSL-1.1-MIT, so
running the profile means running two non-OSI licences side by side. Installing
a brain with the profile on a client's own infrastructure is inside both, since
n8n's FAQ permits consulting and installing on a client's server. Hosting the
profile for others is outside n8n's licence. A commercial product built on the
brain that competes with Open Brain is outside FSL-1.1-MIT.

## Expected outcome

`migrate` exits 0 having applied every migration under `db/migrations/`. `api`
logs `preflight OK` and `Started server`. `smoke.sh` reports every check passed
(`deploy/README.md` has the count, and the liveness-probe target for a platform
that can only GET). A client shows every tool in `server-portable/tools.json`
for a write key, the ones whose scope is `read` for a read key, and
`capture_thought`, the priority writers and the open-item writers for a capture key; smoke.sh's "tool surface matches the
manifest" holds a write key's list to that file.

## Where to run it for real

The same stack, on a host you keep: a VPS, a home server or a cloud VM runs
`deploy/compose.yaml` with its own `deploy/.env`, as above. It has no other
shape. The MCP server is a client of the REST core on the stack's internal
network and the proxy is the one way in, so neither a server container run
alone against a managed Postgres nor a single process can be the brain
(SMD-2282's decision 6, SMD-2288). As shipped the stack has no TLS and no
resource limits, and takes no backup until you set one up. For something
durable:

- **TLS:** a tunnel or proxy in front of the stack's one published port, as
  "Connect a client" above says. The `auth` profile's OAuth needs a name that
  stays put (`deploy/README.md`, "Authorization server").
- **A release, not a checkout build:** the published images, Ollama pinned by
  digest (`deploy/README.md`, "Pinning a release").
- **Several brains on one host:** one env file each (`deploy/README.md`, "One
  env file is one brain").
- **Backups:** `deploy/backup.sh` takes a checked dump nightly, keeps an
  encrypted copy in a bucket of yours off the machine, and warns when either
  goes stale (`deploy/README.md`, "Backups").
- **The rest:** limits and log shipping are yours (`deploy/README.md`, "What
  this does not cover").

## Two things this does not fix

**Auth is still a bearer key.** Scoped and hashed now, but a single secret per
client with no expiry and no per-user identity. Fine for a personal or small-team
brain; not an authorization model.

**By default every captured thought goes to OpenRouter** for embedding and
metadata extraction. The `local-models` profile above removes that entirely, which
closes the largest hole — but one shared table with no per-user isolation and a
bearer-key auth model remain, so this is still not an architecture for regulated
or patient-adjacent data, wherever you host it.

## Related

- `db/README.md` — the schema, migrations, and the runner
- `server-portable/README.md` — the server and the REST core, and their data layer
- `mcp-server/README.md` — the MCP server at `/mcp`, a client of the REST core
- `dashboard/README.md` — the operator GUI at `/dashboard`, a client of the REST core
- `evals/README.md` — how the local models were chosen, and how to re-run it
- `deploy/README.md` — the compose stack in detail
- `MAINTAINING.md` — the version scheme, cutting a release, CI and its checks
- `FORK.md` — the fork era: where Daemonic Brain came from
