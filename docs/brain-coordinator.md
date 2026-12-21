# One coordinator per brain runs every task, and n8n defines the extensions' workflows (SMD-3215)

An architecture decision record. **Accepted by the maintainer on 2026-10-28.** The direction was decided on 2026-10-27, in two steps:

- **Two kinds of coordinator** (from SMD-3379's design). A dedicated coordinator for each brain runs that brain's own tasks. A coordinator for the federated case, shared by the brains on one host or in one federation, holds what no single brain can see, first of all SMD-3379's model-slot service.
- **Every plugin and extension becomes an implementation the coordinator runs, interactive tools included.** n8n (the `orchestration` profile, `orchestration-tool.md`) is where each workflow is defined, and the integration point with services outside the brain.

The decision table marks which rows are that direction, which the maintainer decided on their own (the open questions, answered on 2026-10-27 and 2026-10-28), and which were this record's proposals, accepted with it. Step 1 of "Order" is built (SMD-3476: the stack's `coordinator` service), and so are the per-plugin login roles (SMD-2756, see "Data"). Runs (step 2, SMD-3477) and every step after them are not built yet, but for step 2's two scopes (SMD-5499); "Order" lists the steps. A measurement made before step 2 (2026-12-18, SMD-5496) found that row 14 did not hold as the run path was first drawn. The maintainer decided the same day that a run's input goes by reference (row 15), and on 2026-12-21 made the choices that come with it (SMD-5535; "Open questions, answered", 9). The run path below is drawn to both. Where it says more than they decide, it says "proposed".

## Terms

- **Core pass:** a task of the brain's own on Postgres: the sleep scheduler's passes, the extract and consolidate followers, board-sync.
- **Plugin operation:** an operation a plugin's manifest declares, served as a REST route and an MCP tool (SMD-2310).
- **Plugin task:** a workflow a manifest declares to run on a trigger rather than on a call.
- **Run:** one execution of a plugin operation, a plugin webhook or a plugin task as an n8n workflow. Each run has a row in the brain's Postgres, an unguessable id, a caller, a scope, a class and a deadline. (Amended 2026-12-21 with row 15: a run is one call of its declaration, carried out by one or more executions, since a retry is a new execution under the same run.)
- **Execution:** one POST to a workflow's trigger, and the n8n execution it starts. Its timeout is n8n's "execution timeout".
- **Retry:** the coordinator's, a new execution of the same run ("Failure and limits"). A caller that calls again opens a new run, which this record calls "retryable"; a node's own retry inside n8n is `retryOnFail` (rule 6).
- **Class:** `live` or `background`, SMD-3379's two classes for model slots. A run takes its root's class: an operation a client calls is `live`; a webhook's or a task's run, and every run it calls, is `background` (SMD-3379 counts ingested writes as background).
- **Declaration:** what a run runs for, as its manifest declares it: an operation, a hook or a task. Each declares the calls its runs may make.
- **Child run:** a run opened when a run calls another plugin's operation that is itself a workflow (see "Chained runs").
- **Data operation:** an operation a manifest declares for its own runs alone, with a `ctx.db` handler and a scope (`read` or `write`), never listed as a tool.
- **Handle:** a secret the REST core makes for one execution of a run. The workflow's first node spends it to fetch the run's input (row 15). A handle is live until that fetch spends it; "spent" and "stale" in this record are the same.
- **Hold grace:** how long the coordinator holds a run's place in its caps after n8n's execution timeout ("Failure and limits"). n8n's own stop grace, the time compose gives it to stop, is another thing.

## Why

**The brain's own tasks** each answer the same questions their own way (SMD-3215's Problem):
- **Start and restart.** Each follower is a compose service. SMD-3214 closed the reboot gap: `db/supervise.ts` runs each follower as a child process and starts it again.
- **Mutual exclusion.** `sleep` and the `workers` profile must not run together, enforced by a refusal and the docs.
- **Status.** One heartbeat row per worker, read separately by preflight, the keyed `/health` and `brain_info`.
- **Yield.** Each task yields only to its own brain's traffic. Nothing weighs one brain against another on a shared model server (SMD-3034). SMD-3379's design answers this with a slot service, which the maintainer placed in the federated coordinator.
- **Scheduling.** board-sync's interval, sleep's work period and n8n's schedules are three separate clocks.

**The extensions** sit where SMD-2308 left them, with three gaps:
- **Plugins were decided as the destination** (`operator-surface-tiers.md` decisions 9–12): a plugin's operations join the brain's contract, and the brain's servers serve them behind the brain's keys. The mechanism is built (SMD-2310), and the example and the six extensions use it (SMD-2311). No consolidation worker runs on the SQL shim (retired with SMD-3216): the entity-extraction worker retired, and `bio` and `metadata-norm` became `db/bio-profile.ts` and `db/metadata-norm.ts` as stopgaps (SMD-3319).
- **A plugin runs inside the brain's servers**, so it must be curated, and its SQL needs a role boundary that one plugin cannot step out of (SMD-2756).
- **A plugin has no way out of the brain.** Check 31 refuses `fetch` in plugin code, so anything that reaches an outside service has no home. n8n was chosen as Daemonic Brain's integration point for exactly that (SMD-1863), but `orchestration-tool.md`'s decision 7 kept it away from the brain's own tools.

The direction joins the two. One runtime runs every task a brain has, whether a pass, a schedule, a webhook or a tool call: the coordinator admits, schedules and records each one. n8n defines extension workflows and reaches outside services.

## The decision

