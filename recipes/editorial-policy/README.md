# Editorial Policy + Weekly Auditor

![Community Contribution](https://img.shields.io/badge/OB1_COMMUNITY-Approved_Contribution-2ea44f?style=for-the-badge&logo=github)

**Created by [@HansBohlmann](https://github.com/HansBohlmann)**

> A 40-rule constitution that governs every synthesis prompt in your brain, plus a weekly auditor that enforces it. Synthesis stops drifting because drift becomes detectable.

## What It Is

Most Open Brain forks fix prompt drift in scattered prompt strings — when the morning briefing inflates a one-line task into a philosophical paragraph, you tweak the briefing's prompt; when the weekly summary smooths over contradictions, you tweak that one. The fixes don't compound, and the same failures keep reappearing under new names.

This recipe replaces that pattern with a single source of truth: a numbered editorial policy (R1.1, R3.5, R10.2, …) that every synthesis prompt cites at the top of its system message, plus a weekly auditor server that audits compliance and posts critical findings to Slack.

When synthesis drifts, you fix the policy, bump its version, and the rule propagates to every prompt that cites it. Trait-fix discipline you don't have to remember — the auditor remembers for you.

## Why It Matters

Three failure modes the policy + auditor pair catches that scattered prompt-tuning misses:

**Inflation.** A six-word reminder ("Rose's visa follow up is urgent") gets paraphrased into a theme + worth-revisiting reflection + philosophical "prompt for today" — four sections from one source. Without a policy, you keep rediscovering this. With R3.5 ("reminders and tasks stay literal") and R5.5 ("synthesis sections are optional"), the prompt that violates the rule is provably wrong, and the auditor flags it.

**Drift across syntheses.** Your morning briefing summarises yesterday's morning briefing summarises the briefing before. By week three, the brain is talking to itself, not about real captures. R2.2 forbids this; the auditor catches it.

**Smoothed contradictions.** Two captures from different days disagree on a fact (a date, a person's role, a project status). Without a policy, the synthesis layer picks a winner or splits the difference. R6 says surface, don't resolve — and the auditor records contradictions as findings instead of letting them get smoothed over.

## What's In This Recipe

- **`editorial-policy.md`** — the full 40-rule constitution. Copy to your `docs/editorial-policy.md`. Adapt the operator-specific rules (R1.1, R9.2, R9.3) to your name and timezone; keep everything else.
- **`auditor/index.ts`** — the auditor server (`bun recipes/editorial-policy/auditor/index.ts`) that runs weekly, reads recent thoughts, returns structured JSON findings, stores them as a thought of `kind: "audit_report"`, and posts to Slack on critical findings only. In Daemonic Brain it is a client of the brain's REST core (SMD-3320): it reads with `list_thoughts` and stores its report with `capture_thought`, under a brain access key of its own. The report is that key's thought, embedded and tagged like any capture, so a search finds it. It owns no tables and needs no schema.
- **`schedule.sql`** — a pg_cron entry to fire the auditor weekly, for a Postgres that has `pg_cron` and `pg_net`; an ordinary cron line does the same (Step 6).

## Prerequisites

- Working Daemonic Brain setup ([guide](../../docs/01-getting-started.md))
- [Bun](https://bun.sh) 1.4+ and a checkout of this repository — the auditor runs under Bun ([Run a Vendored Server](../../primitives/deploy-remote-mcp/) walks the same steps)
- The brain's REST core reachable from that machine at `/api`: `https://<brain-host>/api` through your TLS proxy, or `http://127.0.0.1:${SERVER_PORT:-8000}/api` on the brain's own machine. Either needs `deploy/compose.api-public.yaml` named on the stack's `up`, and on every later `up` of the proxy; without it `/api` is a 404 ([deploy/README.md](../../deploy/README.md), "The REST core and its opt-in `/api`").
- A write-scoped brain access key for the auditor (Step 3)
- A scheduler: cron on the machine that runs the auditor, or `pg_cron` + `pg_net` in your Postgres
- OpenRouter API key (the auditor uses `gpt-4o-mini` by default — swap to `claude-haiku-4-5` if you want stricter compliance reasoning)
- Slack workspace with a bot token (only required if you want critical findings posted automatically; otherwise the auditor still stores reports silently)

## Credential Tracker

Copy this block into a text editor and fill it in as you go.

```text
EDITORIAL POLICY + AUDITOR -- CREDENTIAL TRACKER
--------------------------------------

FROM YOUR DAEMONIC BRAIN SETUP
  Brain REST URL:            ____________  (BRAIN_URL — https://<brain-host>/api)

PROVIDER KEY (the auditor calls OpenRouter whatever models your brain runs)
  OpenRouter API key:        ____________  (OPENROUTER_API_KEY — your brain's own,
                                            if it runs hosted models; else a new one)

FROM YOUR SLACK CAPTURE APP (integrations/slack-capture; optional)
  Slack bot token:           ____________  (SLACK_BOT_TOKEN, xoxb-…)
  Slack capture channel ID:  ____________  (SLACK_CAPTURE_CHANNEL, C…)

GENERATED DURING SETUP
  Brain access key (Step 3): ____________  (BRAIN_KEY — write-scoped, the auditor's own)
  Its MCP_ACCESS_KEYS line:  ____________  (name:write:<hash>, in deploy/.env)
  Auditor endpoint key
    (keygen's 64 hex chars):  ____________
  Its AUDITOR_ACCESS_KEYS line: __________
  Optional digest channel ID
    (defaults to capture):    ____________

--------------------------------------
```

## Steps

### Step 1: Adopt the policy

Copy `editorial-policy.md` to your `docs/editorial-policy.md`. Open it and:

- Edit R1.1 to substitute your name (or leave it as "the operator" — works either way).
- Edit R9.3 to your local timezone.
- Read R10.1 and confirm you'll bump the version when you change the doc — this is the discipline the recipe rests on.

Commit the policy to your repo. Future prompt updates will reference its version number.

### Step 2: Update your existing synthesis prompts to cite the policy

Per R10.2, every synthesis prompt's system message must start with:

```
Follow Daemonic Brain Editorial Policy v{version}. Specific rules referenced below by number.
```

Update your `morning-briefing` and `weekly-summary` prompts to start that way and to cite specific rules where relevant. A minimal example:

```ts
const system = `Follow Daemonic Brain Editorial Policy v1.3.

You are the operator's morning briefing assistant.

Sections (ALL OPTIONAL — see R5.5):
*Action items:* — every captured task or reminder verbatim, one bullet each. (R3.5, R4.4)
*Themes:* — appears ONLY when ≥3 thoughts converge on the same subject. (R5.3)
*Worth revisiting:* — appears ONLY when an older thought genuinely deserves another look. (R3.5)
*One prompt for today:* — appears ONLY when a genuine open question emerges from the data. (R3.5, R5.5)

Hard rules:
- Tasks/reminders go in Action items VERBATIM. Never themes, prompts, or framing language. (R3.5)
- Empty sections are correct when the data is thin. Do not pad. (R5.1, R5.5)
- The input corpus already excludes fragments and previous synthesis outputs (R2.2).
`;
```

Without this step, the auditor has nothing to enforce — the rules need to be live in the prompts.

### Step 3: Give the auditor a brain key

The auditor reads the window with `list_thoughts` and stores its report with `capture_thought`, so its key needs both: `write`. With a `read` key the auditor runs only a `dry_run`, and refuses a real run before it asks the model; a `capture` key can't read the window, so the auditor refuses every run with one. On the machine that runs the brain, from its checkout, as [Getting Started](../../docs/01-getting-started.md) mints the stack's keys:

```bash
bun server-portable/keygen.ts --name auditor --scope write   # a name no key has had: a name twice stops the REST core
```

Keep the **key** for `BRAIN_KEY`. Add the **line** after a comma in `MCP_ACCESS_KEYS` in `deploy/.env`, then run the stack's `up -d` again, `compose.api-public.yaml` named with the rest: a `restart` keeps the old keys. Then mark the key an agent's, so the report's declared `agent` trust is recorded as the key's kind allows: `SELECT set_agent_kind('auditor', 'agent');` in the brain's database.

Keep one key for the auditor. Its reports are that key's own thoughts, and it finds its earlier reports among the key's newest thousand: a report another key writes with `kind: "audit_report"` is audited like any thought, never taken for a previous audit. A new key starts a new chain, and the old key's reports are then audited like any thought. A key that writes much else (the install's own key, say) can push its last report out of that read; the run's log says so, and the report says it starts a new chain. A last report older than a year is past the read too, and the next report says "First audit run".

**The brain's egress policy applies to the report's capture.** Under the default `deny`, with a model endpoint that isn't on the brain's machine, the report is stored without a vector or tags until a term lets the key's captures out: `OB1_EGRESS_ALLOW=actor:auditor` ([SETUP.md](../../SETUP.md)). The audit itself still succeeds. The auditor's own model call is outside the brain's gate: it sends the window's thoughts, up to 300 characters each, to OpenRouter. Don't run it on a brain whose thoughts must not leave it.

**The extractor reads the report too.** A report is tagged like any capture, and the brain may propose open items from its remediation lines, opened by the auditor's key, again each week while a finding persists. SMD-4933 will let a capture opt out of proposing items.

> **Upgrading from the shim-based auditor.**
> 1. Mint the brain key above, and turn `/api` on (Prerequisites).
> 2. Replace `SUPABASE_URL` with `BRAIN_URL` and `BRAIN_KEY` on the auditor's command, and run `(cd rest-client && bun install --frozen-lockfile)` once (Step 5). `compose.host-ports.yaml` is no longer needed for the auditor.
> 3. Drop what this recipe's old `schema.sql` added, from the brain's checkout: `podman compose -f deploy/compose.yaml exec -T postgres psql -U postgres openbrain -c 'DROP FUNCTION IF EXISTS public.get_recent_audit_reports(int); DROP INDEX IF EXISTS idx_thoughts_audit_report;'`
>
> Earlier reports carry `metadata.type = 'audit_report'` and are no longer read as previous audits. They are left out of the audit until `db/retag.ts` re-tags them, which replaces their `type` with the extractor's word.

### Step 4: Set the auditor's environment

These go on the `bun` command in Step 5:

```
BRAIN_URL=https://<brain-host>/api   # the brain's REST core
BRAIN_KEY=<the brain key from Step 3>
AUDITOR_ACCESS_KEYS=cron:write:<sha256-of-your-key>
SLACK_DIGEST_CHANNEL=<optional; defaults to SLACK_CAPTURE_CHANNEL>
POLICY_VERSION=1.3   # or whatever your editorial-policy.md says
AUDITOR_CORPUS_MAX=1000   # optional: the most thoughts one audit reads, the newest
```

A window holding more than `AUDITOR_CORPUS_MAX` thoughts is audited in part: its newest are read, and the report says from when (`audit_read_from`). The cap counts the thoughts audited; the read stops at 50,000 thoughts all the same, those it leaves out (fragments, digests, dossiers) included, and a report that kept none of them says so. The default is about what `gpt-4o-mini`'s context holds at 300 characters a thought; raise it only with a model that holds more.

`BRAIN_KEY` is the key the auditor calls the brain with; `AUDITOR_ACCESS_KEYS` guards the auditor's own endpoint, and is another key. It holds `name:scope:sha256` entries — the hash of a key you generate, never the key; mint one as [Run a Vendored Server, Step 3](../../primitives/deploy-remote-mcp/README.md#step-3-mint-an-access-key) shows. Give the schedule a `write` key: the audit stores a report. The older single `AUDITOR_ACCESS_KEY` still works, compared by digest.

### Step 5: Run the auditor

The auditor runs under [Bun](https://bun.sh) as a client of the brain's REST core: it imports the repository's REST client (`rest-client/`) and the access-key module from `../_shared/auth.ts` beside it, and is Bun-native — `process.env` for its environment, a default-exported `{ port, fetch }` that `bun` serves (FORK.md change 74; SMD-1799) — one HTTP process, as every server here is. From a checkout of this repository, install the REST client's packages once, then start it:

```bash
(cd rest-client && bun install --frozen-lockfile)
PORT=8787 OB1_LISTEN_HOST=127.0.0.1 \
BRAIN_URL='https://<brain-host>/api' \
BRAIN_KEY='<the brain key from Step 3>' \
AUDITOR_ACCESS_KEYS='cron:write:<sha256-of-your-key>' \
OPENROUTER_API_KEY='…' \
POLICY_VERSION='1.3' \
SLACK_BOT_TOKEN='xoxb-…' SLACK_CAPTURE_CHANNEL='C0…' \
bun --no-install recipes/editorial-policy/auditor/index.ts
```

`--no-install` makes a skipped install fail the start, naming the package, rather than have Bun fetch an unpinned one.

The two Slack variables are read only when a run posts (`post_to_slack: true` and a critical finding); a run without them fails on the post, so either set them or schedule with `post_to_slack: false`. The post comes before the store, so a store the brain refuses still pages a critical finding. A failed post is in the run's log and the answer, and the report is stored all the same.

A run that fails after the page pages again when you rerun it. A store the brain refused answers "the report was not stored". A store that got no answer (the brain away, the call timed out), a fault the brain answered (`STORE_UNAVAILABLE`, `FAILED`: it can come after the write), or an answer from something in front of the brain answers "may not have been stored", since the capture may have landed: look for it (`list_thoughts` with `actor` set to the auditor's key name) before a rerun stores a second.

`PORT` unset is 8000, which the compose stack publishes, so give it another. `integrations/test-auth.ts` starts it this way in CI, and `server-portable/test-rest-sql.ts` [34] drives an audit through the REST core against Postgres. Nothing else calls it, so it needs no public URL: the scheduler in Step 6 runs on the same machine and dials `127.0.0.1`, and `OB1_LISTEN_HOST=127.0.0.1` above keeps it listening there alone.

> **If you ran the auditor from Daemonic Brain 2.0.0 or earlier, rotate your database password.** Until SMD-3875 the auditor sent `SUPABASE_URL` to OpenRouter as its `HTTP-Referer` header on every audit. In Daemonic Brain that variable was the Postgres connection string, password included. OpenRouter reads that header as the app's site URL for its app attribution and public rankings, so it may have been stored and shown. The auditor now sends a fixed URL, as the atomizer recipe does.

### Step 6: Schedule the weekly run

A cron line on the machine that runs the auditor — Sunday 09:00 UTC, the auditor before the weekly summary so it has the full week to inspect:

```cron
0 9 * * 0  curl -sS -X POST "http://127.0.0.1:8787/?key=<YOUR-AUDITOR-KEY>" -H "Content-Type: application/json" -d '{"days":30,"post_to_slack":true,"dry_run":false,"prior_audit_count":4}'
```

The URL carries the key, the environment its hash. If your Postgres has `pg_cron` and `pg_net`, `schedule.sql` does the same from inside the database: replace `<YOUR-AUDITOR-URL>` with a URL the database can reach and `<YOUR-AUDITOR-KEY>` with the key, then run it with `psql`.

### Step 7: Smoke test

Fire a one-off dry run (no Slack post, no audit_report stored, the model asked all the same unless the window holds nothing to audit):

```bash
curl -sS -X POST "http://127.0.0.1:8787/?key=<YOUR-AUDITOR-KEY>" \
  -H "Content-Type: application/json" \
  -d '{"days": 30, "post_to_slack": false, "dry_run": true}'
```

You should see `"ok": true` with the run's counts, `finding_count` 0 on a young brain, and `stored_id` null. The findings themselves are in a real run's stored report. The auditor takes a `POST` only (a `GET` is a 405), and a body that is a JSON object or nothing: a body that doesn't parse, a key it doesn't know (`dryRun`), or a flag that isn't `true` or `false`, is a 400, so a typo in the body never runs a real audit.

## Expected Outcome

After the first scheduled run, you'll see:

1. A new thought with `metadata.kind = 'audit_report'`, written through the auditor's brain key, containing the structured findings. At most 40 are kept, the most severe first. A report whose metadata would pass the brain's 32 KiB limit drops its minor findings first, then moderate, then critical, and says how many in `findings_omitted`; its text lists them all.
2. If the run produced any `severity: critical` findings, a Slack post in your digest channel summarising them with rule citations like `R3.5`, `R6.1`. Otherwise Slack stays quiet — the report is still stored, you can read it later.
3. Each subsequent weekly audit references the prior one via `metadata.previous_audit_id`, forming a longitudinal chain (R8.3).

A typical critical finding looks like:

```
*:mag: Brain audit — 1 critical, 2 moderate, 0 minor*
• [R6.1] contradiction: Project X status — one capture says "shipped", a later one "blocked on legal"
_See audit_report for full findings._
```

A finding names the thoughts it is about by id, and only thoughts the audit read: an id the model made up, or a previous report's, is dropped, and a finding left with none is dropped with it.

## Troubleshooting

**Issue: Auditor returns 401 Unauthorized**

Solution: `AUDITOR_ACCESS_KEYS` isn't in the auditor's environment, or the `?key=…` in your cron line is not the key whose hash it holds (the URL carries the key, the environment its hash). Check the `bun` command and the cron URL. A 403 means the key's entry is `read`-scoped: a scheduled run stores a report, so it needs `write`; only a `dry_run` is allowed on `read`.

**Issue: The audit answers 500 with `BRAIN_KEY is read-scoped`**

Solution: `BRAIN_KEY` is a `read` key. It can list and dry-run, but storing the report is a capture, which needs a `write` key (Step 3). The auditor refuses the run before it asks the model or pages anyone. The other brain-side answers:

- `BRAIN_URL and BRAIN_KEY must be set`: the `bun` command lacks one of them.
- `BRAIN_URL is not a usable URL`: it has a query, a fragment or credentials in it, or no `http(s)://`; the answer doesn't repeat it.
- `whoami: the brain's REST core at BRAIN_URL (not shown) did not answer`: nothing answered at `BRAIN_URL`, or not in time. Check the stack is up and the URL's host and port from the auditor's machine. Any call can fail this way, and the answer names it first; when it was the store, the answer says the report "may not have been stored" (Step 5).
- `whoami: HTTP 404`: `/api` is off (name `compose.api-public.yaml` on the stack's `up`), or `BRAIN_URL`'s path is wrong: it ends in `/api` when it goes through the stack's proxy, and in nothing when it points straight at the REST core.
- `whoami: HTTP 401`: the brain doesn't know `BRAIN_KEY` yet: its line isn't in `MCP_ACCESS_KEYS`, or the stack wasn't brought `up -d` again after it was added.
- `BRAIN_KEY is capture-scoped`: a `capture` key can't read the window; give the auditor a `write` key.
- A 400 `days must be a number of days`: the schedule's `days` is 0, negative or past 365000. A 400 `the body must be a JSON object`, `the body takes days, post_to_slack, dry_run, prior_audit_count; not …` or `… must be true or false`: the schedule's body doesn't parse, holds a key it doesn't take (a misspelling, `dryRun`), or quotes a flag (`"false"`).
- `audit_report capture: HTTP 503 EMBEDDING_PROVIDER_ERROR (…): the report was not stored`: the brain's embedding provider refused the capture's embedding, and the brain refuses every capture until that is fixed; the reason in brackets says what (`provider_key`: its key). Fix the brain's `OB1_LLM_BASE_URL` provider, then rerun. A critical finding was paged first, each run. (A provider that doesn't answer refuses nothing: the report is stored without a vector, as Step 3 says of the egress policy.)
- `audit_report capture: HTTP 503 STORE_UNAVAILABLE: the report may not have been stored`: the brain faulted during the store, its database away, say, and the store may have landed before the fault. Look for the report as Step 5 says before a rerun.
- `audit_report capture: HTTP 502 …`, `HTTP 504 …` or `HTTP 201: the report may not have been stored`: something in front of the brain (the proxy, a tunnel) answered for it, or an answer came without the report's id, so the store may have landed. Look for the report as Step 5 says before a rerun.

**Issue: Auditor runs but finds nothing useful**

Solution: with fewer than ~30 captured thoughts, the auditor has little to work with. Run for 2–3 weeks of real captures before tuning. If the brain has volume but findings are still empty, your synthesis prompts probably aren't citing the policy yet — the auditor only flags rule violations, so it needs the rules to be live.

**Issue: Auditor cries wolf — too many "critical" findings**

Solution: the default model is `gpt-4o-mini`. Switch to a stricter reasoner like `claude-haiku-4-5` in `auditor/index.ts` (search for `model:` in the OpenRouter call). Also tighten R5 rules — the auditor inherits the policy's notion of severity, so if your policy is permissive, findings will be too.

**Issue: I don't want a Slack post, just the stored report**

Solution: set `post_to_slack: false` in the schedule's body, in Step 6's cron line or `schedule.sql`. The audit_report still gets stored.

**Issue: I want the audit history queryable from MCP**

Solution: the reports are thoughts. `list_thoughts` with `actor` set to the auditor's key name lists them newest first, and `search_thoughts` with `filter: {"kind": "audit_report"}` finds them by meaning once they are embedded: a report stored without a vector, under the egress policy in Step 3, is listed but not searched. `fetch` returns a report's structured findings.

## Customisation Notes

- **Severity calibration.** The default rubric is calibrated for low-noise: only ACTIVELY wrong information that the operator would act on this week is critical. Stale dates and historical context are never critical. Adjust the rubric in `buildSystemPrompt` to your taste, but be wary of relaxing it — a noisy auditor gets ignored within two weeks.
- **Audit window.** Defaults to 30 days. Shorten to 7 if you want a tighter weekly view; lengthen to 180 for a quarterly deep-pass.
- **Excluded types.** The auditor excludes its own reports (R8.3 chain: `kind: "audit_report"` written through its brain key, or `type: audit_report` from before the port), and thoughts whose `type` or `type_raw` is `connection_digest`, `fragment` or `dossier`. It deliberately INCLUDES `morning_briefing` and `weekly_summary` because drift in synthesis outputs is exactly what the auditor watches for. Don't add briefings to the excluded set.
- **Multiple operators.** This policy assumes one human operator (R1.1). If you need a multi-user variant, the rules around voice (R9.2) and provenance (R7) need significant rework — that's a different recipe.

## Why a Recipe, Not a Skill or Extension

This is a *recipe* because it combines three things — a policy doc, a server, and its schedule — that only deliver value together. The policy without the auditor is documentation that drifts. The auditor without the policy is a function with nothing to check. Ship them together or skip them both.
