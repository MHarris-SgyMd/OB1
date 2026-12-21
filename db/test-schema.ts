#!/usr/bin/env bun
/**
 * test-schema.ts — apply db/migrations/*.sql to a real Postgres and assert the result.
 *
 * Uses PGlite by default: actual PostgreSQL 17 compiled to WASM, running
 * in-process with real pgvector. No daemon, no container, no network — so this
 * runs in CI as easily as it does locally, and it is the same query planner and
 * the same operators that a managed Postgres would use.
 *
 * What it protects: the core schema currently exists as prose inside
 * docs/01-getting-started.md, where nothing can execute it and nothing can check
 * it. These migrations are that DDL made applicable, and this file proves they
 * apply, are idempotent, and behave the way the guide describes.
 *
 * Run: bun db/test-schema.ts
 * On PostgreSQL 16, the stack's server, as CI's db-schema-pg job runs it (SMD-5549), from the repository's root:
 *   db/with-postgres.sh env OB1_SCHEMA_ENGINE=postgres bun db/test-schema.ts
 * db/suite-database.ts says what the engine setting does; a part alone takes it too.
 *
 * The sections are in parts (SMD-4732): db/test-schema/part-N.ts, each on a
 * database of its own, the helpers they share in db/test-schema/support.ts. This
 * file holds no section: it runs the parts in order and reports one total.
 *
 * A new migration's section goes at the end of the last part, the open tail:
 * today db/test-schema/part-6.ts, above its `partEnds`. What the section uses
 * goes in that part's imports and its `brainHelpers(db)` line; the db typecheck
 * names a name missing from either. A section reads a path from its part's
 * place, db/test-schema/: a migration as `join(MIGRATIONS, file)`, db/ as
 * `HERE`, a module of db/ as `../x`, and one beside db/ (server-portable/,
 * evals/) as `../../x`, in an import or an `import()` alike.
 *
 * Every `.ts` file in db/test-schema/ but support.ts is a part: a helper the
 * sections share goes in support.ts.
 *
 * Before the last part reaches 1 MB, the agent runner's file gate (SMD-4967),
 * start part N after it (parts 1 to 5 were cut at about 500 KB each):
 * - Its file, db/test-schema/part-N.ts, holds in order: a docblock naming its
 *   range; the imports its sections use, as the part before it writes them
 *   (`./support.ts`, partBrain and partEnds among its names);
 *   `const db = await partBrain(import.meta.url);`; a `brainHelpers(db)` line
 *   naming the helpers its sections use; the sections; and
 *   `await partEnds(db, import.meta);` last.
 * - Its `await import("./test-schema/part-N.ts");` goes below part N-1's
 *   here, with its `await`, under a `// Sections [a] on: part N, …` comment;
 *   the comment above part N-1's then names its last section, as the ones
 *   before it do. suiteEnds() fails a row for a part that did not open, and for
 *   one that opened and did not end.
 * - The open tail moves to part N: its docblock says so, as part N-1's did, and
 *   part N-1's names its range in its place; the comment above part N-1's
 *   import here drops "the open tail", and this header's "today" names part N.
 * - Run the new part alone (`bun test-schema/part-N.ts`) and the whole suite.
 * - Citations of a section elsewhere (`test-schema [N]`, `db/test-schema.ts [N]`)
 *   name the suite and stay: this file runs every part, and the log names
 *   each part's file above its sections.
 * - The checker's entries that name files say which part names them (checks 47
 *   and 54); stage the new file before running the checker, which reads git's
 *   index; and the pull request's record says what moved.
 */

import { EMBEDDING_DIM } from "./config.mjs";
import { suiteEnds } from "./test-schema/support.ts";

// Sections [1]–[43]: part 1, on the brain its [1] builds.
await import("./test-schema/part-1.ts");

// Sections [44]–[59]: part 2, on a brain of its own.
await import("./test-schema/part-2.ts");

// Sections [60]–[94]: part 3, on a brain of its own.
await import("./test-schema/part-3.ts");

// Sections [95]–[122]: part 4, on a brain of its own.
await import("./test-schema/part-4.ts");

// Sections [123]–[142]: part 5, on a brain of its own.
await import("./test-schema/part-5.ts");

// Sections [143] on: part 6, the open tail, on a brain of its own.
await import("./test-schema/part-6.ts");

// The suite's total is published to the wiki's Test-counts page on a push to
// main (SMD-3614), where db/README.md quoted it and a [doc] check held it to
// the run's (SMD-1805). suiteEnds first fails a row for any part that did not
// run to its end (SMD-4732).
await suiteEnds(`width ${EMBEDDING_DIM}`);
