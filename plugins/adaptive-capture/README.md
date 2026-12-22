# Adaptive Capture Plugin

![Community Contribution](https://img.shields.io/badge/OB1_COMMUNITY-Approved_Contribution-2ea44f?style=for-the-badge&logo=github)

**Created by [@mjh756](https://github.com/mjh756)** as the Adaptive Capture Classification recipe, a library with tables of its own; a plugin of the brain's since SMD-3320.

## What it does

The brain's capture classifies a text once and moves on: nothing tells it when it got the type wrong. This plugin puts a learning loop in front of the capture. The brain's model classifies the text and says how confident it is, a threshold each type has learnt decides whether the capture is filed at once or the person is asked first, and each answer the person gives moves that type's threshold. Over time the types the model gets right for you are filed without asking.

1. **classify** a text. The model proposes:
   - a type, one of `idea`, `task`, `person_note`, `reference`, `decision`, `lesson`, `meeting` and `journal`;
   - a 3-to-7-word title;
   - up to three tags;
   - a project named in the context you give;
   - a due date when the text states one;
   - its confidence out of 10.

   Below 9 the model is asked again, and when its two answers' types differ the confidence is multiplied by 0.6. If the confidence, divided by 10, reaches the type's threshold (0.75 until the type has a history), the answer says `auto_classify: true`. Nothing is captured yet.
2. **complete** the outcome with the person's verdict. If they accepted it, the text is captured through the brain's core as your key. Either way the type's threshold then moves 0.02: down when accepted, so it auto-classifies sooner, and up when declined. It stays within 0.50 to 0.95. Your client completes an `auto_classify` outcome as accepted at once, and asks the person about any other.

Three operations, each an MCP tool on the brain's own connector and a route on the REST core (`/api/v1/…` through the proxy, with `compose.api-public.yaml`):

| Tool | Route | Scope | What it does |
| --- | --- | --- | --- |
| `adaptive_capture_classify` | `POST /v1/plugins/adaptive-capture/classify` | capture | Classify a text and record the outcome; says whether to file it at once |
| `adaptive_capture_complete` | `POST /v1/plugins/adaptive-capture/outcomes/{outcome_id}/complete` | write | Record the verdict: capture the text if accepted, and move the type's threshold |
| `adaptive_capture_thresholds` | `GET /v1/plugins/adaptive-capture/thresholds` | read | Each type's threshold, how many completions moved it, and its outcomes |

**What a capture carries.** The text as sent, with `source: adaptive-capture`. The classification goes in up to six metadata keys: `classified_type`, `title` and `confidence`, and `tags` (comma-separated), `project` and `due_date` when the model gave them. A text the brain already holds is a re-capture of that thought, which merges these keys as any re-capture merges a capture's metadata (for a capture-only key, under the core's rules for one). The thought's own `type`, `topics` and `people` stay the core's extractor's, as on any capture: the core refuses a caller's `type`. The plugin's `correction` input records the type the person said it should be, but the capture keeps the classifier's type, as the recipe did.

**An outcome is its classifier's.** Only the key that classified it may complete it, matched by name and, when both calls know it, by its agent id, so a key minted later under a retired name takes over none of its outcomes and a registry away at either call strands none; any other is told there is none (`NO_SUCH_OUTCOME`). An outcome is completed once: completing it again answers what the first completion did (`already: true`), with the type's threshold as it stands now. A completion takes the outcome first, for 300 s: another completion of it meanwhile, accept or decline, is `OUTCOME_BUSY` (409), and runs nothing, so it can ask again once the first has answered. A key that can read also sends the outcome's own random `client_key` with its capture, so a completion retried after its capture landed (its answer lost) captures one thought; the core takes no `client_key` from a capture-only key, whose retry is folded into the same thought by the text's fingerprint all the same. The 300 s is not renewed: a capture that outlasts it (a raised `OB1_LLM_TIMEOUT`, a long wait for a model slot) can lose the outcome to a later completion, and is then answered `OUTCOME_TAKEN` (409) with the `thought_id` it captured, the outcome recorded as that later completion says; if that completion recorded the same thought, the answer is the outcome's, `already`. A completion that fails gives the outcome back, so the same call may run again.

**Two rare cases are left as they are.** A completion whose capture landed and whose last step then failed (a database fault) answers a 500 and gives the outcome back with its thought unrecorded: the same verdict again records it, the capture folding into that thought, but a decline then would leave the thought standing. And a capture that outlasts the lease while a later completion takes the outcome and then gives it back (its own capture refused) is answered `OUTCOME_TAKEN` though the outcome is open again: completing it again records it.

**The text is kept until completion.** An outcome holds its text so `complete` can capture it, and drops it when completed. An outcome never completed keeps its text in the plugin's table.

**What moves a threshold.** Each completion of an outcome the classifier chose moves its type's threshold, accepted or declined, as the recipe did: an auto-classified outcome a client completes as accepted without asking the person lowers it too ("nudged down when the user silently accepts"), so a client that never asks drives that type toward 0.50. An outcome whose type the caller named (`hint_type`) moves nothing: the classifier chose nothing. An accept with a `correction` captures the classifier's type and counts as an accept; to record that the classifier was wrong, decline it (nothing is captured) and capture the text as you would any.

**Thresholds are the brain's.** Every key's verdicts move the same per-type thresholds, and `thresholds` counts every key's outcomes. That includes a capture-only key's classifications: `classify` answers it the type's threshold (any type's, with `hint_type`). Completing needs a write key (SMD-5498): `complete`'s capture sends the outcome's own key, so a retried completion captures one thought, and a capture-scope call may not send one. As an outcome is its classifier's, a capture-only key's outcomes stay uncompleted. A capture key that leaked could push every type to 0.95, so every capture asks the person, or to 0.50; give the plugin's operations to keys you would trust with that.

