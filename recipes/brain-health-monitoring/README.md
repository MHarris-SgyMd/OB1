# Brain Health Monitoring

<div align="center">

![Community Contribution](https://img.shields.io/badge/OB1_COMMUNITY-Approved_Contribution-2ea44f?style=for-the-badge&logo=github)

**Created by [@alanshurafa](https://github.com/alanshurafa)**

</div>

> SQL views and runbook for monitoring source volumes, enrichment gaps, stalled queues, and knowledge graph coverage.

## What It Does

Adds 7 monitoring views to your brain database that answer the most common operational questions:

| View | What It Shows |
|------|---------------|
| `ops_source_volume_24h` | Thought counts per source in the last 24 hours |
| `ops_recent_thoughts` | Latest thoughts with type, source, enrichment status, and preview |
| `ops_enrichment_gaps` | Thoughts that haven't been enriched yet |
| `ops_type_distribution` | Type breakdown (all-time, 7-day, 24-hour windows) |
| `ops_sensitivity_distribution` | Sensitivity tier breakdown |
| `ops_stalled_entity_queue` | Queue items stuck or permanently failed (requires `schemas/entity-extraction`) |
| `ops_graph_coverage` | Entity extraction progress and coverage percentage (requires `schemas/entity-extraction`) |

Views 1-5 work with the base enhanced thoughts schema. Views 6-7 are wrapped in `to_regclass` guards, so the SQL file runs cleanly on any shape of install — missing optional tables produce a `NOTICE` and the corresponding view is skipped rather than failing.

## Prerequisites

- Working Daemonic Brain setup ([guide](../../docs/01-getting-started.md))
- **Enhanced thoughts schema** applied — install `schemas/enhanced-thoughts` (required for all views)
- Optional: `schemas/entity-extraction` for the stalled queue and graph coverage views (views 6-7)

## Steps

1. Review which monitoring views apply to your installed schemas.
2. Run `ops-views.sql` against your brain's database — `psql "$DATABASE_URL" -f recipes/brain-health-monitoring/ops-views.sql` (or Supabase's SQL Editor, if that is where it lives).
3. Verify the `ops_*` views were created successfully.
4. Query the views to establish a baseline health check.

### 1. Review the SQL File

Open `ops-views.sql` and check which views apply to your setup:

- **Views 1-5** (source volume, recent thoughts, enrichment gaps, type/sensitivity distribution): Work with any Daemonic Brain install that has the enhanced thoughts schema.
- **Views 6-7** (stalled queue, graph coverage): Require the `entity_extraction_queue` table from `schemas/entity-extraction`.

You do not need to comment anything out. Views 6-7 are wrapped in `to_regclass` guards; if the underlying tables are missing, the DO blocks emit a `NOTICE` and skip the view without aborting the file.

### 2. Run the SQL

Run `ops-views.sql` against your brain's database with `psql -f` (or paste it into the SQL client you use). All statements use `CREATE OR REPLACE VIEW`, so running multiple times is safe.

```bash
# Or via psql:
psql "$DATABASE_URL" -f ops-views.sql
```

### 3. Verify Views Exist

```sql
SELECT table_name
FROM information_schema.views
WHERE table_schema = 'public'
  AND table_name LIKE 'ops_%'
ORDER BY table_name;
```

You should see between 5 and 8 views depending on which schemas are installed.

### 4. Run Your First Health Check

```sql
-- How many thoughts arrived in the last 24 hours, by source?
SELECT * FROM ops_source_volume_24h;

-- How many thoughts are waiting for enrichment?
SELECT count(*) AS unenriched FROM ops_enrichment_gaps;

-- What's the type distribution?
SELECT * FROM ops_type_distribution;
```

## Runbook: What "Healthy" Looks Like

### Fresh Install (< 100 thoughts)

- `ops_source_volume_24h`: 0-10 thoughts, mostly from `mcp` or `rest_api`
- `ops_enrichment_gaps`: May show all thoughts if enrichment hasn't run yet — this is normal
- `ops_type_distribution`: Mostly `idea` (default type before enrichment)
- `ops_sensitivity_distribution`: All `standard` unless you've captured sensitive content

### Established Brain (1000+ thoughts)

- `ops_source_volume_24h`: Regular flow from expected sources. If a source drops to 0, check the capture pipeline.
- `ops_enrichment_gaps`: Should be near 0 if the enrichment pipeline is active. A growing backlog means enrichment is stalled.
- `ops_type_distribution`: Diverse types across `idea`, `decision`, `lesson`, `reference`, `person_note`, etc. If everything is `idea`, the classifier may not be running.
- `ops_sensitivity_distribution`: Mostly `standard` with some `personal`. A spike in `restricted` is worth investigating.
- `ops_graph_coverage`: `coverage_pct` should climb toward 100% over time. Stalled at a low percentage means nothing is processing the extraction queue: its vendored worker retired (SMD-3319), and the brain's own extract pass fills `ob1_entities` instead.
- `ops_stalled_entity_queue`: Should be empty. Items here need manual intervention (reset `processing` items, investigate `failed` items).

### Common Remediation Actions

| Symptom | Action |
|---------|--------|
| Source volume dropped to 0 | Check the capture integration (MCP server, REST API, webhook) |
| Large enrichment gap | Run the thought enrichment pipeline (`recipes/thought-enrichment`) |
| All types are "idea" | Verify the LLM classifier is configured (`OPENROUTER_API_KEY` set) |
| Stalled queue items | Reset with: `UPDATE entity_extraction_queue SET status = 'pending' WHERE status = 'processing' AND started_at < now() - interval '10 minutes'` |
| Failed queue items | Check `last_error` column. Common: LLM rate limits, empty content |
| Low graph coverage | Nothing in this repository processes this queue since its vendored worker retired (SMD-3319); the brain's own extract pass (`db/extract-entities.ts`, run by sleep) fills `ob1_entities` instead |

## Expected Outcome

After running the SQL, you should be able to query any `ops_*` view from the Supabase SQL Editor, your dashboard, or the REST API to get a real-time picture of your brain's health. These views are also available through PostgREST if you need to query them programmatically.

## Troubleshooting

**"relation ops_ingestion_summary does not exist"**
The ingestion summary view retired with `schemas/smart-ingest` when smart-ingest became a plugin (SMD-2690): the file no longer makes it. A brain that applied the file before keeps the view, over the old `public.ingestion_jobs`; `DROP VIEW public.ops_ingestion_summary` removes it. The [smart-ingest plugin](../../plugins/smart-ingest/)'s `get_job` reads a job.

**"relation ops_stalled_entity_queue does not exist" or "relation ops_graph_coverage does not exist"**
The `entity_extraction_queue` table isn't installed, so views 6-7 were skipped. Install `schemas/entity-extraction` and re-run `ops-views.sql`.

**Views return empty results**
This is normal for a fresh install with no thoughts. Capture a few thoughts first, then query the views.

**Permission denied on a view**
The file grants nothing (Daemonic Brain, SMD-1810 — upstream's `GRANT … TO service_role` lines are gone): the role that applied it owns the views, and a role other than the tables' owner is granted them by `bun db/migrate.ts --grant <role>` (`db/README.md`, "Grants for a capturing role", the **recipes** group).