| # | Decision | Status | Instead of |
| --- | --- | --- | --- |
| 1 | **A coordinator per brain**, a service in that brain's stack, runs every task the brain has. | Direction (2026-10-27) | Each task as its own service with its own rules |
| 2 | **A federated coordinator** on the host, on no brain's network, reached through the host alias as the model servers are. It holds SMD-3379's slot service. A brain's sleep reaches it through the brain's own coordinator, and so does every model call the brain makes, live ones included: only the coordinator holds the brain's key (decided 2026-11-10, over each process dialling it). | Direction (2026-10-27); the slot broker built (SMD-3379 PR 3a, `deploy/federated/`), the coordinator's relay for its passes (PR 3b-1) and for the api, over the brain's network with `OB1_SLOT_RELAY_KEY` (PR 3b-2) | A broker per brain; a proxy in front of the model server |
| 3 | **Every plugin operation, interactive ones included, every plugin webhook and every plugin task is an implementation the coordinator runs.** n8n defines the workflow and is its one integration point with outside services. | Direction (2026-10-27) | Handlers in the REST core's process (SMD-2310 as built) |
| 4 | **The plugin manifest stays the contract.** Operations (schemas, scopes, REST route, MCP tool), tables, GUI pages and hooks are declared as today. An operation names its implementation: a workflow, or a handler, which a port may ship first and swap for a workflow later. The tool, its schemas and its scope do not change with the implementation. A workflow operation may answer two refusals a handler never does (see "Failure and limits"). | Accepted (2026-10-28); the interim handler decided 2026-10-27 | The workflow as the contract; a second MCP server for extension tools |
| 5 | **n8n's engine runs the workflow; the coordinator never interprets it.** The coordinator admits a run, gives it a deadline, starts it through the workflow's Webhook trigger, waits for the last node's answer and records the run. | Accepted (2026-10-28): follows from n8n's workflow JSON running only on n8n's engine | An OB1 engine for n8n's format |
| 6 | **A run carries its caller, and n8n holds no caller's credential.** The REST core opens each run. n8n calls the brain with a standing `run` key, which grants nothing alone, plus the run's id. The REST core resolves the id to the run's caller, bounded by the caller's scope and the operation's, by the calls its declaration lists, and by the deadline, and refuses it once the caller is revoked. The fetch of the run's own input (row 15) is the one call no declaration lists. | Accepted (2026-10-28); the fetch with row 15 (2026-12-18); the `run` key one per plugin, 2026-12-21 | n8n's one standing key for every caller (`orchestration-tool.md` decision 7's objection); a bearer token per run passed through n8n as data |
| 7 | **A plugin workflow reaches two things only:** the REST core, with the `run` key, and outside services through credentials pinned to their hosts. (n8n's own templates keep what they reach today: the REST core with a capture key, the import runner, and Linear for the act tool.) It never reaches Postgres or a model provider. A workflow's model call is a REST-core operation, so the egress gate and SMD-3379's slot hook see it. A lint holds this for plugin workflows (check 31); the network does not, since n8n shares `egress` with the model servers. | Accepted (2026-10-28) | n8n's own AI nodes on brain content |
| 8 | **Extension data stays in plugin tables in the brain's Postgres**, behind data operations only a run of that plugin may call. | Accepted (2026-10-28) | Tables in n8n's store; n8n given a database connection |
| 9 | **Core passes stay native engines on Postgres**: extract, consolidate, the re-derive sweep, board-sync, and the HNSW heal once built (SMD-2918). The coordinator runs them as child processes, as `db/supervise.ts` does today. | Decided (maintainer, 2026-10-27) | Core passes as n8n workflows |
| 10 | **The coordinator is one process running each core pass as a child** (SMD-3215's option a), grown from `db/supervise.ts`. Each child runs as its own user with only its own settings. | Accepted (2026-10-28) | Option b, starting and stopping containers, which needs the container runtime's socket (root on the host); option c, growing `db/sleep.ts`; option d, a status view only |
| 11 | **n8n is part of every brain**, as the coordinator is: both are default services of the compose stack, not a profile. | Decided (maintainer, 2026-10-28) | n8n only in a brain that enables a plugin with a workflow; n8n as the opt-in `orchestration` profile |
| 12 | **The brain keeps the inbound endpoint for webhooks.** The plugin's hook handler verifies the sender at `/hooks/<plugin>/<name>` as today, then opens a run. n8n gets no public route. | Accepted (2026-10-28) | n8n's own Webhook triggers published through the proxy |
| 13 | **One status surface for the brain's tasks:** the coordinator's view, built from the core passes' heartbeat rows and the runs' rows, read by preflight, `brain_info` and a GUI page. n8n's own templates keep their history in n8n. | Accepted (2026-10-28) | n8n's run history; a separate surface per task |
| 14 | **No brain content is saved in n8n.** A plugin workflow saves neither its successful nor its failed runs. Content passes through n8n's memory for a run's life. | Decided (maintainer, 2026-10-28). Measured 2026-12-18: it did not hold as the run path was first drawn, since n8n wrote the trigger's request into its store. With row 15 it held for JSON that nodes carried, given progress saving off and each HTTP Request node told how to read its response: the lint's rules 1 and 2 ("What n8n runs with") | n8n's 24-hour window for plugin runs |
| 15 | **A run's input goes by reference.** The REST core keeps it, and the trigger gets a handle alone. The workflow's first node fetches the input with its plugin's `run` key and the handle. The answer carries the input and the run's id, and the handle is then spent. A retry is a new execution with a handle of its own. | Decided (maintainer, 2026-12-18); the handle, where the input is kept and the lint's rules, 2026-12-21 (SMD-5535) | The input in the trigger's request (row 14 did not hold, measured); the run's id as the handle, fetched as often as the run is open |

## The shape

### An interactive tool call

Take `add_contact`, professional-crm's operation (a plugin since SMD-2311), once it is a workflow:

1. The client calls the tool on the brain's MCP server. The MCP server forwards it to the REST core as it forwards any plugin operation (`POST /v1/plugins/professional-crm/contacts`), with the client's key or exchanged token (`operator-surface-tiers.md`, "Identity").
2. The REST core checks the caller, the scope and the input against the manifest, as it does today. The operation's implementation is a workflow, so it opens a run: a row with the caller's principal, the operation, its bounded scope, the class `live` and a deadline.
3. The REST core keeps the input (see "Data") and makes the run's first handle: 128 random bits, as the chosen option put it, kept in the brain (proposed) only as a digest, as the run id is. It asks the coordinator to start the run, authenticated with the dispatch key (see "Credentials"). It passes the run id, the handle, the class and the deadline, and nothing of the input. The request's whole shape (the plugin, the trigger's path, the root of a chained run, whether the declaration is idempotent) is SMD-5503's and SMD-5504's to settle and write here.
4. The coordinator admits the run against the plugin's limit, the brain's and n8n's (see "Failure and limits"). It POSTs to the workflow's Webhook trigger with the trigger key in a header and the handle in the body, and nothing else, then waits up to the deadline. n8n writes this request into its store (measured 2026-12-18), so the store holds the trigger key and a handle, never the input.
5. The workflow runs its steps:
   - its first node fetches the input from the REST core, with its plugin's `run` key credential and the handle. The REST core answers once per handle, with the input and the run id; a second fetch with the same handle is refused, and a refused fetch ends the workflow (the lint's rule 3);
   - its other brain calls go to the REST core (`http://api:8000`) with the `run` key credential and the run id in `x-brain-run`, each one its declaration lists: its plugin's data operations, core operations (for example `capture_thought`), another plugin's operations, and a model call through the egress gate;
   - its outside calls go through n8n credentials pinned to their hosts.
6. The last node's answer goes back to the coordinator, which returns it to the REST core. The REST core holds it to the output schema, closes the run and answers the client. A workflow refuses as a handler does: its last node answers `{ "refusal": { "status", "code", … } }`, which the REST core answers as a `PluginRefusal`.

### Chained runs

When a run calls another plugin's operation that is itself a workflow (job-hunt adding a contact through professional-crm's operation), the REST core opens a child run:
- **its caller** is the parent's caller, and its bound is the parent's intersected with the child operation's scope;
- **its class** is the root's, and its deadline the parent's remaining time;
- **its input goes by reference too:** the REST core keeps it and starts the child run with a handle of its own, as for any run;
- **its row names its parent**, so the audit and the status surface show the chain;
- **the depth is two:** a child run cannot open another, and a run cannot open a child of its own plugin;
- **it counts against its root's admission**, not as a new run, so a parent waiting on its child cannot deadlock behind the coordinator's caps.

A called operation that is a handler opens no child run: the REST core runs the handler under the calling run's bound. A handler that calls a workflow operation opens a run whose caller and bound are the handler's (see "Identity"). Called inside a run, such a handler would so open a new root, past the depth and the root's admission; proposed, it opens a child of the run it is called in ("Proposed for the build").

### A webhook

`/hooks/<plugin>/<name>` keeps what SMD-2310 built: the plugin's hook handler checks the sender's signature against its secret in `OB1_HOOK_SECRETS`, inside `onceById`, so a resend of a delivery that captured does not run twice. A new `HookContext` method opens a run as `hook:<plugin>`. Its bound is capture scope for core operations, as today, and for its own plugin's data operations, those the hook declares, whatever their scope, as a hook's handler may write its tables today (`HookContext.db`). The handler answers the sender when the run ends, or at once with 202 when the sender cannot wait: Slack retries a delivery not answered within 3 s (`integrations/slack-capture/README.md:315`).
- **After a 202 the sender resends nothing** (`server-portable/plugin-sdk.ts:157`), so a failed run reaches the fault log and the run's row alone.
- **The claim** is given back as it is today when the handler throws or hands back no thought (`plugin-sdk.ts:305`), so a later resend of the same delivery may run. A run whose outcome is unknown keeps its claim to lapse instead, as `onceById` already does for an answer it cannot record (`plugin-sdk.ts:310`), so a resend cannot repeat a capture that may have happened.
- **A delivery is remembered by the thought it captured.** A hook whose run writes only its plugin's tables hands back no thought, so a resend runs again, as it would today. Such a hook makes its writes idempotent by the delivery id.
- **`onceById`'s lease** must outlast the run's deadline. At default settings the lease is 180 s (`plugin-sdk.ts:332`).
- **The run's input is the verified delivery** (the author's default, let stand on 2026-12-21). The REST core keeps it as it keeps any run's input (see "Data"), so a run whose hook answered 202 needs no request still open to hold it. n8n gets the delivery only through the fetch.

### A plugin task

A manifest may declare a task: a workflow, its trigger (an interval, the brain's work period, or an event such as a capture), its scope (at most `write`), its calls, and whether it is idempotent. The coordinator opens its runs through the REST core as `task:<plugin>`, a service principal the core fixes, as it fixes `hook:<plugin>` (`server-portable/core/plugins.ts`). The coordinator cannot open a run for any task an enabled manifest does not declare, or as any user. Task runs are `background`, so their model calls take background slots and pause for live work. A task run's input is only a reference to what started it, such as a thought's id, never content (the author's default, let stand on 2026-12-21). The coordinator opens the run with that reference, and the workflow reads anything more through calls its declaration lists, so no brain content passes through the coordinator.

### A core pass

Core passes are not plugins. The coordinator runs them as `db/supervise.ts` runs them today, each a child process on Postgres. It holds the exclusion (`sleep` or the `workers` followers, never both) by construction rather than by refusal, and board-sync's interval becomes one of its triggers. SMD-3379's scheduler and its admit gate become the coordinator's background half, unchanged.

## Every task, and where it goes

| Task | Today | Under this record |
| --- | --- | --- |
| Sleep scheduler and its passes | `sleep` service, through `db/supervise.ts` | A child of the coordinator; SMD-3379's background half |
| Extract and consolidate followers | `workers` profile, an alternative to `sleep` | Children of the coordinator, exclusive with `sleep` by construction |
| board-sync | `board-sync` service with its own loop | A child of the coordinator, its interval a coordinator trigger |
| Migrations | `migrate`, one-shot | Unchanged: it runs before the stack's servers. The coordinator waits it out. SMD-3379's migration lock is built (its PR 1a): `migrate.ts` takes it and sleep's scheduler waits on it; the extract and consolidate followers are to do the same |
| Model pull | `ollama-pull`, one-shot | Unchanged: provisioning, not a task |
| Import runner (and its role job) | `orchestration-runner`, asked by n8n's import template | Unchanged: a batch write straight to Postgres (`operator-surface-tiers.md`, "Where everything else lives"). Its state joins the status surface through a row of its own, which step 1 adds |
| Re-embed, rebuild, benches | by hand; SMD-1869's re-embed verbs as `workers` one-offs | Unchanged: an operator's commands, not tasks |
| n8n's own templates: the import template, the act tool | n8n's Schedule trigger; n8n's MCP endpoint | Unchanged under `orchestration-tool.md` decisions 5 and 7. The act tool can become a plugin operation (follow-up). The import template's schedule becomes a coordinator trigger after step 4 (decided 2026-10-28) |
| The six extensions, three integrations, three recipes, Slack and Telegram | standalone servers, workers, libraries, README samples | Plugin operations, webhooks and tasks ("Measured" has each) |
| entity-extraction-worker | a worker (retired, SMD-3319) | Retired (decided 2026-10-22, removed by SMD-3319): its tables clash with core migration 016 |