### What the recipe did that the plugin does not

- **No model of your own, and no A/B comparison.** The recipe called OpenRouter with a model each call chose (`openai/gpt-4o-mini` by default), and documented comparing two models head to head. The plugin asks the brain's classifier model (`OB1_METADATA_MODEL`) through `ctx.model.chat`. The egress gate judges each call, and `OB1_LLM_TIMEOUT` bounds it. With one model there is nothing to compare, so the `ab_comparisons` table goes (the maintainer's call, 2026-12-01).
- **No spell-correction tables.** The recipe's README described a word-correction layer over a `correction_learnings` table that its code never used. The table goes.
- **The text is captured, not the title.** The recipe captured the classifier's title as the thought's text, so the words the person wrote were lost. The plugin captures the text and keeps the title in metadata.
- **No `type` on the thought.** The recipe wrote its type into the thought's `metadata.type`. The core owns that key, so the plugin writes `classified_type`.
- **A secret is refused before the model sees it.** A text or context holding what looks like a national id, a card or account number, a key, a token or a password is refused `RESTRICTED_CONTENT` (422). The check uses the brain's own sensitivity patterns (`restrictedIn`).
- **A forgotten text is not caught before the model.** `classify` asks the model before anything is captured, and a plugin has no way to ask whether the brain was told to forget a text: the core's capture refuses one only at `complete`, after the classification call has sent it (SMD-4782).
- **Untrusted text is wrapped.** The text and the context reach the model inside `<capture>` and `<context>` tags it is told to treat as data, each tag inside them defanged.

## Prerequisites

- A working brain stack (`deploy/compose.yaml`), its chat endpoint answering (`OB1_LLM_BASE_URL`, `OB1_METADATA_MODEL`).
- A key with write scope, to classify and complete. `bun keygen.ts --name me --scope write` in `server-portable/` prints the key and a line to add to `MCP_ACCESS_KEYS` in `deploy/.env` ([SETUP.md](../../SETUP.md) has the rest). A capture key classifies but cannot complete; a read key sees the thresholds alone.

## Turn it on

1. **Turn the plugin on.** Add it to `deploy/.env`, with the secret each plugin's login role's password is derived from. If `OB1_PLUGIN_DB_PASSWORD` is already set for another plugin, keep it: one secret serves them all. Names in `OB1_PLUGINS` are comma-separated.

   ```
   OB1_PLUGINS=adaptive-capture
   OB1_PLUGIN_DB_PASSWORD=<openssl rand -hex 32>
   ```

   The egress policy decides whether the text may leave for a chat endpoint that is not local. Under the default (`deny`), only `OB1_EGRESS_ALLOW=plugin:adaptive-capture` lets the plugin's classification calls out; the caller's `actor:` term does not. The capture `complete` makes is the calling key's own, so its embedding and extraction need a term for that key, `actor:<key name>`, or the thought lands without a vector and the brain's search will not find it. Add both beside any terms already there ([deploy/.env.example](../../deploy/.env.example), "What may leave the box").
