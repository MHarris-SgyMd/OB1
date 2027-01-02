# Contributing to Daemonic Brain

## Before You Contribute

You need a working brain. If you haven't built one yet, start with the [setup guide](docs/01-getting-started.md). Every contribution you submit should be tested against your own instance first — don't submit something you haven't run yourself.

## Not a Developer? You Can Still Contribute.

You don't need to write code to contribute to Daemonic Brain. If you have a workflow, a use case, or an idea — that's a contribution. Here's how it works:

1. **Open a [Non-Technical Contribution](../../issues/new?template=non-technical-contribution.yml) issue.** Describe your idea, workflow, or knowledge in plain language. Screenshots and examples help.
2. **A community mentor picks it up.** They'll work with you to shape your idea into a contribution — writing the code, structuring the README, filling in the metadata.
3. **You get full credit.** Your name goes in the `author` field of `metadata.json` and in CONTRIBUTORS.md. The mentor is credited as a co-author in the PR.

This is a first-class path, not a workaround. Some of the best contributions come from people who use a brain daily but don't code.

**Other ways to contribute without code:**
- Report bugs or unclear documentation
- Suggest improvements to existing contributions
- Test someone else's recipe and confirm it works (or report what broke)
- Share use cases that could become future contributions

## What Goes Where

| Category | What belongs here | Examples | Open or Curated? |
| -------- | ----------------- | -------- | ---------------- |
| `extensions/` | Progressive builds that replace SaaS tools with agent-powered infrastructure | Household Knowledge Base, Meal Planning, Professional CRM | **Curated** — discuss with maintainers first |
| `primitives/` | Reusable concept guides referenced by multiple extensions | Row Level Security, Remote MCP Connection | **Curated** — must be used by 2+ extensions |
| `recipes/` | Step-by-step builds that add a new capability | Email import, ChatGPT import, daily digest, new capture workflows | Open |
| `schemas/` | Database table extensions and metadata schemas | CRM contacts table, taste tracker, reading list schema | Open |
| `integrations/` | Webhooks, capture sources and clients of the brain (a new surface on the brain is a plugin) | Discord bot, email handler, browser extension, calendar sync | Open |
| `skills/` | Reusable AI client skills and prompt packs | Meeting triage assistant, code review protocol, transcript processor | Open |
| `plugins/` | Operations, tables and GUI pages (declared; the operator GUI renders them, SMD-2280) added to the brain itself, served by its REST core and MCP server behind its own keys | The example plugin (a note pinned to a thought) | **Curated** — a plugin runs in the brain's process with its privileges |

### Extensions vs Primitives vs Recipes vs Skills

- **Extensions** are curated, ordered builds that form a progressive learning path. Each teaches new concepts through practical use. They include database schemas, MCP server code, and step-by-step instructions. If you want to propose a new extension, [open an issue](../../issues/new?template=extension-submission.yml) first.
- **Primitives** are reusable concept guides that get referenced by multiple extensions. They teach a pattern (like RLS or shared access) once, so extensions can link to them instead of re-explaining. A primitive should be referenced by at least 2 extensions. [Propose one here](../../issues/new?template=primitive-submission.yml).
- **Recipes** are standalone builds — they add a capability without being part of the learning path. No ordering, no prerequisites beyond a working brain. Open for community contributions.
  - Standalone means no recipe imports another recipe's files. Code two recipes need lives once, in `recipes/_shared/`, and both import it from there. That directory is not a contribution: it has no `metadata.json`, and holds only code two or more recipes use, with its tests.
  - Today it holds the LLM atomizer and an email-address parser, shared by `atomizer` and `gmail-smart-pull` (SMD-1317, SMD-4723).
  - No recipe runs the Claude CLI: an agent CLI fed untrusted text is not a text provider (SMD-5449). The atomizer's providers are the HTTP APIs. `scripts/check-consistency.ts` check 59 fails a JavaScript, TypeScript, Python or shell file under `recipes/` that reads `CLAUDE_CLI_PATH`, or starts `claude` by name in the shapes a spawn takes: a spawn call, an argv, a command string handed to an exec, or a shell command line. Naming the variable in a hint is fine. It is a heuristic: a spawn of a name held in a variable set elsewhere, or of a command assembled from parts, passes it.