## The seams

| Seam | Closed? |
| --- | --- |
| Reboot | Yes. SMD-3214 closed it for today's services, and the coordinator is `unless-stopped` and restarts its children. |
| Mutual exclusion | Yes, by construction: the coordinator starts `sleep` or the followers, never both. |
| Status | Yes: one surface (row 13). Heartbeat rows stay, as the view's input. |
| Yield | For model slots, yes: SMD-3379's classes put live calls first, across brains through the slot service. For n8n's one process, in part: the coordinator caps background runs inside n8n, so a burst of tasks queues in the coordinator rather than inside n8n, but a background run already started still holds its place. |
| Scheduling | Yes, after step 4. Sleep's work period, board-sync's interval and plugin task triggers are the coordinator's, and the import template's schedule moves to a coordinator trigger then (decided 2026-10-28). Until it does, n8n's Schedule trigger is a second clock. |

## Credentials

| Credential | Held by | Grants |
| --- | --- | --- |
| Dispatch key (new) | REST core; checked by the coordinator | Asking the coordinator to start a run the REST core opened |
| `coordinate` key (new scope) | The coordinator | Opening runs of the tasks the enabled manifests declare, as `task:<plugin>`, with a reference as their input; asking for a new handle for a retry (proposed); reporting a run's end; nothing else |
| Trigger key (new, separate from `N8N_WEBHOOK_KEY`) | The coordinator; checked by each plugin workflow's Webhook trigger, where it is an n8n credential. It stays standing (the author's default, let stand on 2026-12-21) | Starting a plugin workflow. It is no secret from a reader of n8n's store (below): what it holds back is callers the coordinator's caps never saw |
| `run` keys (new scope), one per plugin (chosen on 2026-12-21) | n8n, each as a credential pinned to `api`, which only its own plugin's workflows use (the lint's rule 8) | Nothing alone, and only for a run of its own plugin: with a handle, one fetch of the run's input; with an open run's id, that run's bounded caller |
| Board-sync's Linear keys, `OB1_WORKER_KEY`, the database credentials | The coordinator's container, as today's followers' | Each passed to its own child alone, but for the database owner's URL, which every child gets today (`db/coordinator.ts`): the build departs there from row 10's "only its own settings" ("Not decided here") |

`run` and `coordinate` are scopes like `forward`: no caller holds them, and every server refuses them as a caller's key (built, SMD-5499: `SERVICE_SCOPES` in `server-portable/auth.ts`). Once step 2 admits them, the agent registry records each such key with no scope, as it records a forwarder (`recordedScope`, `server-portable/agents.ts`), so each has an agent id for `act` and a revocation reaches it. How the REST core knows which plugin a `run` key is for is SMD-5501's.

**What a reader of n8n's store holds.** The store is n8n's data directory ("Row 14" under "Measured"): its database, and in the volume beside it n8n's encryption key. n8n writes each trigger's request, headers included, into its own row for the run (measured 2026-12-18). Under row 15 that request holds the trigger key and a handle, nothing else. What follows is reasoned from this record, `deploy/compose.yaml` and `deploy/orchestration/credentials.template.json`, not measured.
- **What the store holds:**
  - the trigger key, in the clear, in every row while the row or its leftover bytes exist (measured);
  - each run's handle, in the clear (measured for an id sent to the trigger). It is live until the workflow's first node has fetched with it. How long that takes was not measured: n8n's own share of a call was 40 to 70 ms at p50, and eight at a time calls queued inside its one process ("The round trip on the real path"). A handle whose fetch never reached the REST core stays live until the run closes, or until a new handle replaces it (proposed, "Fence an earlier execution"); one the REST core answered is spent;
  - n8n's credentials, encrypted. Each plugin's `run` key and the trigger key. Every outside service's credential. The templates' brain keys: a capture key where a template that needs one is loaded (none ships yet), and a read key where an eval's templates are (`evals/orchestration/n8n/`). These are ordinary callers' keys, good at the brain's public `/mcp` with no run. The import runner's key (`OB1_RUNNER_KEY`), which asks the runner, on `egress` alone, to run an import pipeline its allowlist names, as its own role, over files the caller does not choose (`deploy/orchestration/runner.ts`). `N8N_MCP_KEY` and `N8N_WEBHOOK_KEY`, which n8n's own MCP endpoint and the on-demand imports' trigger check, loaded as ordinary credentials (reasoned from the template): whoever holds them calls n8n's act tool, or starts an on-demand import;
  - `N8N_WEBHOOK_KEY` in the clear in the rows of the on-demand import template's runs, as the trigger key is in a plugin workflow's (inferred under "Measured", not run);
  - what n8n keeps of its own API key, which provisioning mints with workflow and credential scopes (how n8n keeps it was not read);
  - no run's id: the id reaches n8n only in the fetch's answer, as JSON a node carries, which was not found in the store with progress saving off (the measured scenes did not search for an id carried this way);
  - no content from a workflow that keeps the lint's rules, as far as rules 1 and 2 reach (measured for JSON that HTTP Request nodes carried; what else a workflow could make n8n write is under "Proposed for the build").
- **A reader of the live database alone** holds the trigger key and the handles in the clear, and the credentials encrypted. With a handle still live it can POST that plugin's trigger itself. n8n's own workflow then fetches with the real `run` key, runs as that run, and answers the reader with its last node's output (rule 11), while the real execution's fetch is refused and the caller's run fails. Lost or won, a fetch with a stolen handle spends it, so such a reader can fail every run it sees in time. A stale handle is refused at the fetch, which ends the workflow (rule 3). If n8n keeps its own API key in the clear, which was not read, such a reader can also rewrite any workflow.
- **A reader of the whole volume** also holds n8n's encryption key, which n8n writes into the volume beside the credentials it encrypts. So it holds every credential above in the clear: with the templates' keys it reads and captures through the brain's public `/mcp` from anywhere, and with the runner's key it can start an allowlisted import again. It can do all a reader of the database can. Whether n8n's sign-in secret derives from the encryption key, so that such a reader could sign in as n8n's owner and change a workflow after the lint read it, was not read.
- **A backup read later** holds the standing trigger key and spent handles (`deploy/compose.yaml` says the documented backup copies the database alone). With the encryption key, which the compose file's notes have operators back up in `deploy/.env`, it holds what a reader of the volume holds, and every credential in it stays good until rotated. Whether credentials are rotated after a backup leaks is not decided here.
- **Anything that can reach the trigger, with no key,** can tell a published trigger's path from an unpublished one: 403 against 404 (measured). A plugin's workflows are in the repository, so that tells which plugins a brain has enabled.

The trigger answers on `egress` and, by default, on the host's loopback, where n8n's port is published (`N8N_BIND` widens that). Whether the port stays published once n8n is a default service is not decided here.

**The cost of option a.** Today each follower's container holds only its own secrets. One coordinator container holds the union. Each child runs as its own user with only its own settings (the import runner already runs each step as a user of its own), so no child reads another's environment. But a compromise of the coordinator's own process reaches every secret its container holds. Option b avoids that only by holding the container runtime's socket, which is worse.

**What the coordinator can do with runs.** The coordinator takes the REST core's settings whole (`deploy/compose.yaml`, `<<: *server-env`), the database's owner URL among them. So a compromised coordinator is a compromised brain: it can read every run's input and every thought, write a handle of its own into a run's input row, and open runs of any principal and bound in `coordinator_runs`. The bounds below hold against a coordinator compromised short of that, at its dispatch alone. Whether the dispatch should run without the owner's URL is not decided ("Not decided here"). At its dispatch it holds every open run's id, each run's first handle on its way to n8n, the trigger key (shared by every plugin workflow) and the `coordinate` key, and it relays every run's answer. There it could:
- start a workflow of an open run's own plugin with a handle not yet spent, or ask for a new one as for a retry (proposed), and so act as that run's caller until it closes. It could not use another plugin's workflow for that run, since that workflow's `run` key is refused for it;
- open a run of any task the enabled manifests declare, with a reference of its own as its input;
- change a run's answer before the REST core holds it to the output schema.

What bounds each run is the run, not the workflow: the calls its declaration lists, within its scope. That is why calls are declared per operation, hook and task, not per plugin. A workflow's calls to outside services are bounded by its own lint, whichever run started it.

**What n8n can do.** A compromised n8n holds every credential listed above: every plugin's `run` key, every outside service's credential, and the templates' standing capture, read and runner keys. It sees each run's input and id as it runs. It can act as any run in flight, within that run's bound, until the run closes; read and capture through the brain with the templates' keys at any time; and reach any host on `egress`, since pinning a credential to a host is n8n's own rule and n8n's network routes out. Row 7 and the lint bound what a workflow does, not what a compromised n8n does.

## Identity

