# One config per brain, brains that grow brains, and Kubernetes beside compose (SMD-5753)

An architecture decision record. **Accepted by the maintainer on 2026-12-30,** as proposed. The direction was set by the maintainer on 2026-12-29 and 2026-12-30, in four steps:

- **One configuration file per brain**, for its whole self-contained stack, the agent runner and the coordinator included.
- **A primary brain grows internal brains.** It grows one for a new domain or challenge, automatically or on request. The new brain starts seeded from the primary's memory. When it is pruned, what it learned folds back into the primary and the whole brain is archived. It is restored when the primary's context calls for it again. The primary determines runtime control.
- **Kubernetes is added beside compose,** not in its place: a local cluster first, Postgres in the cluster and managed both in time, and only our own brains for now.
- **A rule from now on:** new work keeps its settings in the brain's config, assumes nothing about the host, and goes through the supervisor (row 6), so a later port to a cluster undoes nothing.

The model comes from songbirds. In a male canary, the region of the brain that controls song grows each breeding season and shrinks after it, and the next season it grows again for new song. Chickadees do the same with the hippocampus in the autumn, when they cache food. Neither grows a second brain. Each grows capacity for a demanding season, wired into one animal, and prunes it after. The primary brain is the animal and an internal brain is the region. Unlike the bird, the primary keeps what a pruned region held: an archive it can restore.

The decision table marks which rows are the maintainer's direction and which were this record's proposals, accepted with it. Nothing here is built yet: "Order" names the ticket for each step. CLAUDE.md's guard rail and check 22c hold as written until step 6 (row 12). The open questions stay open, and each is settled at the step named beside it.

## Terms

- **Primary brain:** a brain that may grow internal brains. Stable is the first.
- **Internal brain:** a brain a primary grew for one domain or challenge. It is a full stack of its own (row 1 of [`one-brain-per-stack.md`](one-brain-per-stack.md)), operated by its primary.
- **Brain config:** the one document that says what a brain is and how it runs (rows 1–3).
- **Machine layer:** what is true of the machine for every brain on it: the container runtime, the host alias, the shared model servers.
- **Grow, prune, archive, restore:** the supervisor's four verbs. A pruned brain is archived. An archived brain is **dormant**, and restoring it wakes it.
- **Seed:** the primary's thoughts copied into an internal brain when it grows.
- **Fold-back:** what an internal brain learned, carried back to its primary before it is pruned.
- **Supervisor:** what carries out the four verbs for a primary. It runs on the host, or as a cluster's operator, never inside a brain.

## Why

- **A brain's settings are spread over five places today:**
  - `deploy/.env`, the stack's own, which SMD-2873 made the brain's identity;
  - `~/.config/open-brain/backup.conf`, the nightly backup's (SMD-5685);
  - `~/.config/open-brain/canary.env`, the canary's own env file;
  - `scripts/agent-runner/`'s `config.json`, the runner's;
  - the LaunchAgents of the H2O decide tier and of the backup.

  A brain that grows another has to write all of that for the new one, and nothing holds it in one piece.
- **The deploy scripts repeat machine facts on every run.** SMD-5752 counted them: `--runtime podman` on this Mac, and stable's `--env-file` from any tree but the checkout.
- **A new domain has nowhere of its own to go.** Its thoughts mix into the primary's, under the primary's ranking and passes, or they go to a peer, which SMD-3268's rules treat as an outsider.
- **Compose-only stops at one machine.** SMD-2282's decision 8 chose compose alone over keeping a single-process mode, and SMD-2288 retired the Workers target and the Kubernetes integration with it. The maintainer now wants brains on containerized platforms in time. Each brain is already a self-contained stack with its own networks, keys and port (`one-brain-per-stack.md`), which is the shape a cluster expects.

## The decision