- **Plugins** add operations to the brain itself (SMD-2310). A plugin is a manifest in `plugins/<name>/`, not a server: the brain's REST core and MCP server serve its operations behind the brain's own keys and scopes, and its tables live in a Postgres schema of its own. A contribution that would once have been its own MCP server with its own keys is a plugin now. See [plugins/README.md](plugins/README.md).
- **Skills** are standalone agent behaviors packaged as plain-text prompt/skill files. They are smaller than recipes: no full build required, just a reusable behavior you can install into Claude Code, Codex, Cursor, or a similar client. Open for community contributions.
- If a prompt/skill behavior is reusable across multiple contributions, its canonical home is `skills/`. Recipes and other contributions should depend on it with `requires_skills` instead of keeping the canonical copy in their own folder. Recipe-local `*.skill.md` files are still allowed for tightly coupled glue, but they are not the preferred pattern for reusable behavior.

Not sure where yours fits? Open a discussion issue first.

## Naming the product

The project is **Daemonic Brain**, and it grew out of Open Brain (SMD-1929). Name things in a contribution by one rule:

- **Daemonic Brain names the product,** and the system a contribution captures to and searches: "a working Daemonic Brain setup", "the Daemonic Brain capture tool", "capture it to Daemonic Brain".
- **One install is "a brain":** where the text means one install or one memory rather than the product, as in "a brain of your own", "each brain has its own keys", "search your brain".
- **Open Brain names only the origin:** where the text says the project grew out of it, in a link to upstream's repository or docs, in a credit or an attribution, in text quoted from upstream, and for upstream's own products and services (its Supabase `open-brain-rest` endpoint, say). OB1 used as the product's name follows the same rule. OB1 as a repository's name stays.
- **Identifiers stay as they are until SMD-3771 decides them.** These are the `OB1_*` settings, the `ob1-*` images, the `ob1_` SQL, the connector's server name and the compose project (`open-brain`), tool names such as `mcp__open-brain__capture_thought`, the `open-brain` tag and `requires.open_brain` in `metadata.json`, paths such as `.ob1/`, and repository names in URLs.
- **A contribution's credit stays its author's:** a `metadata.json` `author` is never changed.

## Required Files

Every contribution lives in its own subfolder under the right category (e.g., `recipes/my-cool-recipe/` or `skills/my-cool-skill/`) and must include:

- **`README.md`** — What it does, prerequisites, step-by-step setup, expected outcome, troubleshooting
- **`metadata.json`** — Structured metadata (see template below)
- **Your actual code** — SQL files, server code, frontend code, config files, whatever it takes
- **Dependencies** — a server in `recipes/` or `integrations/` that imports only `hono` and `zod` (no MCP server: new operations on the brain are a plugin, and test-auth fails a vendored MCP server, SMD-3747) needs no install of its own: it resolves `integrations/`' pinned install: an integration from under it, a recipe through the committed `recipes/node_modules` link. Anything else goes in a `package.json` in your own folder, created by hand before you install (`{}` is enough; `bun init` also writes a tsconfig, an index.ts and more): `bun add` and npm both write the nearest `package.json` above, which in `integrations/` is the test install (`integrations/test-auth.ts` fails any package there beyond the pinned stack). CI installs only `integrations/`: a server added to `integrations/test-auth.ts`'s `SERVERS` that needs more than the stack also needs a `bun install --frozen-lockfile` step for its folder in each `brain-checks.yml` job that runs the suites, or its import fails with `Cannot find package`. Once `integrations/` is installed, npm run in a `recipes/` folder with no `package.json` installs into `recipes/` itself: it replaces the link with a real `node_modules` and writes a stray `recipes/package.json` and `recipes/package-lock.json`, which breaks every recipe server. To recover, delete those three and run `git restore recipes/node_modules`.
- **NO credentials, API keys, or secrets.** The automated review will reject them. Use environment variables and document what the user needs to set.

## README Standards

Your contribution's README must include these sections:

1. **What it does** — 1-2 sentences. What capability does this add to Daemonic Brain?
2. **Prerequisites** — What the user needs before starting (e.g., "Working Daemonic Brain setup," "OpenRouter API key," "Node.js 18+")
3. **Step-by-step instructions** — Numbered steps, copy-paste ready where possible. Don't skip steps. Don't assume knowledge that isn't in the prerequisites.
4. **Expected outcome** — What should the user see when it's working? Be specific.
5. **Troubleshooting** — At least 2-3 common issues and how to fix them.

### Visual Formatting Requirements