- **The REST core opens every run**, the only place that already checks callers. Neither the coordinator nor n8n mints anything.
- **What n8n presents** is its plugin's `run` key, held as an n8n credential pinned to `api`: with the handle for the first fetch, and with the run id in `x-brain-run` for every call after it. The handle and the run id are random (128 bits each). The run id is held in the brain only as a digest, in `coordinator_runs` (accepted on 2026-10-28); proposed, the handle's digest is in the input's row, and, amending the accepted rule, the input's row also keeps the run id in the clear until the run closes, so a fetch after an `api` restart can still answer it ("Data"). The handle is in n8n's store, since the trigger's request is (measured 2026-12-18), and is spent at the first fetch. The run id reaches n8n only in the fetch's answer, as JSON a node carries, so it is not saved in n8n (reasoned from the measured JSON scenes, "Row 14: what is in n8n's store after a run"; none searched for an id carried this way). Neither opens anything without the key, and the key opens nothing without an open run of its own plugin. n8n sends a credential only to its pinned host, and the lint refuses a brain call made without it (check 31).
- **The bound** is the caller's scope intersected with the operation's (a hook's and a task's are under "A webhook" and "A plugin task"): a write-key caller of a read operation gets a read-scope run. Within it, the run may call only what its declaration lists in the manifest: data operations of its own plugin, core operations, and other plugins' operations (job-hunt writing a contact through professional-crm's operation, not its table). The fetch of its own input is the one call no declaration lists (row 6). The run's row records its declaration, and each call is checked against that declaration's list and the bound.
- **One bound for both implementations.** A handler has no run, but the same bound: the caller's scope intersected with the operation's, and the calls its operation lists. Today a handler's `ctx.call` acts with the caller's whole scope and reaches core operations alone (`server-portable/plugin-sdk.ts:50`, `:59`). Step 2 narrows it to that bound and lets it reach the other plugins' operations its operation lists, so swapping a handler for a workflow changes nothing a caller can do.
- **Each use checks** that the run is open, inside its deadline, and that its caller is still valid. Revoking a key or banning a subject stops its runs at their next call.
- **The audit** records the caller as the subject, as for a forwarded key. `actor_context.act` is the `run` key's `{name, agent_id}`, as the forwarder's is (`server-portable/auth.ts:133`). The run id is a new member of `actor_context`, `run`, so the row's columns do not change (accepted on 2026-10-28; proposed, amending it: the digest of the id, not the id itself, since the id is a bearer secret while the run is open).
- **The fetch is inside the stack only** (proposed): the handle never travels in a header, and the edges that delete `x-brain-run` deny the fetch's route too (SMD-5497). Without that, whoever holds a plugin's `run` key and a live handle could fetch a run's input through the public `/api`.
- **The headers are inside the stack only.** `x-brain-run` is deleted wherever `x-brain-forwarder` is: the `/api` overlay (`deploy/compose.api-public.yaml`), the hooks overlay (`deploy/compose.hooks-public.yaml`) and the edge (`deploy/edge/edge.ts`).

This answers `orchestration-tool.md` decision 7's objection to the brain's tools behind n8n: no caller reads as n8n's key.

**What this departs from.** `operator-surface-tiers.md` decision 7 declined "a service credential plus an asserted user". A run is not that: the user is not asserted by n8n or the coordinator but recorded by the REST core when it opened the run, from a credential it checked itself. A task's principal is a service principal the core fixes, never a user. **What it is close to:** inside a run's window, whoever holds its plugin's `run` key and the run id can make any call within the run's bound, with any input. The pair is a bearer credential the REST core issued, short-lived and bounded, and that is what row 6 accepts in exchange for keeping every caller's own credential out of n8n. The `run` key with a handle is a second pair, good for one fetch; it is the only one n8n's store holds the secret half of ("Credentials").

## Data

