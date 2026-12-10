# Wiki Compiler

> The compiled view on demand layer for Daemonic Brain: a recipe that turns structured thoughts and graph data into regenerable wiki artifacts you can run daily, weekly, or on demand.

## What This Is

This recipe is the composition layer Nate described in the video.

It does **not** replace the Daemonic Brain database. It sits on top of it and produces a browsable synthesis layer:

- the SQL database stays the source of truth
- the graph and wiki pages are generated artifacts
- if a wiki page is wrong, you fix the underlying data and regenerate
- the wiki is never the canonical store

That gives you the Karpathy-style "readable compiled understanding" layer without turning markdown pages into the system of record.

## What It Does

`compile-wiki.mjs` orchestrates the graph/wiki stack that now exists on `main`:

1. Runs the **typed edge classifier** so the system can capture reasoning relations like `supports`, `contradicts`, and `supersedes`.
2. Batch-generates **entity wiki pages** from linked thoughts and graph edges.
3. Generates **topic wiki pages** from the core `thoughts` table.
4. Optionally backfills **Gmail thread wiki pages**.

Its first phase used to trigger the vendored entity-extraction worker. That worker retired (SMD-3319), and the phase with it: the brain's own extract pass (`db/extract-entities.ts`, run by sleep) writes the core's `ob1_entities` and migration 016's `thought_entities`, keyed to them. The typed-edge phase samples pairs from `thought_entities` alone (016's, on a stack brain); the entity pages join the community `entities` and `edges`, which nothing that runs on a stack brain fills now (entity-wiki's move to the REST core is SMD-2143). Of its old flags, `--require-extraction` now stops the wrapper with that reason, since nothing can be extracted; `--skip-extraction` and `--extract-limit` (with its value) are ignored with a warning, so a schedule that used them runs on.

The result is a compiled wiki directory plus a manifest of what ran.

## Why This Matches The Promise

This is the bridge between "Open Brain as durable structured memory" and "LLM wiki as compiled understanding."

It gives you:

- **compiled views on demand** via a single wrapper command
- **scheduled compilation** via cron, Claude Code scheduled tasks, or any job runner
- **graph-backed synthesis** because typed edges land before wiki generation
- **filterable synthesis** because the underlying source is SQL, not raw files
- **regenerable outputs** because the database remains authoritative

That is the architecture Nate described: structured capture first, compiled wiki second.

## Contributor Credit

This recipe is intentionally a **composition layer over contributor work by Alan Shurafa**. The underlying graph/wiki components it orchestrates were authored in the following merged contributions:

- [#197](https://github.com/NateBJones-Projects/OB1/pull/197) — entity extraction schema
- [#199](https://github.com/NateBJones-Projects/OB1/pull/199) — entity extraction worker
- [#208](https://github.com/NateBJones-Projects/OB1/pull/208) — typed reasoning edges + classifier
- [#213](https://github.com/NateBJones-Projects/OB1/pull/213) — entity wiki pages
- [#222](https://github.com/NateBJones-Projects/OB1/pull/222) — wiki synthesis

This wrapper recipe packages those pieces into one reproducible workflow. It is not a rewrite of Alan's work.

## Architecture

```text
Daemonic Brain thoughts (SQL)
        |
        v
entities / thought_entities / edges
        |
        +--------------------+
        |                    |
        v                    v
typed-edge-classifier   entity-wiki
        |                    |
        v                    v
thought_edges         per-entity wiki pages
        |
        +--------------------+
        |                    |
        v                    v
wiki-synthesis         Gmail thread wikis
        |
        v
compiled-wiki/ + compile-manifest.json
```

## Prerequisites

- A working Daemonic Brain install
- The merged graph/wiki stack on `main`
- Node.js 18+
- A valid `.env.local` or shell env for the underlying recipes

### Required environment

At minimum, the downstream recipes expect:

```text
OPEN_BRAIN_URL
OPEN_BRAIN_SERVICE_KEY
LLM_API_KEY
```

Additional environment varies by phase:

- `LLM_MODEL`, `LLM_BASE_URL` for wiki synthesis
- `ANTHROPIC_API_KEY` for typed-edge classification
- `EMBEDDING_API_KEY` if you want semantic expansion or thought-mode entity dossiers

## Install

Nothing extra to install. This recipe is a wrapper around merged in-repo scripts.

Run it from the Daemonic Brain repo root so the downstream recipes can read your root `.env.local`:

```bash
node recipes/wiki-compiler/compile-wiki.mjs --help
```

Done when: the help text prints and the referenced component scripts exist.

## On-Demand Usage

### 1. Standard compile pass

This is the default "build the compiled understanding layer" run:

```bash
node recipes/wiki-compiler/compile-wiki.mjs
```

By default this:

- runs typed-edge classification
- generates entity wiki pages
- generates the built-in `autobiography` topic wiki
- writes outputs under `./compiled-wiki/`

### 2. Dry run

Use this before your first real compile:

```bash
node recipes/wiki-compiler/compile-wiki.mjs --dry-run
```

### 3. Compile entity pages only

```bash
node recipes/wiki-compiler/compile-wiki.mjs \
  --skip-edges \
  --skip-topic-wiki
```

### 4. Compile topic pages only

```bash
node recipes/wiki-compiler/compile-wiki.mjs \
  --skip-edges \
  --skip-entity-wiki \
  --topic autobiography
```

### 5. Include Gmail thread wikis

```bash
node recipes/wiki-compiler/compile-wiki.mjs --gmail --gmail-limit 10
```

## Scheduling

This is designed to run on demand **or** on a schedule.

### Daily light compile

```bash
node recipes/wiki-compiler/compile-wiki.mjs \
  --edge-limit 25 \
  --entity-batch-limit 15 \
  --topic autobiography \
  --gmail \
  --gmail-limit 5
```

### Weekly deep compile

```bash
node recipes/wiki-compiler/compile-wiki.mjs \
  --edge-limit 150 \
  --entity-batch-limit 75 \
  --topic autobiography \
  --gmail \
  --re-evaluate
```

### Cron example

```cron
0 6 * * * cd /path/to/OB1 && /usr/bin/env node recipes/wiki-compiler/compile-wiki.mjs --edge-limit 25 --entity-batch-limit 15 --topic autobiography >> logs/wiki-compiler.log 2>&1
```

### Agent-driven schedule

If you prefer Claude Code / Codex style scheduled runs, point the agent at:

```bash
node recipes/wiki-compiler/compile-wiki.mjs --edge-limit 25 --entity-batch-limit 15 --topic autobiography
```

The important contract is the same regardless of scheduler:

- write new information into SQL first
- regenerate the compiled wiki from the source tables
- do not manually edit generated wiki pages

## Output

By default the wrapper writes to:

```text
compiled-wiki/
  entities/               # entity-wiki output when using file mode
  topics/                 # wiki-synthesis topic output
  compile-manifest.json   # run summary and phase statuses
```

Other outputs are owned by the underlying recipes:

- `data/wiki-synthesis-state.jsonl` for Gmail thread synthesis state
- `public.thought_edges` for typed reasoning links
- `public.entities`, `public.edges`, `public.thought_entities`, read by the typed-edge and entity-page phases; `entities.metadata` is written in `--entity-output-mode entity-metadata`, and no phase fills the tables (see What It Does)

## Important Design Rule

Do **not** treat generated wiki pages as the source of truth.

This recipe is built around the opposite rule:

- capture raw facts and source material in Daemonic Brain first
- compile the wiki from that source
- regenerate instead of manually patching summaries

That is what prevents wiki drift.

## Expected Outcome

After a successful run you should have:

- reasoning edges in `thought_edges`
- per-entity wiki pages
- topic synthesis pages
- optionally Gmail thread wiki artifacts
- a manifest recording which phases ran and whether they succeeded

At that point you can browse the compiled layer like a wiki while keeping SQL as the authority underneath it.

## Troubleshooting

**Issue: typed-edge classification fails**
Solution: confirm `ANTHROPIC_API_KEY` is available and that the `typed-reasoning-edges` schema is installed on the target brain.

**Issue: entity pages fail with missing relation/table errors**
Solution: confirm the entity extraction schema has been applied and something has populated `entities` and `edges`. On a stack brain migration 016 already made `thought_entities` (keyed to the core's `ob1_entities`, which the brain's own extract pass, `db/extract-entities.ts`, fills), so this schema's is skipped; its `entities` and `edges` stay empty, since nothing that runs on a stack brain fills them now that the vendored worker retired (SMD-3319).

**Issue: Gmail wiki backfill fails**
Solution: confirm your email thoughts use the expected Gmail metadata shape and that `thought_edges` exists.

**Issue: topic synthesis writes the wrong pages**
Solution: pass explicit `--topic` and `--scope key=value` flags so the wrapper only runs the slice you want.