These patterns are required for **extensions** and strongly recommended for all other contributions. They match the [Getting Started guide](docs/01-getting-started.md) and make guides scannable, beginner-friendly, and consistent across the repo.

**Step badges** — Every major step gets a [shields.io](https://shields.io) badge as its header. Sub-steps get inverted badges (colored label, grey title). Pick one color per guide and use it consistently. See the extension template for the exact URL format.

```markdown
<!-- Main step badge -->
![Step 1](https://img.shields.io/badge/Step_1-Create_the_Database_Tables-1E88E5?style=for-the-badge)

<!-- Sub-step badge (inverted: color on left, grey on right) -->
![1.1](https://img.shields.io/badge/1.1-Create_the_Tables-555?style=for-the-badge&labelColor=1E88E5)
```

**Verification checkpoints** — Every step ends with a `✅ **Done when:**` line telling the user exactly what to check before moving on.

**Collapsible SQL blocks** — Wrap SQL in `<details>` with a descriptive summary so the page stays scannable:

```markdown
<details>
<summary>📋 <strong>SQL: Description here</strong> (click to expand)</summary>

\```sql
-- your SQL here
\```

</details>
```

**GitHub alert callouts** — Use these for warnings, tips, and critical information:

```markdown
> [!CAUTION]    ← Stop-and-read-this-now errors
> [!WARNING]    ← Things that can go wrong
> [!IMPORTANT]  ← Required steps that are easy to skip
> [!TIP]        ← Helpful but optional context
> [!NOTE]       ← Additional background information
```

**Numbered commands** — When a step has 2+ commands that must run in order, number them with bold labels:

```markdown
**1. Apply the schema:**
\```bash
psql "$DATABASE_URL" -f recipes/my-recipe/schema.sql
\```

**2. Run the server:**
\```bash
PORT=8787 BRAIN_URL='https://<brain-host>/api' BRAIN_KEY='…' MCP_ACCESS_KEYS='…' bun --no-install recipes/my-recipe/index.ts
\```
```

**GRANT step** — Every contribution that creates tables MUST say how a role other than the tables' owner is granted them, because nothing grants the connecting role anything by default (`db/README.md`, "Grants for a capturing role"). The recipes in this tree list their tables in `ROLE_GRANTS.recipes` (`db/grants.mjs`) and their SQL file in `CONTRIB_SCHEMA_FILES` (`db/test-support.ts`), so `bun db/migrate.ts --grant <role>` grants their tables to the role along with the core tables (SMD-1810). An extension is a plugin, and its tables are made under its own role (SMD-2311); the `extensions` group is retired. A contribution that cannot do that gives the lines by hand:

```sql
grant select, insert, update, delete on table public.your_table to your_role;
```

### Extension-Specific Requirements

- **"Why This Matters"** section leading with the human pain point
- **"Learning Path"** table showing position in the 6-extension sequence
- **"What You'll Learn"** listing new concepts introduced
- **"Cross-Extension Integration"** prominently documenting connections to other extensions
- **"Next Steps"** linking to the next extension
- **Tool audit link** — Any extension or integration that exposes MCP tools must link to the [MCP Tool Audit & Optimization Guide](docs/05-tool-audit.md) in its "Next Steps" or closing section. This helps users manage their tool surface area as they add extensions. The link is checked by the automated review.
- **MCP tool annotations** — Any extension or integration that exposes MCP tools must mark read-only tools with `annotations: { readOnlyHint: true }` and write tools with `annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: false }` unless the tool really can touch arbitrary external resources or destroy data. ChatGPT uses this metadata to distinguish read tools from write actions.
- **New operations are a plugin, not a server** — A contribution that adds operations to the brain is a plugin (`plugins/<name>/`, see **Plugins** below): it has no server or keys of its own, and no database connection but the one the brain gives it. The vendored servers already under `integrations/` and `recipes/` keep their shape until they port (SMD-2690, SMD-2101; the extensions ported with SMD-2311): each is one HTTP process that runs under `bun <file>` and is connected by URL — the key as `?key=` on it, or in an `x-brain-key` header. Do NOT write a stdio server, a `claude_desktop_config.json` entry, or a server a client spawns. A change to one keeps its tests importing it: its entry in `SERVERS` in `integrations/test-auth.ts` (the comment above it lists the entry's fields; `LIVE` derives from it for a server that authenticates through `_shared/auth.ts`) — the suite refuses such a server it does not start — and its writes driven where it runs (the auditor's in `server-portable/test-rest-sql.ts` [34], through the REST core). See [Run a Vendored Server](primitives/deploy-remote-mcp/) for that pattern.

**Plugins** additionally require (curated: discuss with maintainers first):
- A manifest in `index.ts` built with `server-portable/plugin-sdk.ts`, imported and listed in `plugins/registry.ts`, its `name` the directory's
- Each operation's scope (`read`, `capture` or `write`), REST method and path, zod input and output, the core operations it calls (`calls`, each within its scope), and a handler that reaches the brain's thoughts through `ctx.call`, within those calls, and its own tables through `ctx.db` alone; or, in place of the handler, one of its n8n workflows
- Its tables, if any, as `migrations/NNN_name.sql`, which the migrator runs as the plugin's own role in its own schema
- A README saying how to turn it on (`OB1_PLUGINS`) and what each operation answers
- Tests over the REST core with the plugin enabled, as `server-portable/test-plugins.ts` and `test-plugins-sql.ts` drive the example
- Check 31 of `scripts/check-consistency.ts` passing (an accident guard, not a sandbox: review is the control): no core table, no other schema, no role, session or transaction change in its SQL; no import but the SDK, its own `.ts` files and its `workflows.json`; no global past `ctx` (`fetch`, `process`, `Bun` and their kin); and any n8n workflow it ships (`workflows/*.json`) is declared in its `workflows.json` and keeps the rules in `plugins/README.md`'s "A plugin's workflows"
- Check 41 passing: its SQL names the columns it reads from its own tables and functions, never `*` or `RETURNING *`, so a server left running across a migration that adds a column keeps working (SMD-3302)

**Primitives** additionally require:
- **"Extensions That Use This"** section listing which extensions reference this primitive

**Skills** additionally require:
- At least one plain-text skill artifact (`SKILL.md`, `*.skill.md`, or `*-skill.md`)
- **"Supported Clients"** section listing which AI tools the skill is designed for
- **"Installation"** steps showing exactly where the file goes
- **"Trigger Conditions"** explaining when the skill should fire
- Plain-text, reviewable source files only. Do not submit zipped/exported skill bundles in `skills/`.

**Dependency declarations**:
- If a contribution depends on a canonical skill in `skills/`, declare it in `metadata.json` via `requires_skills`
- If you declare `requires_skills`, your README must link to `skills/<slug>/` so users can install the dependency before following the rest of the guide
- Keep reusable skill behavior in `skills/`. Use recipe-local skill files only when they are tightly coupled to that one contribution and not intended for reuse

Check the `_template/` folder in each category for a starter README. The extension template holds both halves of an extension: the guide (`README.md`, `metadata.json`) and its plugin's code (`plugin/`: `index.ts`, `migrations/`, its own README and metadata), with `AGENT_SPEC.md` for an AI assistant generating one.

## metadata.json

Every contribution needs a `metadata.json` file. Here's the template:

```json
{
  "name": "Email History Import",
  "description": "Import your Gmail email history into your brain as searchable thoughts with sender, subject, and date metadata.",
  "category": "recipes",
  "author": {
    "name": "Matt Hallett",
    "github": "matthallett"
  },
  "version": "1.0.0",
  "requires": {
    "open_brain": true,
    "services": ["Gmail API"],
    "tools": ["Node.js 18+"]
  },
  "requires_skills": [],
  "connectors": ["gmail"],
  "tags": ["email", "gmail", "import", "history"],
  "difficulty": "intermediate",
  "estimated_time": "30 minutes",
  "created": "2026-03-10",
  "updated": "2026-03-10"
}
```

**Required fields:** `name`, `description`, `category`, `author` (with `name`), `version`, `requires.open_brain` (must be `true`), `tags` (at least 1), `difficulty` (one of: `beginner`, `intermediate`, `advanced`), `estimated_time`

**Optional fields:** `author.github`, `requires.services`, `requires.tools`, `requires_skills`, `connectors`, `created`, `updated`

**Additional structured dependency fields:**
- `requires_skills` — array of skill slugs this contribution depends on (e.g., `["auto-capture"]`). Use this when the reusable behavior lives in `skills/<slug>/`
- `requires_primitives` — array of primitive slugs this contribution depends on (e.g., `["rls", "remote-mcp"]`)
- `connectors` — array of the external systems this contribution reads from or delivers to, as the vendor keys of [`docs/connector-registry.json`](docs/connector-registry.json) (e.g., `["gmail"]`, `["telegram", "google-calendar"]`). Leave it empty (as the templates ship it) or omit it for a contribution that touches no external system; a non-empty list means the contribution is classified in the registry (see "Connectors" below)

**Extension-specific fields:**
- `learning_order` — integer position in the extension learning path (1-6)

Example for an extension:

```json
{
  "name": "Meal Planning",
  "description": "Recipes, weekly meal plans, and the shopping lists made from them.",
  "category": "extensions",
  "author": {
    "name": "Nate B. Jones",
    "github": "NateBJones"
  },
  "version": "1.0.0",
  "requires": {
    "open_brain": true,
    "services": [],
    "tools": ["Node.js 18+"]
  },
  "requires_primitives": ["rls", "remote-mcp"],
  "learning_order": 4,
  "tags": ["meal-planning", "recipes", "shopping", "rls"],
  "difficulty": "intermediate",
  "estimated_time": "1 hour",
  "created": "2026-03-12",
  "updated": "2026-03-12"
}
```

Example for a recipe that depends on a reusable skill:

```json
{
  "name": "Auto-Capture Protocol",
  "description": "Workflow guidance for automatically storing evaluated ideas and session summaries in your brain at session close.",
  "category": "recipes",
  "author": {
    "name": "Your Name",
    "github": "your-github-username"
  },
  "version": "1.0.0",
  "requires": {
    "open_brain": true,
    "services": [],
    "tools": ["Claude Code or similar AI coding tool"]
  },
  "requires_skills": ["auto-capture"],
  "tags": ["capture", "workflow", "session-close"],
  "difficulty": "beginner",
  "estimated_time": "10 minutes"
}
```

## PR Format

**Title:** `[category] Short description`
- Example: `[recipes] Email history import via Gmail API`
- Example: `[schemas] CRM contacts table with interaction tracking`
- Example: `[extensions] Household Knowledge Base`
- Example: `[primitives] Row Level Security guide`
- Example: `[skills] Panning for Gold standalone skill pack`

**Description must include:**
- What the contribution does
- What it requires (services, tools)
- Confirmation that you tested it on a brain of your own

## Commit messages (the project's own changes)

Commits to the project's own code follow a small grammar, checked by `commitlint`
(SMD-1808) — not Conventional Commits (SMD-1804 declined it), just the house shape:

- `[<category>] <subject>`, where `<category>` is one of the PR categories above
  plus `core`, `docs`, `resources`. `[core]` is a change to the project itself.
  `[fork]`, its name until SMD-3765, is still accepted, so a branch begun before
  the rename lints as it did; new commits say `[core]`.
- A `[core]` subject ends in its ticket, `(SMD-NNNN)` — the `ticket-ref` rule (a
  warning).
- On a review-pass commit, every finding bullet in the body carries a
  `(caught: <how it was found>)` tag — the `caught-tag` rule (a warning) — so
  `scripts/mechanism-yield.ts` can count what each pass caught. A tag is the
  last thing on its bullet, a period at most after it, and names one of the
  five mechanisms MAINTAINING.md gives — `caught-tag-last` and
  `caught-tag-known`, errors (SMD-2076). Subjects have no length limit; they
  are sentences by design.

It runs in CI on every PR (the `commit-lint` job) and, opt-in, before each commit
locally: `bun scripts/install-hooks.ts` (undo with `--uninstall`). Merge commits
are ignored. The config is `scripts/commitlint.config.ts`.

## Changelog & versioning (the project's own changes)

Daemonic Brain is versioned `MAJOR.MINOR.PATCH` — plain SemVer from 2.0.0; 1.0.0 to
1.9.0 carried `+upstream.<sha>` — and the rules are in
[`MAINTAINING.md`](MAINTAINING.md)'s "Versioning" section. A change to the
project's own code, as
opposed to a vendored contribution, records itself as a **release fragment** rather
than by editing a hand-numbered FORK.md section:

- **Every PR that touches `db/migrations/`, `server-portable/`, `rest-client/`, `mcp-server/`, `dashboard/`, `plugins/`, `evals/` or `jev/` ships a
  fragment**, `changes/smd-NNNN.md` (see [`changes/README.md`](changes/README.md)
  for the shape). It carries the Keep a Changelog `type`, the `bump` the change
  deserves (a `patch` may not add a migration — a migration is at least a MINOR),
  the tickets and migrations it touches, a one-to-three-line changelog entry, and
  the record itself in the shape `changes/README.md` gives — at most 150 lines,
  citing tickets, migrations and existing change numbers, never a number of its
  own, which the release step assigns. One pull request of a ticket that lands
  as several may ship a fragment of its own, `changes/smd-NNNN-<piece>.md`, and
  does when the ticket's record has no room left (SMD-4630). A fragment needs no edit to the index in
  `changes/README.md`, which lists numbered changes alone (SMD-2084). CI holds
  this: the `Repo consistency` job's landing check (`scripts/check-landing.ts`) refuses a
  PR whose change in those directories, test files (`test-*.ts`, `*.test.ts`)
  and Markdown aside, comes with no fragment added or modified; the refusal
  names the files that asked (SMD-1857). The one landing that passes without a fragment is a release
  cut, which records itself in `releases.json` instead (SMD-1860). It also
  refuses a PR whose merge changes a numbered record a release carries, as a
  merge does when a release numbered the record the PR adds to: that PR ships
  its slice as a new fragment instead (`changes/README.md`; SMD-4656).
- **A removal names its side of the version contract.** This applies to a
  fragment that removes or renames a URL, route, port or setting in a file a
  release ships, a flag or named value of a command a shipped image runs, or
  that deletes vendored code. It says in one sentence which
  side of the contract the change falls on (MAINTAINING.md, "Versioning", "What
  the version contract covers"; SMD-2687). Inside the contract it is a `major`.
  Maintainer tooling and vendored code are outside it, so there it is a `minor`,
  with an **Upgrading:** line in the changelog entry.
- The release step assembles the accumulated fragments into numbered change
  files (`changes/NNN-<slug>.md`), `changes/README.md`'s index and `CHANGELOG.md`
  in one commit, after the commit that bumps the version and adds its migration;
  the maintainer tags the merge and `.github/workflows/release.yml` publishes the
  images and the release (MAINTAINING.md, "Cutting a release"). **Do not
  hand-number a new change file or edit `CHANGELOG.md` by hand.** (Changes
  1–103 predate this and keep their numbers; a `### N.` section in
  MAINTAINING.md or FORK.md is refused by `check-consistency`.)
- A migration inside a released range is **frozen** — append a new migration file
  rather than editing an old one; `check-consistency` enforces it.
- A new migration, like a cut, moves what the server reports about itself: rerun
  `bun scripts/gen-version.ts`, which regenerates `server-portable/version.ts`
  (the tree's last migration, the version and its release range);
  `check-consistency`'s 17e names the command when the file is stale.

`check-consistency` validates every fragment and the changelog shape, so a PR
that gets this wrong fails CI at one place.

## Connectors: a contribution that touches an external system

A recipe or integration that reads from or delivers to an external system — a
mailbox, a chat, an export archive, a highlights service, a wiki, a calendar —
is a **connector capability** and is classified in
[`docs/connector-registry.json`](docs/connector-registry.json) by the five
facets [`docs/connector-taxonomy.md`](docs/connector-taxonomy.md) defines
(family × transport × direction × cardinality × round-trip, plus the fetcher).
Declare the connectors in your `metadata.json` — `"connectors": ["gmail"]`, the
registry's vendor keys — and name the vendor's service in `requires.services`,
one external system per entry, its name first (a model provider it also uses is
its own entry, not a parenthetical); add the artifact and its capabilities to
the registry; add the vendor under `connectors` with the direction the
capabilities derive; run `bun scripts/connector-registry.ts` to refresh the
spec's tables. `check-consistency` check 19 holds the declaration and the
registry equal, so the PR fails at one place until it is classified. Under the
declaration sits a net for a contribution that declared nothing — its services
(when the vendor is named first), its tags and the disposition table — which is
a net, not a parser: "OpenAI or Notion" reads as a provider. Declare
`connectors`; do not rely on the net. An artifact the net marks that only looks
external (a recipe tagged `email` that reads mail the brain already holds) is
excused in the registry by name, with a reason.

## The Review Process

1. You submit a PR
2. An automated GitHub Action checks machine-readable rules (see below)
3. If the automated check passes, a human admin reviews for quality, clarity, and safety
4. Expect 2-5 business days for human review

## What Gets Rejected

- Contains credentials, API keys, or secrets
- Requires paid services with no free-tier alternative
- Poorly documented (missing README sections, unclear instructions)
- Duplicates an existing contribution without meaningful improvement
- Modifies the brain's core (the `thoughts` table structure, the core MCP server) — core changes are the maintainer's, made through a ticket, not a contribution

## Contributor Ladder

As you contribute, you'll progress through these levels. Every level is achievable through technical or non-technical contributions.

| Level | What it means | How you get here |
| ----- | ------------- | ---------------- |
| **Community Member** | You use Daemonic Brain and participate in discussions | Show up — ask questions, report bugs, share ideas |
| **Contributor** | You've had at least one contribution merged (code or non-code) | Submit a PR (or have a mentor submit one with your attribution) that gets merged |
| **Regular** | You're a consistent, trusted contributor | 3+ merged contributions, or sustained help reviewing/testing others' work |
| **Maintainer** | You help review PRs, mentor new contributors, and shape the project | Invited by existing maintainers based on sustained, quality involvement |

Non-code contributions count at every level. Testing recipes, mentoring non-technical contributors, improving documentation, and triaging issues all count toward progression.

## The Automated Review Rules

Every PR is checked against these rules. All must pass before human review.

1. **Folder structure** — Contribution is in the correct category directory (`recipes/`, `schemas/`, `integrations/`, `skills/`, `primitives/`, `extensions/`)
2. **Required files** — Both `README.md` and `metadata.json` exist in the contribution folder
3. **Metadata valid** — `metadata.json` parses as valid JSON and passes the repo JSON Schema
4. **No credentials** — No API keys, tokens, passwords, or secrets in any file
5. **SQL safety** — A `.sql` file must never destroy existing rows: no `DROP TABLE`, `DROP DATABASE`/`DROP SCHEMA`/`DROP OWNED`, `TRUNCATE`, or `DELETE FROM` without a `WHERE` of its own. `check-consistency` check 21 reads every `.sql` for these as statements — a `--` comment quoting one is not a hit, a trigger that refuses one (`BEFORE TRUNCATE ON …`) is the rule applied, a `DELETE` with its `WHERE` on the next line is qualified — and names the file and line. No modifications to core `thoughts` table columns (adding columns is fine, altering/dropping existing ones is not; check 5)
6. **Category-specific artifacts** — `recipes/` have code or detailed instructions, `schemas/` have SQL files, `integrations/` have code files, `skills/` have at least one plain-text skill file, `primitives/` have substantial READMEs (200+ words), `extensions/` have both SQL and code files
7. **PR format** — Title starts with `[recipes]`, `[schemas]`, `[integrations]`, `[skills]`, `[primitives]`, or `[extensions]`
8. **No binary blobs** — No files over 1MB, no `.exe`, `.dmg`, `.zip`, `.tar.gz`
9. **README completeness** — Contribution README includes Prerequisites, step-by-step instructions, and expected outcome sections
10. **Contribution dependencies** — If a contribution declares `requires_primitives` or `requires_skills`, those folders must exist in the repo and be linked in the README
11. **LLM clarity review** — *(Planned for v2)* Automated check that instructions are clear and complete
12. **Scope check** — All changes are within the contribution folder(s)
13. **Internal links** — All relative links in READMEs resolve to existing files
14. **Plugins and the vendored-server pattern** — New operations are a plugin (`plugins/<name>/`): its SQL runs as roles that hold nothing on the core, and check 31 guards its code (no core table or other schema in its SQL, no role or transaction change, no import past the SDK and its own files). Every vendored recipe and integration server still to port is one HTTP process that runs under `bun <file>` and is reached by URL; its tests import it (an entry in `integrations/test-auth.ts`'s `SERVERS` list — the suite refuses a server that authenticates through `_shared/auth.ts` and that it does not start). No `claude_desktop_config.json`, no stdio servers, no `Deno` (check 11). See [plugins/README.md](plugins/README.md) and [Run a Vendored Server](primitives/deploy-remote-mcp/)
15. **Tool audit link** — Extensions and integrations must link to the [MCP Tool Audit & Optimization Guide](docs/05-tool-audit.md) in their README. This ensures users are aware of tool surface area management as they add capabilities
16. **MCP tool annotations** — Read-only tools include `readOnlyHint: true`; write tools include `readOnlyHint: false`, `openWorldHint`, and `destructiveHint`