Plugin tables stay where SMD-2310 put them: schema `plugin_<name>`, owned by role `ob1_plugin_<name>`, migrations in `plugin_migrations`. What changes is who calls the SQL:
- **Data operations** are declared beside the public ones, with `ctx.db` handlers and a scope, and served only to a run of the same plugin whose declaration lists them and whose bound covers their scope (a hook's run excepted, as "A webhook" says). Neither `tools/list` nor the OpenAPI document lists them.
- **A run's input** is kept in `coordinator_run_inputs`, a core table apart from `coordinator_runs`, so a run's row still holds no content (chosen on 2026-12-21). Its row holds the input and (proposed) the digest of each live handle, one if "Fence an earlier execution" is taken, and, proposed, the run id in the clear ("Identity"). It goes when the run closes; proposed, a sweep closes a run past its deadline and grace that nothing closed, so no input row stays. The REST core is its one writer, and serves it once per handle. It goes in the same migration as `coordinator_runs` (SMD-5500) unless that build finds a reason to split them. Postgres keeps a deleted row's bytes until a vacuum, and the input reaches the write-ahead log and backups: that is the brain's own store, which holds brain content already. A table survives a restart of `api`, which a run whose hook answered 202, or a task's run, needs, since no request is waiting on it.
- **One data operation is one transaction.** A sequence that must be atomic (read a row and write it back; insert into two tables) is one operation, never several workflow steps, since a workflow has no transaction across its steps.
- **No n8n node reaches Postgres**, so `orchestration-tool.md`'s decision 3 (n8n's store is not the brain's server) and decision 4's REST-core boundary hold.
- **Each plugin logs in as its own role** (SMD-2756, decided 2026-10-28). Handler SQL still runs in the REST core's process, so each plugin's pool and migrations log in as a login role of its own that may `SET ROLE` to its own plugin's role alone, its password derived from one master secret. SQL that undoes its role can then reach no other plugin's tables. Built: the role is `ob1_plugins_<name>`, its password the HMAC of its name under `OB1_PLUGIN_DB_PASSWORD`, and the migrator retires the shared `ob1_plugins` (`db/README.md`, "Plugin migrations").

## What n8n runs with

- **Workflows live in the plugin's directory**, `plugins/<name>/workflows/*.json`. `deploy/orchestration/provision.ts` loads the enabled plugins' workflows from the checkout, in the same run that loads the templates today. A brain does not author workflows here; SMD-2274 decides whether it ever may.
- **Check 31 reads them.** Today a plugin may hold only TypeScript, its migrations, a README and its metadata (`scripts/check-consistency.ts:9155`). It gains workflow JSON, read against rules. Rules 1 to 7 are the ones the maintainer chose on 2026-12-21 (SMD-5535); rule 1 widens, and rule 7 orders, rules accepted on 2026-10-28. Rule 8 names its own plugin's `run` key, with the per-plugin choice, and excepts the trigger key's credential, which rule 11 needs and which has no host to pin (SMD-5535's first review, 2026-12-21):
  1. saving off for successful and failed runs, and for progress: with progress saving on, content a node fetched was in n8n's store (measured 2026-12-18);
  2. every HTTP Request node says how to read its response, as JSON or as text, never as a file: an `application/octet-stream` response left to the node was written to disk (measured);
  3. the node after the trigger is the fetch of the run's input, with the `run` credential, and a refused fetch ends the workflow;
  4. nothing is read from the trigger's request but the handle: no expression names the trigger's node but for its handle. Expressions are code, so this rule is best effort and not airtight;
  5. no `onError` that continues: with it, a refused node answered 200 with a stack trace (measured);
  6. no node retries (`retryOnFail`) unless the declaration is idempotent, since a node's own retry would repeat a call outside the run's retry rule; and none on the fetch, whose handle a retry would find spent;
  7. each HTTP Request node's own timeout no longer than the execution timeout, and the execution timeout no longer than the deadline, since n8n's execution timeout does not stop a node mid-request and the node's own does (measured 2026-12-18, "Timeouts" under "Measured"; the repo sets no execution timeout today, and the import template sets a node's own);
  8. credentials only the trigger key's, on the Webhook trigger alone, its own plugin's `run` key's and those the manifest declares; every one but the trigger key's pinned to its host, and none pinned to a host of the stack but `api` (so not `ollama`, `jev`, `orchestration-runner`, the coordinator or n8n itself);
  9. node types from an allowlist, with no Code node, no AI node, and none of Execute Workflow, Respond to Webhook, Wait or the n8n API node;
  10. every HTTP Request node credentialed, with a literal host, and every brain call made with the `run` credential to `http://api:8000`;
  11. the trigger's header auth set, and its answer the last node's.

  Provisioning refuses a plugin workflow that breaks any of these, as it refuses a misplaced brain credential today. Its brain-scope rule, which takes only capture and read (`deploy/orchestration/provision.ts`), gains `run` for plugin workflows alone. The Code node is barred because it runs arbitrary JavaScript, network calls included, that the credential rules cannot see. Expressions are code in every node too, which is why hosts must be literal. Whether n8n keeps credentials from a Code node has not been measured.
- **Networks.** n8n stays on `egress` alone (SMD-2583). The coordinator joins `egress` to reach it and `data` for the core passes, as the followers do. The dispatch key is what lets only the REST core start a run: the coordinator listens on `egress`, beside n8n and the model servers.
- **Outside services.** Every credential is pinned to its host, as SMD-2211 requires. A workflow that sends brain content out is a sink, and waits on SMD-2211's checkpoint (`orchestration-tool.md` decision 9).

## Measured

### The extension surface (main 32424f81)

Read from the code at that commit, when every component below reached Postgres through the SQL shim, none through a REST-core operation. None does now; the shim retired with SMD-3216. The six extensions are plugins (SMD-2311; meal-planning's `shared-server.ts` was not ported), and so are agent-memory-api, smart-ingest and readwise-capture (SMD-2690) and adaptive-capture-classification (SMD-3320). bio and metadata-norm are `db/bio-profile.ts` and `db/metadata-norm.ts`, and entity-extraction-worker retired (SMD-3319). editorial-policy's auditor is a REST-core client through `rest-client/`, and schema-aware-routing folded into professional-crm's `route_capture` (SMD-3320). slack-capture and telegram-capture are still README samples; each becomes a plugin (SMD-2101).

| Component | Kind | Operations | Model calls | Outside hosts | Trigger |
| --- | --- | --- | --- | --- | --- |
| family-calendar, home-maintenance, household-knowledge | MCP tools | 6, 4, 5 | none | none | request |
| job-hunt | MCP tools | 10 | none | none | request |
| meal-planning (`index.ts`, `shared-server.ts`) | MCP tools | 6 + 4 | none | none | request |
| professional-crm | MCP tools | 10 | none | none | request |
| agent-memory-api | HTTP API | 9 routes | embeddings | none | request |
| smart-ingest | HTTP API | 2 routes | chat, embeddings | the extraction worker | request |
| readwise-capture | webhook | 1 | embeddings | `readwise.io` | webhook |
| consolidation-workers: bio, metadata-norm | workers | 1 each | chat (metadata-norm one per row, at most 100), embeddings | none | cron |
| entity-extraction-worker | worker | 1 | chat per item | none | cron, smart-ingest |
| adaptive-capture-classification | library | 2 | chat | none | by hand, with a person confirming between the two |
| editorial-policy's auditor | worker | 1 | chat | `slack.com` | weekly |
| schema-aware-routing | library | 1 | stubs that throw | none | by hand |
| slack-capture, telegram-capture | code in their READMEs | 1 each | chat, embeddings | `slack.com`, `api.telegram.org` | webhook |

What it says about the move:
- **43 of the six extensions' 45 tools are reads or writes of their own tables, and none calls a model or an outside service.** The two exceptions: `crm_link_thought` reads core `thoughts` directly (`extensions/professional-crm/index.ts:486`), and job-hunt's link tool writes professional-crm's table. For these tools a workflow adds no capability. It is one data operation behind a webhook, so its cost is the latency measured below.
- **Everything else calls a model and writes core `thoughts`**, through `upsert_thought` and `update_thought` and also by raw updates (smart-ingest, readwise-capture, bio, metadata-norm, schema-aware-routing). Under row 7, each raw write becomes a core operation, and each model call the brain's own, through the egress gate.
- **Several writes read and then write in separate statements**, not atomically: professional-crm's notes append, `mark_item_purchased`, `generate_shopping_list`, job-hunt's link, agent-memory-api's writeback. Each becomes one data operation in one transaction (see "Data").
- **Some behaviour lives in triggers** (home-maintenance's next-due date, professional-crm's `last_contacted`). These stay in the plugin's migrations, inside its own schema. (home-maintenance's became its `log_maintenance` operation's own statements when it was ported, SMD-2311.)
- **entity-extraction-worker cannot move.** Its schema's `thought_entities` (a BIGINT key to its own `entities`) clashes with core migration 016's (a uuid key to `ob1_entities`), and 016 replaces its queue.

### What n8n adds to a call (2026-10-28 UTC)

A throwaway measurement on the maintainer's Mac:
- **Machine:** Apple M5 Pro; podman VM (libkrun, 8 vCPU).
- **n8n:** the profile's pinned image (2.40.6), on SQLite, provisioned as `provision.ts` does.
- **Workflows:** each a Webhook trigger with header auth that answers with its last node.
- **The "brain":** a Bun stub on the host answering a small JSON body, with no database.
- **The relay:** a Bun container in the VM forwarding to the stub, so the floor carries the same VM hop as n8n.
- **Runs:** 30 warm-up calls, then 300 one after another, then 300 eight at a time. "Saving off" was n8n's global `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`; row 14's per-workflow setting is expected to cost the same, not measured. (Measured 2026-12-18: one at a time the per-workflow setting cost the same as saving every run, so it bought none of the gain the global setting showed here. The global setting was not run again.) Every figure is in milliseconds.

| Shape | Saving successful runs | One at a time: p50 / p95 | Eight at a time: p50 / p95 |
| --- | --- | --- | --- |
| D1: relay → stub (the floor) | n/a | 0.4 / 0.4 | 1.7 / 3.6 |
| W0: webhook → answer | on (the profile) | 40.7 / 53.7 | 181 / 302 |
| W0 | off | 33.1 / 43.5 | 151 / 199 |
| W1: webhook → one brain call → answer | on | 46.7 / 64.0 | 233 / 434 |
| W1 | off | 36.4 / 46.3 | 169 / 233 |
| W3: webhook → three brain calls → answer | on | 54.5 / 80.2 | 238 / 341 |
| W3 | off | 53.2 / 83.9 | 275 / 383 |

What it says:
- **n8n adds about 46 ms at p50 and 64 ms at p95 to a call with one brain call** (W1 − D1, saving on); with saving off, about 36 ms and 46 ms. Each further step adds 4–8 ms at p50. An earlier run gave 41 ms per call, so expect about ±10% between runs.
- **The floor is n8n's own, not the VM's.** A call from inside the VM, container to container, took 38.7 ms against 40.7 ms from the host. n8n's own run record shows about 4 ms for W0. By the timestamps (not profiled), the rest goes to the webhook's handling, setting up the execution and the answer.
- **n8n is one process, and calls queue inside it.** Eight at a time, it served about 30–50 calls a second, and p50 rose to 150–275 ms. No measured call failed, and its CPU was not saturated (21–51% on the main thread), so something inside it serialises them. SQLite writes are a guess, not measured.
- **Rare stalls of about 68 s** hit 18 of 1,200 three-step calls in the run above, and 8 of 600 one-step calls in the earlier run. They are not n8n's. n8n's HTTP Request node opens a new connection per call, and podman's forwarding from the VM to the host on macOS stalls on some of them. The image's own Node, opening a fresh connection per call, stalled the same way, and with connections reused its worst call was 9.5 ms. In the stack, n8n reaches `api:8000` over the compose network, not through the host forwarder, so step 2 measures that path in CI before anything relies on it. (Measured on this Mac on 2026-12-18: no stall in 19,800 calls through n8n. Not yet in CI.)
- **Memory:** about 500 MB for n8n under this load, against the profile's record of 369 MiB after its runs.

Caveats: one machine, macOS with podman, a stub in place of the REST core and Postgres, and n8n on SQLite. The coordinator's hop and the MCP server's are not in the figures; each is a call on the stack's own network.

### What n8n keeps of a run, where its timeouts bite, what a failed run answers and what the round trip costs (2026-12-18 UTC, SMD-5496)

**In short**, on n8n 2.40.6 as the `orchestration` profile ships it, on one Mac, with most scenes run once:
- n8n wrote the whole request its Webhook trigger received, body and headers, to its database as each run started, with saving off as with saving on. So row 14 did not hold as the run path was then drawn, and the trigger's key was in every stored row in the clear.
- With the trigger sent an id alone and a node fetching the content, JSON that nodes carried was not found in n8n's store. It was there with progress saving on, and an `application/octet-stream` response was written to disk when the node was not told how to read it.
- n8n's execution timeout answered the caller and did not end a request in flight. The node's own timeout did.
- n8n's answer for a failed run named no node and carried no code of the brain's.
- A one-step workflow was under the 100 ms bar at p95 in most timings and over it in some. Nothing was measured on a CI runner.
- The maintainer decided on 2026-12-18 that a run's input goes by reference, and made the choices that come with it on 2026-12-21. The run path in this record is drawn to both (row 15, SMD-5535).

Measured before any of step 2 is built, on a scratch stack of its own compose project, on the same Mac as the 2026-10-28 measurement.
- **The stack:** `deploy/compose.yaml` from a checkout at main `0c8bbb2cf`, with the `orchestration` profile's n8n as it ships (2.40.6 by digest, SQLite, the profile's own settings), the real REST core and Postgres with fifty seeded thoughts, and a stub model provider. Host podman 6.2.0, the podman machine's 6.0.2, Compose 5.8.1.
- **The workflows:** hand-made, loaded through `deploy/orchestration/provision.ts` as a plugin's would be. Each is a Webhook trigger with header auth that answers with its last node, then HTTP Request nodes (version 4.2; one timing shape answers from a Set node). All four of a workflow's saving settings are off unless a table's row says otherwise: `saveDataSuccessExecution` and `saveDataErrorExecution` set to `none`, which are the two that row 14 names, and `saveManualExecutions` and `saveExecutionProgress` false. The execution's timeout is the workflow's `executionTimeout`, a node's own is its `options.timeout`, and how a node reads its response is its `options.response.response.responseFormat`.
- **The helper:** a Bun container on the stack's `egress` network. It stands in for the coordinator's dispatch hop: it POSTs to the trigger with the trigger key and hands back what n8n answers. It also serves an endpoint that answers after a given time and logs when its caller hangs up, and the content for the by-reference scenes. Every call was made from inside that network.
- **Most scenes were run once.** The change record has which were run again, the calls that have no log, and the two faults of the search's first form, both mended before any figure here.
- **The scripts, logs and timing files are kept outside the repository**; the change record says where.

#### Row 14: what is in n8n's store after a run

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

**The run path above is drawn to the decision** (SMD-5535, 2026-12-21): row 15, "An interactive tool call", the webhook's, the task's and the chained run's input, "Credentials", "Identity", "Data", the lint's rules and "Order" step 2.

Not measured, and the first four the look SMD-5609 holds: n8n's global `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none` (the 2026-10-28 run's setting) in place of the per-workflow ones; n8n on Postgres; a version after 2.40.6; whether any n8n setting stops the row being written at the start, or keeps a file in memory; a node of another type than HTTP Request; the node told to read a response as a file; a response of another type than JSON and `application/octet-stream`; the store read at more than one moment of a run; whether a stop of n8n with a run in flight removes marked-deleted rows; what is left of a stored file's bytes once n8n removes it; n8n while it starts up; swap or a memory dump; Docker's own engine.