2. **Recreate the services so they read it.** From `deploy/`, run `docker compose up -d migrate api mcp`, with the stack's other `-f` files. The migrator makes:
   - the plugin's role and its schema;
   - its login role, `ob1_plugins_adaptive_capture`;
   - its tables, from `001_adaptive_capture.sql`.
3. **Check it.** At the top of the REST core's log (`docker compose logs api`), preflight's `plugin tables` row says the role, schema and migration are in place. Then classify a text:

   ```bash
   curl -X POST "https://<your brain's host>/api/v1/plugins/adaptive-capture/classify" \
     -H "Content-Type: application/json" -H "x-brain-key: <your key>" \
     -d '{"text": "need to follow up with Sarah re the proposal by Friday", "user_context": "Active projects: client pitch, Q2 planning. Team: Sarah, James."}'
   ```

   The REST core is reached at `/api` only with `deploy/compose.api-public.yaml` among the stack's `-f` files and the proxy brought up with it; without it, call the `adaptive_capture_classify` and `adaptive_capture_complete` tools on the brain's MCP connector instead.

   ✅ **Done when** the answer holds an `outcome_id`, a `classified` object and `auto_classify`. Complete it:

   ```bash
   curl -X POST "https://<your brain's host>/api/v1/plugins/adaptive-capture/outcomes/<outcome_id>/complete" \
     -H "Content-Type: application/json" -H "x-brain-key: <your key>" -d '{"accepted": true}'
   ```

   ✅ **Done when** the answer's `thought_id` is a thought the brain's search finds, and `threshold` is 0.73 for that type.

## Moving from the recipe

The recipe's tables lived in the brain's `public` schema. Neither dogfood brain had them, and the plugin does not read them. A brain that has them can copy its learnt thresholds into the plugin's table as a superuser (from `deploy/`: `docker compose exec -T postgres psql -U postgres -d openbrain`), then drop the four recipe tables when it no longer wants them:

```sql
INSERT INTO plugin_adaptive_capture.capture_thresholds (item_type, threshold, sample_count, updated_at)
SELECT item_type, round(LEAST(0.95, GREATEST(0.5, threshold))::numeric, 2)::float8, coalesce(sample_count, 0), updated_at
  FROM public.capture_thresholds
ON CONFLICT (item_type) DO NOTHING;
```

The recipe's `classification_outcomes` rows hold no text, so none can be completed. Leave them behind.

## Troubleshooting

**`CLASSIFY_REFUSED` (422)**
The egress gate held the call. Under `deny`, add `plugin:adaptive-capture` to `OB1_EGRESS_ALLOW`, and recreate `api` and `mcp`. Under `allow`, a deny term on the key (`actor:`), the plugin (`plugin:`) or a marker held it.

**`CLASSIFY_FAILED` (422)**
The model answered but not with a JSON object (`refused: NOT_JSON`: a local model that ignores the JSON format, or one cut off at 400 tokens) or refused the call (`PROVIDER_REFUSED`); `detail` says which.

**`RESTRICTED_CONTENT` (422)**
The text or context looks like it holds a secret (`pattern` names the first rule found); nothing was sent to the model.

**`OUTCOME_BUSY` (409)**
Another completion of the outcome is running: ask again once it has answered. After a server stopped mid-completion it lasts up to 300 s.

**`OUTCOME_TAKEN` (409)**
This completion's capture outlasted the 300 s lease and another completion took the outcome; `thought_id` is the thought captured here, which the outcome does not record.

**`CORE_REFUSED` (503 or 422)**
The core refused the capture (`refused` names its code); the outcome is open again, its text kept. A 503 is worth retrying.

**`BAD_TEXT` (400)**
The text or context holds a NUL character.

**`PROVIDER_UNAVAILABLE` (503)**
The brain's chat endpoint did not answer. The same call may succeed once it does; preflight's provider rows say what it found.

**`NO_SUCH_OUTCOME` (404) for an outcome you were given**
It was classified under another key: complete it with the key that classified it.