| # | Decided | Status | Chosen over |
|---|---|---|---|
| 1 | **One config document per brain** describes its whole stack: identity and port, profiles, the coordinator, n8n, the agent runner, the backup and the model endpoints. | the maintainer's direction | settings spread over five files (above) |
| 2 | **The config is one YAML document,** read with one parser and refused on an unknown key. During the move, the files each part reads today (`deploy/.env`, `backup.conf`, the runner's config) are **rendered** from it, so no reader changes until it is ready to read the document itself. | this record's proposal, accepted with it | shell `KEY=VALUE` lines, which no cluster resource can take; moving every reader at once |
| 3 | **The config names secrets and never holds them.** A name resolves to a Keychain entry or a file of mode 600 on a Mac, and to a Kubernetes Secret on a cluster. | this record's proposal, accepted with it | secrets in the document; `deploy/.env` holds the Postgres password today and is mode 600 for that reason |
| 4 | **Machine facts live in a machine layer under every brain's config:** the runtime, the host alias and the shared model servers. Its home is the federated coordinator's registry ([`deploy/federated/federation.example.yaml`](../deploy/federated/federation.example.yaml)), which already holds the model servers the brains share. SMD-5752, filed as a per-machine `ops.conf`, becomes this layer. | this record's proposal, accepted with it | each brain repeating them; a new per-machine file beside the registry |
| 5 | **A primary brain grows, prunes, archives and restores internal brains.** It grows one for a new domain or challenge, automatically or on request, seeded from its own memory. A pruned brain's lessons fold back, and the whole brain is archived and restored when the primary's context calls for it. | the maintainer's direction | one brain holding every domain; domains as federated peers (SMD-3268) |
| 6 | **The primary decides; a supervisor acts.** The supervisor has four verbs (grow from a template, prune, archive, restore) and nothing more. On a Mac it is the federated coordinator, which already runs on the host and belongs to no brain ([`brain-coordinator.md`](brain-coordinator.md), row 2). On a cluster it is an operator with a `Brain` resource. The primary's coordinator asks it, with a key it issued to that primary, as a brain's coordinator reaches the slot broker today. **No container holds the container runtime's socket.** | this record's proposal, accepted with it; "the primary determines runtime control" is the maintainer's | the primary's own containers holding the runtime's socket, which is root on the host for every plugin, n8n workflow and agent session inside it |
| 7 | **An internal brain is its primary's own organ, not a peer.** SMD-3268's peer rules hold at the primary's boundary and not between the primary and its internal brains. An internal brain answers its primary with a key it issued to the primary (row 10 of `one-brain-per-stack.md`), and has no other operator. | this record's proposal, accepted with it | internal brains as federated peers with ceilings; internal brains open to clients other than the primary |
| 8 | **The primary keeps a record of every internal brain:** its domain, what it learned, its state (awake or dormant), its archive and the schema version it was archived at. A thought of the primary's sums up each one, so a search finds a dormant brain the way it finds anything else. | this record's proposal, accepted with it | the primary remembering by convention; an index outside the brain |
| 9 | **Seeds keep their origin.** Each seeded thought carries the primary's id for it as `client_key`, the mechanism SMD-3314 built for the canary's copied writes (migration 112). Fold-back can then tell a thought the primary gave out from one the internal brain made, and nothing returns as a duplicate. | this record's proposal, accepted with it | a map kept outside both brains |
| 10 | **Lessons fold back as proposals the primary decides.** A new thought from an internal brain arrives at `ingested` trust, naming its brain and its id there. One that would outdate a thought of the primary's arrives as a supersession proposal, never as an edit. | this record's proposal, accepted with it | fold-back at full trust, because the organ is the primary's own; nothing folding back, the bird's way |
| 11 | **An archive is kept until the operator deletes it.** It is the nightly backup's dump of that brain, encrypted to the same key, under an `archive/` prefix of its own that no lifecycle rule matches. The bucket's rules expire daily copies after 35 days and monthly ones after 400; neither touches it. Restoring migrates it forward to the primary's version. | this record's proposal, accepted with it | archives in the daily or monthly rotation, which would delete a dormant brain within a year; deleting a pruned brain |
| 12 | **Kubernetes is added beside compose. Compose stays the simple case:** one machine, one command. SMD-2282's decision 8 and CLAUDE.md's guard rail are amended **when the Kubernetes path is built, not before**. Check 22c keeps refusing a doc that teaches a deployment the tree does not ship. | the maintainer's direction (added, not replacing); the timing was this record's proposal, accepted with it | Kubernetes in place of compose; amending the guard rail now, which would let docs teach a target nothing ships |
| 13 | **The first cluster is local:** kind, with its podman provider, on this Mac. | the maintainer's direction (local first); kind was this record's proposal, accepted with it | a managed cloud cluster first; k3s or minikube, which run podman less directly |
| 14 | **Postgres in the cluster first, and managed later.** A managed Postgres must offer pgvector and accept the brain's roles and grants. | the maintainer's direction (both, in time); the order was this record's proposal, accepted with it | one of the two only |
| 15 | **Only our own brains, for now.** One operator; no tenants. | the maintainer's direction | hosting brains for others, which the FSL-1.1-MIT licence and the isolation work would both have to answer first |
| 16 | **Limits on growth.** A primary runs at most a set number of internal brains at once, two on this Mac to start. Until the maintainer lifts it, an automatic growth is a proposal the maintainer approves, as the canary's supersession and settled-part proposals were. A growth on request runs at once. | this record's proposal, accepted with it | unlimited automatic growth |

### Measured, for row 16 (2026-12-30)

`podman stats` at rest on this Mac. n8n is not running in either brain yet, and Postgres grows with its data.

| | Stable | Canary |
|---|---|---|
| Postgres | 538 MB | 294 MB |
| The other six containers (api, app, coordinator, forwarder, mcp, proxy) | 251 MB | 222 MB |
| **One brain** | **≈ 790 MB** | **≈ 515 MB** |

The podman machine has 15 GB of memory and 182 GB of disk. That disk has filled before, failing the test Postgres with `ENOSPC`, so internal brains need a disk budget as well as a memory one.

## The shape

### A growth

1. **The trigger.** The primary sees a new domain or challenge, or the operator names one.
   - An automatic growth opens a proposal (row 16). A growth on request goes straight on.
2. **The config.** The primary writes the internal brain's config from a template:
   - its name, `<primary>-<domain>`;
   - a free port, and keys of its own;
   - the machine layer, inherited.
3. **The stack.** The primary's coordinator asks the supervisor to grow it. The supervisor:
   - renders what the stack reads;
   - brings the stack up;
   - waits for its health check.
4. **The seed.** The primary chooses the thoughts that bear on the domain (a search and the domain's entities) and copies them in with their ids as `client_key` (row 9).
5. **The record.** The primary marks the internal brain awake in its record (row 8).

### While it is awake

- **Clients reach only the primary.** The primary reaches the internal brain over HTTP, at its published port, with its key. No network is shared (row 1 of `one-brain-per-stack.md`).
- **A search at the primary** can include its awake internal brains, each result labelled with its brain. Which calls route where is open question 2.

### A pruning

1. **Fold-back.** The primary reads what the internal brain made since its seed and folds it back (row 10).
2. **The archive.** The supervisor takes a final dump through the nightly backup's path. It checks the dump, encrypts it and uploads it under `archive/` (row 11).
3. **Removal.** The supervisor takes the stack down and removes its volumes, by name. It does so only after the upload has been read back.
4. **The record.** The primary marks the internal brain dormant and records where its archive is and which schema version it was taken at.

### A restore

When a search at the primary hits a dormant brain's summary, or the operator asks, the primary asks the supervisor to restore it:

- a new stack from the same config;
- the archive restored into it;
- the schema migrated forward to the primary's version, by the stack's own migrate at `up`.

The brain then wakes as it was, and the record says awake. SMD-5685 PR 2, the restore test, is the base this rests on.

## Where each part runs

| Part | On a Mac now | On a cluster |
|---|---|---|
| The stack's services (proxy, forwarder, REST core, MCP server, GUI, coordinator, n8n) | compose, one project per brain | one namespace per brain, with network policies keeping brains apart |
| Postgres | the stack's own container | a StatefulSet in the brain's namespace first; a managed service later (row 14) |
| Model servers (Ollama, the H2O decide tier) | the host, for its GPU. The config names each by URL, at the host alias. | GPU nodes or a hosted API, named by URL the same way |
| The agent runner | the host, a client of the brain. Its safety rests on macOS's sandbox and its probe stamp (`agent-runner.md`). | stays outside the cluster until a Linux sandbox (gVisor or Kata) passes its probes; that is a project of its own |
| The nightly backup | `deploy/backup.sh`, a LaunchAgent | a CronJob running the same steps |
| How a missed backup is said | a notification on the Mac, and the brain's open item (SMD-5685 PR 3) | the brain's open item: PR 3 moves first, since it works on every platform |
| The supervisor | the federated coordinator, on the host | an operator, with the cluster's API scoped to the `Brain` resource |
| Secrets | the Keychain, or files of mode 600 | Kubernetes Secrets |

## What this reverses or amends

Each **at the step that builds it** ("Order"), not at this record's acceptance:

- **[`one-brain-per-stack.md`](one-brain-per-stack.md):**
  - **Row 3** gains a sentence: a primary brain is the front of its internal brains, and reaches them over HTTP through their published ports. The edge proxy stays the way a client reaches a brain on a host.
  - **Row 7 holds unchanged,** so long as the primary is not the edge. The primary is a brain calling another with a key the other issued, which row 10 already describes. If the primary replaced the edge, row 7 would change too (open question 1).
- **[`operator-surface-tiers.md`](operator-surface-tiers.md):**
  - **Decision 8, "Compose-only deployment",** becomes "compose, and Kubernetes beside it" at the Kubernetes step.
  - **Its migration row 7 (SMD-2288)** and the retirement note on `integrations/kubernetes-deployment` gain a line saying a cluster target returns as this record's step 6, not as that integration.
- **[`brain-coordinator.md`](brain-coordinator.md):** the federated coordinator gains the supervisor's four verbs (row 6) beside the slot broker. Its row 2 gains a sentence.
- **CLAUDE.md's guard rail** cites "SMD-2282's decision 6"; the table numbers it 8. It is corrected when the guard rail is amended.
- **Check 22c** keeps refusing a doc that drives a cluster until the step that ships one. That step then allows the docs that teach it, and only those.

## Order

Each step is a ticket, filed when this record was accepted (2026-12-30). Each waits on the steps before it, as the tickets' blocking links say:

1. **The brain config**, SMD-5752 (row 2): the YAML document, its parser and a renderer for `deploy/.env`, `backup.conf` and the runner's config. The machine layer goes in the federated registry (row 4). SMD-5752 is reshaped into this step.
2. **Archives and restore**, SMD-5755 (row 11): SMD-5685 PR 2's restore test, then the `archive/` prefix and restoring a brain into a new stack, migrated forward.
3. **The supervisor's verbs**, SMD-5756 (row 6): on the federated coordinator, with the podman backend.
4. **The primary's side**, SMD-5757 (rows 8–10): the record of internal brains, seeding with `client_key`, fold-back as proposals.
5. **Growth**, SMD-5758 (row 16): on request first, then automatic growth as proposals.
6. **Kubernetes, local**, SMD-5759 (rows 12–14): kind with the podman provider, the stack's resources rendered from the brain config, and the supervisor's operator. The guard rail, decision 8 and check 22c are amended here.
7. **Managed Postgres**, SMD-5760 (row 14).

## Open questions

Each is open still, and is settled in the ticket named.

1. **Row 3 or row 7? (SMD-5757)** Is the primary the front of its internal brains only (this record's reading, row 7 unchanged)? Or should the primary also replace the edge proxy for clients reaching other brains on the host?
2. **What routes to an internal brain? (SMD-5757)** Three options:
   - only calls that name it;
   - searches fanned out to every awake internal brain, merged and labelled;
   - captures sent by their domain.

   This record proposes the first two, and leaves capture routing to a later decision.
3. **How many internal brains, and what disk budget? (SMD-5758)** Row 16 proposes two awake at once on this Mac.
4. **Fold-back trust (row 10; SMD-5757):** `ingested`, or a level of its own for a primary's organs?
5. **The canary of a primary (SMD-5758):** does it grow internal brains of its own to test growth? This record proposes yes, but only on request.
6. **The agent runner's place in the config (SMD-5752):** in stable's config (row 1), or in a config of its own? It works on this repository's board and reads approvals from stable.

## Not decided here

- **Tenants and brains for others** (row 15).
- **Clusters other than Kubernetes** (ECS, Nomad). The floor any target must meet: long-running containers, persistent volumes and private networking.
- **A Linux sandbox for the agent runner.**
- **The protocol between a primary and a peer outside it:** SMD-2877 and SMD-3268's.

## Related

- [`one-brain-per-stack.md`](one-brain-per-stack.md) (SMD-2872): each brain a self-contained stack.
- [`brain-coordinator.md`](brain-coordinator.md) (SMD-3215): the coordinator per brain and the federated coordinator.
- [`operator-surface-tiers.md`](operator-surface-tiers.md) (SMD-2282): decision 8, compose-only.
- SMD-5752: first filed as per-machine settings, reshaped into step 1.
- SMD-5685: the nightly backup, whose PR 2 (restore) and PR 3 (the brain's open item) come first here.
- SMD-3268: brain-to-brain channels and the rules at a brain's boundary.
- SMD-3314, migration 112: `client_key` on copied writes.