Inferred and not run: `import-on-demand.per-pipeline.json`, the shipped template with a Webhook trigger, has header auth and all four saving settings off, so its key (`N8N_WEBHOOK_KEY`) would be in n8n's rows the same way. And `orchestration-tool.md` says a run's data is deleted up to about 2¼ hours after it leaves the profile's window: that speaks of rows, and here bytes stayed in the file after their rows had gone.

#### Timeouts

A workflow called an endpoint that answers after a set time, and a second node after it called a witness endpoint, so a hit there says the workflow went on. One run of each row.

| The workflow | The endpoint answers after | What the trigger's caller got | The request in flight | The next node |
| --- | --- | --- | --- | --- |
| Execution timeout 3 s, the node's own 120 s | 1 s | 200 after 2.1 s | Answered | Ran |
| Execution timeout 3 s, the node's own 120 s | 20 s | 500 after 3.3 s | **Left open for the whole 20 s** and answered then, n8n still connected to it | Did not run |
| No execution timeout, the node's own 3 s | 20 s | 500 after 3.3 s | Ended by n8n at 3.0 s | Did not run |
| Execution timeout 3 s, the node's own 8 s | 20 s | 500 after 3.1 s | Ended by n8n at 8.0 s, five seconds after it had answered | Did not run |

n8n's execution timeout answered the caller and stopped the workflow before its next node, but it did not end the request already in flight. The node's own timeout did, also after the execution's had fired. The by-reference scene with an execution timeout showed the first of these again (500 after 3.0 s, the request open its whole 20 s). Every request here began as its run began. In the two rows where the node's own timeout was longer than the execution's and the endpoint answered late, the request outlived n8n's answer, by 17 s and by 5 s. So a node's own timeout past the execution timeout does not stop a call outliving n8n's answer, and both can sit within a deadline. The lint's rule then said "each HTTP Request node's own timeout within it", where "it" can be read as the deadline or as the execution timeout; no scene set a node's own timeout within the execution's. (Rule 7 now orders them, a node's within the execution's and that within the deadline, chosen on 2026-12-21; that order itself was not run.)

#### What the trigger's caller gets when a run fails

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

#### The round trip on the real path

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

So **the 100 ms bar is not shown to hold.** One brain call met it on this Mac except under heavy load and once at a middling one. Two brain calls, the one-step workflow under the decision of 2026-12-18, met it in runs 4 and 5 and were at 98 and 102 ms in run 6: once under, once over. Nothing was measured on the CI runner the bar is set for. The bar is the maintainer's decision of 2026-10-28 and stands as decided; whether it moves for a one-step workflow that is now two brain calls is not decided.

Not measured: a machine with its load under 6; a GitHub-hosted runner; the coordinator's real dispatch, which is not built (the helper forwards one request and holds no caps); the REST core's own work for a run (opening it, resolving it on each call, closing it), which is not built; the fetch of a run's input as the REST core will serve it (the two-call shape stands in for it with a second `list_thoughts`); the MCP server's hop.

## Failure and limits

- **Two refusals are new to the contract**, answered only by workflow operations:
  - `UNAVAILABLE` (503, retryable, with `Retry-After`) when the coordinator or n8n does not answer before the run is handed to n8n, so nothing has run;
  - `RUN_OUTCOME_UNKNOWN` when the deadline passes, or n8n or the coordinator is lost after the hand-off. Steps may have committed, so it is retryable only for an operation that declares `idempotentHint`.
- **Atomicity is per data operation.** A handler's writes roll back together. A workflow that fails after a data operation committed leaves that write in place, and answers `FAILED`. An operation whose writes must be all or nothing makes them in one data operation.
- **The deadline** is the declaration's own (declared in the manifest, with a default) and closes the run: the REST core answers `RUN_OUTCOME_UNKNOWN` if nothing has answered, and the input's row goes. The coordinator's hold on the run's place in its caps is the coordinator's own, and may outlast the close by up to the hold grace. A brain call made after it is refused, so a workflow left running cannot write to the brain. n8n stops the execution at its own timeout, which rule 7 holds within the deadline. Reasoned, not measured: a node's own timeout counts from the node's start, so a node begun late could outlive the execution by up to its own timeout ("Timeouts" ran only requests begun as their run began). The coordinator keeps the webhook connection open up to n8n's execution timeout and a grace, and counts the run against its caps until n8n answers or the grace passes, so nothing runs beside it unseen (accepted on 2026-10-28 as "past the deadline, up to that timeout and a grace"; rule 7 now puts that timeout within the deadline). Proposed, the hold grace lasts the workflow's longest node timeout, read when it is provisioned. Rule 7 is fixed per workflow, so for a child run, whose deadline is its parent's remaining time, and for a retry, only the REST core's refusal after the deadline bounds the run's brain calls. (Measured 2026-12-18, "Timeouts": n8n answered at its execution timeout while a request it had begun ran on, for 17 s to the endpoint's answer in one scene and for 5 s to the node's own timeout in another. What the caps count for such a call is not re-decided here.)
- **Retries** happen only inside the run's deadline, before the REST core answers, as a new execution under the same run with a handle of its own (the author's default, let stand on 2026-12-21; it amends the rule of 2026-10-28, which retried only an idempotent declaration):
  - after an answer that means nothing ran, whatever the declaration: a 403, a 404, or a name that does not resolve (measured, "What the trigger's caller gets when a run fails");
  - after a reset connection, which may follow work that ran, only for an operation that declares `idempotentHint`, or a hook or task its declaration marks idempotent, and only once the grace has passed (above; its length proposed), so two executions of one run are not in flight together. That rests on timing: nothing yet fences an earlier execution that already fetched ("Proposed for the build").

  Once the REST core has answered, the run is closed and nothing retries it. Otherwise a lost run is reported, not repeated.
- **Concurrency.** The coordinator caps runs per plugin, per brain and inside n8n, and queues the rest itself. n8n's one process served about 30–50 calls a second eight at a time (measured on 2026-10-28; 13 to 48 on 2026-12-18, on the real REST core). Live runs are admitted ahead of background ones, and background runs inside n8n are capped below the whole cap, so live runs keep room there.
- **An n8n restart** drops the webhook connections in flight at once. The coordinator retries the idempotent ones inside their deadlines, once the hold grace has passed (the retry rule above, amended 2026-12-21); the others answer `RUN_OUTCOME_UNKNOWN`. (Measured 2026-12-18: a kill reset them, 4 s and 25 s after it was asked for. A stop did not at once: n8n held a run and its connection through its stop grace, the default 10 s since compose gives n8n none, and the connection was reset as that ended. Given 90 s it finished the run and answered. n8n was healthy again about 12 to 44 s after a start, and its name did not resolve while its container was stopped; a call while it starts was not tried.)
- **The coordinator down** fails every workflow operation and every webhook, and stops the core passes (sleep, the followers, board-sync) until it comes back. It is `unless-stopped` and restarts its children; the brain's servers and every core operation keep serving.
- **The run rows** have one writer, the REST core: it opens and closes each run, records an end the coordinator reports with the `coordinate` key, and deletes rows past retention (7 days by default; the setting names the days). A row holds no brain content: the caller, the operation, timings, its state, and on failure a code, plus the failing node's name where n8n's answer gives it (measured 2026-12-18: n8n's own answer for a failed run gave none, see "What the trigger's caller gets when a run fails"), never a body. `brain_info` shows counts and states alone.
- **Row 14 was measured on 2026-12-18 (SMD-5496).** With saving off, n8n 2.40.6 still wrote the trigger's request, body and headers, to its database as the run started, so row 14 did not hold with a run's input in that request. Row 15 takes the input out of it. Measured that way, JSON that nodes carried was not found in the store, given the lint's rules 1 and 2. What the store still holds is the trigger key and each run's handle, live until fetched, beside n8n's credentials ("Credentials"). "Row 14: what is in n8n's store after a run" under "Measured" has the scenes.

## What this reverses or amends

Applied with this record on 2026-10-28, each in its own text (the tickets' in their own descriptions and comments):

- **`orchestration-tool.md`:**
  - **Decision 2** (an opt-in sidecar, never run by a brain plus Claude Code) is reversed: n8n is a default service of every brain (row 11). Its footprint (369 MiB after the profile's runs, about 500 MB under the measured load) and its provisioning become every brain's.
  - **Decision 4** (REST core only, a capture key, no write key): the REST-core boundary holds. A plugin workflow holds the `run` key, which grants nothing alone; with a run, it may write within that run's bound. A template still holds no standing write key.
  - **Decision 5** (templates, not a runtime): OB1 still ships templates, now also in each plugin's directory. n8n becomes the runtime for plugin operations.
  - **Decision 7** is reversed for plugin operations: its dividing line sent a call on demand to the client's connector and stateful work to n8n. A plugin operation is a call on demand, and it runs through n8n, carried by a run (row 6). The core's own tools still never do. Extension tools stay on the brain's MCP server; n8n's act tool stays on n8n's endpoint until it becomes a plugin operation, so a client using it keeps two connectors until then.
  - **Gate 2** is amended: "brain reads do not go through n8n" becomes "brain content passes through n8n's memory during a plugin run, and is saved nowhere in n8n" (row 14; measured 2026-12-18, that was not so of the trigger's request, so a run's input goes by reference, row 15, and the lint's rules 1 and 2 keep a node's data out of the store: "Measured"), and "nothing holds a write key" becomes the `run` key's rule above.
  - **Decision 9** is unchanged: a workflow that sends brain content out waits on SMD-2211.
  - **Gate 1, the licence:** the reading holds (OB1 references n8n's image and distributes none of it). Extension features now depend on software under the Sustainable Use License, which never converts to an open-source licence, while OB1's FSL-1.1-MIT does after two years. Hosting n8n for others stays outside the SUL. The maintainer accepted this on 2026-10-27, and with row 11 every brain, not only one with extensions, runs software under the SUL.
- **`operator-surface-tiers.md`:**
  - **"Contributions and plugins":** an operation's implementation may be a workflow the coordinator runs. "A plugin is given no outbound call" stays true of plugin code; outbound calls are n8n's, pinned per host.
  - **"Identity":** a run is a fourth way a caller reaches the REST core, beside a key, a forwarded key and an exchanged token.
- **`CLAUDE.md`'s guard rails:**
  - On plugins: "the brain's own servers serve it behind its own keys" holds. It gains that an operation's implementation may be an n8n workflow the brain's coordinator runs, and that check 31 reads the workflow too.
  - On deployment: the brain is still the compose stack alone, and its list of services gains the coordinator and n8n. The federated coordinator belongs to no brain; it runs on the host as a small compose stack of its own, as the edge proxy does (SMD-2876).
- **SMD-3379's design:** a model call made inside a run takes the run's class rather than one derived from the process and `EgressSubject.kind`, since every run's model call is made by the REST core.
- **SMD-3215's options:** option a is chosen (row 10), and "n8n is not the coordinator" holds: n8n defines and executes, the coordinator coordinates.
- **SMD-3319's decision of 2026-10-22** (bio and metadata-norm become `db/` workers) is reversed: they become plugin tasks (decided 2026-10-28).

## Order

Each step is its own PR. The ports run in parallel with handlers (decided 2026-10-27), so the shim (SMD-3216) does not wait for any of this:

1. **The coordinator, first form.** `db/supervise.ts` grows into one `coordinator` service that runs the core passes the enabled profiles name (`sleep` or the `workers` pair, and `board-sync`; since a `--profile` on compose's command line never reaches the container, the passes `OB1_PASSES` names, the profiles retired: decided 2026-10-28, SMD-3476), each as its own user with only its own settings, and adds a status row for the import runner. The exclusion holds by construction, and one status route reports each child. This closes the exclusion seam and starts the status surface. **Built** (SMD-3476): `db/coordinator.ts`, the stack's `coordinator` service, with its status surface (`task_status`) and the import runner's status row.
2. **Runs.**
   - `coordinator_runs`, a core migration, with `coordinator_run_inputs` beside it (row 15);
   - the `run` and `coordinate` scopes (built, SMD-5499: `recordedScope` records them with none), a `run` key per plugin, and the dispatch and trigger keys;
   - a run's input kept by the REST core, its fetch answered once per handle, and a new handle for a retry;
   - `x-brain-run` deleted wherever `x-brain-forwarder` is, with the checker's pins for that stripping extended to it;
   - declarations' call lists, chained runs (the parent column, the depth, admission against the root);
   - an implementation kind `workflow` in `plugin-sdk.ts`;
   - the coordinator's dispatch;
   - check 31's workflow rules, the eleven of "What n8n runs with", and `provision.ts` loading plugin workflows under them;
   - a handler's `ctx.call` narrowed to the same bound, and reaching the other plugins' operations its operation lists;
   - the marker check of row 14, and what n8n's timeout and failed-webhook answer give (all three were run by hand on 2026-12-18, before any of step 2 was built: "Measured");
   - n8n made a default service of the stack (row 11), with its provisioning in the stack's setup;
   - one workflow operation on the example plugin, and a CI full-stack step that times the round trip on the stack's own network and fails above 100 ms at p95 for a one-step workflow (decided 2026-10-28; SMD-5507's notes leave it to the maintainer to say, before the step can fail a PR, whether the bar moves for a workflow that is two brain calls). With a run's input by reference, as decided on 2026-12-18, a one-step workflow is two brain calls ("Not decided here" has the bar).
3. **Data operations and the model call:** run-only data operations, and a model call through the egress gate as a REST-core operation carrying the run's class.
4. **Plugin tasks** under the coordinator, in the background class, and the import template's schedule moved to a coordinator trigger.
5. **Webhooks open runs:** `HookContext`'s run; a run's failure mapped to a throw, so `onceById` gives the claim back as it does today; an unknown outcome keeping the claim to lapse; the lease sized past the deadline.
6. **Ports move from handlers to workflows**, plugin by plugin: SMD-2311 (the six extensions), SMD-2690 (the three integrations), SMD-2101 (Slack and Telegram), SMD-3320 (the three recipes) and SMD-3319 (bio and metadata-norm as plugin tasks).

The federated coordinator comes with SMD-3379's third PR, its slot service, and needs nothing above. Its broker is built alone (PR 3a, `deploy/federated/`: a compose project of its own, as the edge proxy is); PR 3b has each brain's coordinator ask it for the brain's calls, and PR 3c orders background calls by the models a server has loaded.

## Open questions, answered

1. **Core passes: answered 2026-10-27, they stay native** (row 9). They claim and lease rows on Postgres in batches, and as a workflow each thought would cost a REST call through n8n. **Answered 2026-10-28:** SMD-3319's two vendored consolidation workers (bio, metadata-norm) are extensions, so they become plugin tasks, not the `db/` workers decided on 2026-10-22. **Meanwhile (2026-12-03):** a stopgap ports each to `db/` so the SQL shim can go (SMD-3216) before the coordinator has tasks: `bio` is `db/bio-profile.ts`, `metadata-norm` `db/metadata-norm.ts`. The plugin tasks remain the plan.
2. **Ports before runs: answered 2026-10-27, yes.** A port lands now with handlers, under the same contract, and moves to workflows once step 2 exists. The shim's importers retire without waiting for the coordinator.
3. **SMD-2756: answered 2026-10-28, one login per plugin**, its password derived from one master secret, before the first port that carries SQL (see "Data").
4. **n8n: answered 2026-10-28, in every brain** (row 11), a default service rather than a profile.
5. **The licence: answered 2026-10-27, accepted.** Extension features may depend on n8n's Sustainable Use License.
6. **No run data in n8n: answered 2026-10-28, as recommended** (row 14). Neither successful nor failed plugin runs are saved. A failure is diagnosed from the run's row in the brain, which records the error's code, and the failing node's name where n8n's answer gives it. The declined alternative kept failed runs for n8n's 24-hour window, with brain content in them. **Measured 2026-12-18:** n8n 2.40.6 wrote its trigger's request to its store with saving on and with saving off in a workflow's settings, so a run's input sent to the trigger is saved. The maintainer decided that day that the input goes by reference (row 15). n8n's own answer for a failed run gave neither a code of the brain's nor a node's name; with a node set to pass its error on, the answer carried the brain's code, and still no node's name. How a failed run is diagnosed is not re-decided here.
7. **The latency budget: answered 2026-10-28, as recommended.** Measured: about 36–46 ms per call at p50 and 46–64 ms at p95, plus 4–8 ms a step, one at a time. It is accepted for interactive tools, since an AI client's turn takes seconds, and CI holds the stack's own path (step 2) to a ceiling of 100 ms at p95 for a one-step workflow. **Measured again 2026-12-18**, on the real REST core and on this Mac alone: 42 to 48 ms at p50 and 55 to 66 at p95 at the lowest load, more at others, and 7 to 9 ms a further brain call. With a run's input by reference a one-step workflow is two brain calls, and the ceiling is not shown to hold ("The round trip on the real path"). Nothing was measured on a CI runner. The answer is not re-decided here.
8. **The import template's schedule: answered 2026-10-28, as recommended.** It moves from n8n's Schedule trigger to a coordinator trigger after step 4, so the brain has one clock.
9. **What comes with input by reference: answered 2026-12-21 (SMD-5535).** The maintainer chose four, each from named options, each the one recommended:
   - **The handle** is a secret of its own for each execution, spent at the first fetch, whose answer carries the run id. Declined: the run id as the handle, fetched as often as the run is open; and the run id fetched once unless the declaration is idempotent.
   - **The lint** gains rules 1 to 7 of "What n8n runs with", rule 4 best effort. Declined: the two measured rules alone; and those with the structural ones but rule 4.
   - **The REST core keeps a run's input in a table** of its own. Declined: its memory, which an `api` restart empties; an unlogged table; and memory for tool calls with a table for the rest.
   - **One `run` key per plugin.** Declined: one `run` key for every plugin.

   The rest the author put beside those questions as defaults, and the maintainer let them stand:
   - the trigger key stays standing (the options set beside it: rotating it, which does nothing against a reader of the volume; dropping it, which lets anything that reaches n8n start workflows past the coordinator's caps);
   - no other way is looked for first: the look for an n8n setting that keeps its store off disk, or stops the write at a run's start, is SMD-5609, and holds nothing up;
   - the handle in the trigger's body; a task's input a reference alone; a hook's verified delivery as its run's input; and the retry rule under "Failure and limits".

## Not decided here

- **The federated coordinator's protocol** beyond slots: what else it holds for a federation (SMD-2877, SMD-3268). How a live call's slot request reaches it is decided (2026-11-10, row 2): through the brain's coordinator.
- **Workflows a brain writes on request** (SMD-2274). Under this record, only reviewed templates run.
- **Multiple users per brain** (SMD-1716).
- **Each port's details:** which of upstream's `user_id` columns survive, and which tables are adopted (SMD-2311's own decisions).
- **What the measurement of 2026-12-18 left** (SMD-5496), in three kinds:
  - **The maintainer's:**
    - the 100 ms bar, now that a one-step workflow is two brain calls (SMD-5507 cannot fail a PR on it until then): keep 100 ms for the two calls, raise it, or time the workflow without the fetch;
    - with no ticket yet, whether the coordinator's dispatch runs without the database owner's URL, which every part of the coordinator holds today ("What the coordinator can do with runs"): as a child of its own user without that URL, as row 10 runs the passes; or the coordinator trusted as the brain is. Row 10 says each child runs with only its own settings; as built, every child gets the owner's URL too;
    - whether credentials are rotated after a backup of n8n's store leaks, and which;
    - how a failed run is diagnosed when n8n's own answer names no node;
    - what the caps count for a call that outlasts n8n's answer (proposed under "Failure and limits": till n8n answers or the grace passes);
    - whether a run's input row keeps its run id in the clear, amending "only as a digest", without which the chosen table does not survive an `api` restart (the prototype, above);
    - whether compose gives n8n a stop grace, and whether n8n's port stays published on the host's loopback once n8n is a default service.
  - **For the build:** how the REST core knows which plugin a `run` key is for (SMD-5501), and who mints and provisions the new keys, which no ticket holds yet: each plugin's `run` key and its n8n credential as a plugin is enabled or disabled, the `coordinate` key, the dispatch key and the trigger key, for a fresh brain, an upgrade and a canary (SMD-5505 holds n8n's own two secrets alone).
  - **Work not done:** the round trip on a GitHub-hosted runner, which SMD-5545 has (its workflow, started by hand, is `.github/workflows/n8n-round-trip.yml`); the look for an n8n setting that keeps the trigger's request out of its store, SMD-5609; and, with no ticket yet, a look at the shipped on-demand import template, whose key n8n would write into its rows as it wrote the trigger key (inferred, not run); and two reads of n8n's store not made: whether n8n keeps its own API key in the clear, and whether its sign-in secret derives from the encryption key ("Credentials").
- **What a throwaway prototype of this path showed** (2026-12-21, SMD-5535's fourth review; kept outside the repository). An in-memory model of the two tables, the REST core, the coordinator and a stand-in n8n, built from this record alone, with the proposals below as switches. Each of these will bite the build, and none is decided:
  - **The deadline refuses a call that arrives after it, but not work accepted before it.** A write the REST core took 50 ms into a run committed after the run's close, its deadline and the caps' release. Whether an operation checks the run again at its commit, or is cancelled when its caller hangs up, is open; until then "nothing runs beside it unseen" does not hold of the REST core's own work.
  - **`FAILED` for a run whose write landed.** A refused fetch, after another execution of the run fetched and wrote, would answer a 500, and "any other 500 is `FAILED`" would tell the caller nothing happened. The REST core knows the handle was spent elsewhere; proposed, it answers `RUN_OUTCOME_UNKNOWN` then.
  - **The input's table needs the run id in the clear.** It was chosen so a run survives an `api` restart, but the fetch answers the run id, which `coordinator_runs` holds only as a digest. Without the clear copy (proposed below) a fetch after a restart cannot answer. That is the maintainer's to decide, since it amends an accepted rule.
  - **A run whose request an `api` restart lost runs on**, and the caller, told nothing, calls again: the write ran twice. What such a run does, and what a late answer for a closed run does, are open.
  - **A child run counts against its root's admission**, so it never takes its own plugin's place: one plugin's bursts pass another plugin's cap.
  - **A handler called inside a run**: whether its calls are held to the run's list or its own operation's, and whether a refused `ctx.call` must fail it, are open.
  - **A reset before the fetch** answers `RUN_OUTCOME_UNKNOWN`, though the REST core knows nothing fetched and so nothing ran.
  - **A hook's dispatch after its 202 lives in `api`'s memory**; a restart leaves its claim to lapse (reasoned, not run).
  - The retry's count and backoff, and whether the coordinator's caps survive its restart, are not said.
- **Proposed for the build, not decided.** What SMD-5535's first review found the record leaves open, each the author's proposal:
  - **Fence an earlier execution.** A retry's fetch answers the same run id, so an earlier execution that already fetched keeps the run's whole reach. Proposed: each fetch answers an id for its execution, which every later call carries, and a new handle revokes the earlier execution's id and any unspent handle, so a run has one live handle. A cap on handles per run.
  - **Know a false "nothing ran".** The REST core knows whether a handle was spent. Proposed: a new handle for a retry after a "nothing ran" answer is refused when the last handle was spent, unless the declaration is idempotent, so a coordinator that lies cannot repeat a run.
  - **Bind a handle to its declaration.** A handle for one operation could be posted to the same plugin's workflow for another, which would fetch the first's input under its bound and send it to its own outside hosts. Proposed: the fetch node names its declaration as a literal, which the lint reads, and the REST core refuses a mismatch.
  - **A handler inside a run opens a child of that run** ("Chained runs").
  - **What n8n's 500 means.** A 500 with the execution timeout's body is `RUN_OUTCOME_UNKNOWN`, since a node's request may still be running ("Timeouts"). Any other 500 is `FAILED`, never retried, since a failed step and, inferred, a refused fetch answer the same bytes ("What the trigger's caller gets when a run fails": a refused brain call was measured, a refused fetch was not).
  - **The fetch** is a POST with the handle in its body, never in an address, which proxies and logs keep, nor in a header; its route is served inside the stack only ("Identity").
  - **Trigger paths** are `<plugin>/<declaration>`, since n8n's paths are global; check 31 holds the path, and the dispatch derives it. One workflow file per declaration, named by it.
  - **What check 31 reads from the manifest** (each declaration's deadline, whether it is idempotent, which outside credentials it declares) is a static field of the manifest, which the manifest lacks today: an operation has only an optional `idempotentHint`, a hook a description and a handler, and there are no tasks yet.
  - **More lint rules**, beyond the seven chosen: no workflow static data; no node that makes binary data, as rule 2 covers only HTTP Request nodes; no error workflow; rule 4 read to cover `$json` and `$input` in the fetch's node; and no IP literal, loopback name or stack host behind a declared host. None was measured.
  - **A cap per caller**, so a leaked read key cannot fill a plugin's cap; and a run whose deadline passed while queued is never dispatched.
  - **The handle kept as a digest**, as the run id is.
  - **The run id in the clear** in the input's row until the run closes, so a fetch after an `api` restart can answer it ("Identity"); and the audit's `run` member a digest of the id.
  - **A sweep** closes a run past its deadline and grace that nothing closed, and its input row with it.
  - **The hold grace** after n8n's execution timeout lasts the workflow's longest node timeout ("Failure and limits").
  - **A retry's handle** is asked for with the `coordinate` key (SMD-5504).
  - **One closer.** The REST core closes every run, as the one writer of its rows: the runs it dispatched on their answer, and on the coordinator's end report a run whose dispatch was lost and a task's run; a report on a run already closed adds detail and changes nothing.
  - **A task's run** is opened with the `coordinate` key, whose answer carries the run id and the first handle; the coordinator then dispatches it as any run.
  - **The handle's states:** live, spent, and dead when its run closes or a new handle replaces it. A fetch refused for another plugin's key, a revoked caller or a past deadline does not spend it. To know a false "nothing ran", the REST core keeps a spent handle's digest until the run closes.
  - **Every answer a dispatch can get has one rule.** Beyond those above: n8n refusing the connection or answering 503 while it starts is "nothing ran"; any other answer, and the coordinator's own wait running out with no reset, is no retry and `RUN_OUTCOME_UNKNOWN`. "Nothing ran" with its retries spent is `UNAVAILABLE`. `RUN_OUTCOME_UNKNOWN` answers 504. An answer that breaks the output schema is `FAILED`, as a handler's is today.
- **Provisioning as a service.** `provision.ts` runs from a checkout against n8n's loopback port today. Whether it becomes a one-shot service in the stack is not decided here.

## Related

- `orchestration-tool.md`: the n8n decision this amends
- `operator-surface-tiers.md`: the REST core, identity, and plugins (decisions 7, 9–12)
- `one-brain-per-stack.md`: why a coordinator coordinates its own brain, and the host alias
- `../plugins/README.md`: the plugin mechanism as built
- `../db/supervise.ts`: the first form's starting point
- SMD-3379: the slot service and the work period
