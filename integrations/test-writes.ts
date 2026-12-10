#!/usr/bin/env bun
/**
 * test-writes.ts — every vendored writer of a thought's content or vector goes
 * through the functions that own them, and leaves what they leave: since
 * SMD-3320 PR 3 took the last one it drove off the SQL shim, the files that
 * cannot run say what the rules assume, and this suite reads them.
 *
 * SMD-1228 (FORK.md change 69). Nine vendored files wrote `content` or
 * `embedding` on `thoughts` with a raw PostgREST update around update_thought
 * and the 3-argument upsert_thought — two MCP servers, three HTTP APIs, a
 * worker, a recipe's server, a recipe's paste-in snippet and a README's
 * sample — and so
 * left 003/018's fingerprint describing the old text, 021's label describing
 * the old vector and 022's chunk rows of the old vector under the new one.
 * scripts/check-consistency.ts check 10 holds the text; this proved the
 * behaviour: each writer that could run was driven as deployed against a real
 * Postgres carrying Daemonic Brain's schema, and the row it left was compared
 * with the row update_thought leaves for the same edit — the ticket's own
 * verify.
 *
 * SMD-1524 (FORK.md change 71) added the other door: eight vendored files
 * INSERTED a fresh row with content, or content and a vector, around the
 * 3-argument upsert_thought — a webhook receiver, a worker's first run, an
 * auditor's report, a recipe's example capture, two Python recipes and two
 * README samples — and so left 003's fingerprint NULL (016's trigger does not
 * fill it; the row invisible to dedup, a later capture of the text a twin) and
 * 021's label NULL (a vector of unknown model). The auditor was driven here
 * until SMD-3320 PR 3 made it a client of the REST core, which captures its
 * report (server-portable/test-rest-sql.ts [34] drives it); the receiver,
 * readwise-capture, is the readwise plugin's hook since SMD-2690, which
 * captures through the core; the rest are read (bio's first run left with
 * SMD-3319). Three more deployments write a raw row
 * into a database of their own, where the functions are not, and say so in
 * their headers and READMEs — they are check 10's counted exceptions, read here.
 * The text guards below are spelling-sensitive by design: a rewrite of a
 * read-only file that keeps the mechanism but respells the call fails one
 * assertion whose message names the mechanism, and the guard is updated with
 * the file — the cost of holding behaviour this suite cannot drive.
 *
 * SMD-1544 (FORK.md change 73) moved the bio worker from the read set to the
 * driven one (it left this suite with SMD-3319, a db/ script now, test-live [52]). Its source and profile queries filter on JSON paths
 * (`metadata->>generated_by`, `->>subject` …), which the SQL shim refused, so
 * in Daemonic Brain the worker answered 500 at its first query and everything
 * changes 69 and 71 gave its write paths was held by the text guards alone.
 * With the shim rendering the path — and handing a timestamp back as a
 * string, as PostgREST does, which the worker's prompt slices — the worker ran
 * here on both paths, until SMD-3319: the sources chosen by the filters, the first profile
 * through the 3-argument upsert_thought, the rewrite through update_thought
 * with the previous profile found through three path equalities and the
 * profile's own row kept out of its sources.
 *
 * SMD-1541 (FORK.md change 103) reads 008's row after every driven capture and
 * edit through change 69's servers (five then; one, agent-memory-api, from
 * SMD-1931, which retired the two REST gateways and the two MCP servers, to
 * SMD-2690, which made it a plugin; smart-ingest from SMD-2128 to SMD-2690). Their
 * headers said "the actor reaches
 * the audit (008)" and none passed one — the functions set `ob1.actor` only
 * from `p_actor` / `p_payload.actor` — so `thought_audit.actor_name` was NULL
 * for every write through them, as for the raw writes they replaced. It names
 * the key now: `principal.name`, since it authenticates through
 * `_shared/auth.ts` — `MCP_ACCESS_KEY` under this suite's legacy single key.
 * (A NAMED key's arm, which told the principal's name from a constant that
 * spells the legacy key's, left with agent-memory-api: the plugins name their
 * caller through the core, which their suites hold.) No actor carries a
 * source — the trigger (008; its body is 025's now) reads the row's own
 * `metadata.source`, so the column means the thought's origin on every row,
 * and a copy of it in the actor was indistinguishable from that fallback under
 * the mutant run — and every actor names the server as `via`, which the
 * trigger keeps in `actor_context`: the arm that holds the actor object's
 * arrival on every site. The `source` column is judged against the thought's
 * own `metadata.source`, which
 * is what the trigger writes when no actor names one: the arm fails for a
 * server that starts naming a source of its own (the first draft's server name
 * on an edit) and tolerates only a copy of the origin, the one case the rule
 * allows; server-portable/test-audit.ts holds the trigger itself.
 *
 * SMD-2110 and SMD-2128 drove smart-ingest here: its extraction trigger's
 * address, its write path through the 3-argument upsert_thought, its item
 * columns' uuid retype and its trust. It is the smart-ingest plugin since
 * SMD-2690, which writes through the core (test-plugin-ports.ts holds it).
 *
 * The writers were imported as modules and driven against a real Postgres —
 * Daemonic Brain's migrations, the enhanced-thoughts sidecar, the model
 * provider stubbed — until the last of them, the auditor, left the shim
 * (SMD-3320 PR 3). Its two suite-long guards went with the drive: no URL
 * built on SUPABASE_URL (SMD-2110) and no
 * header carrying the connection string (SMD-3875; the auditor's Referer,
 * test-rest-sql [34] asserts it). The suite needs no database now.
 *
 * A limit of the fixture that change 77 (SMD-1588) removed, said here for the
 * record: until then the SQL shim handed a JS number array to a `vector`
 * column as Bun's `String()` of it, so a vendored write that regressed to a
 * raw `.update({ embedding })` with a `number[]` failed at the shim ("invalid
 * input syntax for type vector") before this suite's column assertions —
 * loudly, but not where the labels say. The shim then bound a value by its
 * column's declared type, a `vector` column's as the JSON text Postgres
 * coerces, so that raw write succeeded here as it would over PostgREST, and
 * the assertions named the stale columns as the labels say.
 *
 *   bun test-writes.ts
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssert } from "../db/test-support.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const { assert, report } = createAssert();

// ── The files that cannot run here say what this test assumes ────────────────

console.log("\n[the files say what this test assumes]");
const spells = (rel: string, re: RegExp, what: string) => assert(re.test(readFileSync(join(ROOT, rel), "utf8")), `${rel} ${what}`);
// A paste-in snippet with free variables; a README's sample.
spells("recipes/provenance-chains/mcp-tools.ts", /"upsert_thought",\s*\{\s*p_content: content,\s*p_payload: \{[^}]*embedding_model: EMBEDDING_MODEL/s, "captures content, vector and label in one 3-argument upsert_thought");
spells("recipes/provenance-chains/mcp-tools.ts", /p_embedding: embedding,/, "…passing the vector as p_embedding");
spells("recipes/provenance-chains/mcp-tools.ts", /\.select\("id"\)\s*\.in\("id", wellFormed\)/s, "…and resolves each well-formed ref before the call, so a ghost parent is unresolved, not a refusal");
// The two capture samples are clients of the REST core since SMD-3216 PR 2 (the SQL shim retired): the edit goes
// through its update_thought, by the key the message was captured under, and the brain re-embeds the text.
spells("integrations/telegram-capture/README.md", /brain\.call\("update_thought", \{\s*id: key,\s*content: messageText,\s*metadata_patch: \{ edited: true, trust: "ingested" \},?\s*\}/s, "'s sample edits through the REST core's update_thought, by the message's key, declaring its trust again");
// SMD-1524: the Python recipe captures through the function, and the two README samples through the REST core's
// capture_thought since SMD-3216 PR 2 (the second Python recipe, local-ollama-embeddings' embed-local.py, retired
// with SMD-2138; the example capture, adaptive-capture-classification's, is the adaptive-capture plugin since
// SMD-3320).
spells("recipes/readwise-import/import-readwise.py", /for column in \("source_type", "type"\):\s*supabase\.table\("thoughts"\)\.update\(\s*\{column: thoughts\[0\]\[column\]\}\s*\)\.in_\("id", ids\)\.is_\(column, "null"\)\.execute\(\)/s, " writes each column over the batch's rows where it is NULL");
spells("recipes/readwise-import/import-readwise.py", /supabase\.rpc\(\s*"upsert_thought",\s*\{\s*"p_content": thought\["content"\],\s*"p_payload": \{\s*"metadata": thought\["metadata"\],\s*"embedding_model": EMBEDDING_MODEL,\s*(?:#[^\n]*\s*)*"event": \{"trust": "ingested"\},\s*\},\s*"p_embedding": thought\["embedding"\],/s, " stores each highlight through the 3-argument upsert_thought with its label");
spells("recipes/readwise-import/import-readwise.py", /ids\.append\(str\(data\["id"\]\)\)\s*if not data\.get\("existed"\):\s*fresh \+= 1\s*except BaseException as e:\s*loop_error = e\s*raise\s*finally:[\s\S]{0,1200}?if ids:\s*try:\s*for column in \("source_type", "type"\):\s*supabase\.table\("thoughts"\)\.update\(/s, "…and writes the enhanced columns once per column per batch, in a finally, so a refused reply leaves no half-shaped row behind it — the loop's own error staying the one raised");
spells("recipes/readwise-import/import-readwise.py", /if not data\.get\("id"\):[\s\S]{0,400}?raise RuntimeError\(/, "…and refuses a reply that names no id instead of skipping the row");
for (const sample of ["integrations/telegram-capture/README.md", "integrations/slack-capture/README.md"]) {
  // The capture call, its trust declared: a stranger's words in a chat are `ingested` (SMD-1724, review pass 1).
  spells(sample, /brain\.call\("capture_thought", \{\s*content: messageText,\s*source: "[a-z]+",\s*trust: "ingested",/s, "'s sample captures through the REST core's capture_thought, which embeds and labels the vector, its trust `ingested`");
  // No way back to a database client of its own (review pass 1: nothing held a shim import out).
  assert(!/compat\/supabase-sql|supabase-js|\.rpc\(/.test(readFileSync(join(ROOT, sample), "utf8")), `${sample}'s sample reaches no database client of its own: no SQL shim, no supabase-js, no rpc()`);
}
// The key inside the capture call itself, not anywhere in the README (review pass 1).
spells("integrations/telegram-capture/README.md", /brain\.call\("capture_thought", \{[^}]*\{[^}]*\},\s*client_key: key,\s*\}/s, "…keyed by its message, so a retried delivery returns the thought it saved");
// SMD-1541: the legacy key's name is the one auth.ts gives it, so one physical key reads the same in `actor_name`
// whichever server compared it; the arms above assert the one literal for every server driven, and this holds the
// spelling at its source — the auth.ts copy the principal servers import (test-auth.ts holds the copies byte-identical).
spells("integrations/_shared/auth.ts", /found = \{ name: "MCP_ACCESS_KEY", scope: "write"/, " names the legacy single key MCP_ACCESS_KEY");
// The one that owns its database says it bypasses the functions, in the file and in the README (schema-aware-routing's
// own project went with its fold into professional-crm, SMD-3320).
for (const [file, readme] of [["recipes/vercel-neon-telegram/src/lib/db.ts", "recipes/vercel-neon-telegram/README.md"]]) {
  spells(file, /ob1-fork \(SMD-1524\):[^\n]*raw (?:INSERT|insert), by design/, " says its raw insert is by design — a database of its own");
  spells(readme, /no content fingerprint/, " says what its rows lack");
}
// Every runnable file the three changes touched is driven above, or read: the headers name them.
// The bio worker, driven here since SMD-1544, is db/bio-profile.ts since SMD-3319 (test-live [52] drives it).
const DRIVEN: string[] = []; // repo-learning-coach's brain.ts retired (SMD-2923); agent-memory-api and smart-ingest are plugins (SMD-2690)
const TEXT_ONLY = ["recipes/provenance-chains/mcp-tools.ts"];
const DRIVEN_1524: string[] = []; // readwise-capture is the readwise plugin since SMD-2690; the auditor a REST client since SMD-3320 PR 3
const TEXT_ONLY_1524: string[] = []; // adaptive-capture-classification's example capture is the adaptive-capture plugin since SMD-3320
const BYPASS_1524 = ["recipes/vercel-neon-telegram/src/lib/db.ts"];
const DRIVEN_1544: string[] = [];
const DRIVEN_1541: string[] = []; // change 69's servers that held a key, agent-memory-api and smart-ingest, are plugins since SMD-2690, naming their caller through the core
// Every vendored .ts, read once; each ticket's rule tests the same texts. The suites beside the install in
// integrations/ (here since SMD-3747) are not vendored servers: they name the tickets they test.
const HEADED = [...new Bun.Glob("{recipes,integrations}/**/*.ts").scanSync({ cwd: ROOT })]
  .filter((f) => !f.includes("node_modules") && f !== "integrations/test-auth.ts" && f !== "integrations/test-writes.ts").map((f) => [f, readFileSync(join(ROOT, f), "utf8")] as const);
for (const [ticket, files] of [["SMD-1228", [...DRIVEN, ...TEXT_ONLY]], ["SMD-1524", [...DRIVEN_1524, ...TEXT_ONLY_1524, ...BYPASS_1524]], ["SMD-1544", DRIVEN_1544], ["SMD-1541", DRIVEN_1541]] as const) {
  const headed = HEADED.filter(([, text]) => new RegExp(ticket).test(text)).map(([f]) => f).sort();
  assert(headed.join() === [...files].sort().join(), `every .ts file that names ${ticket} is driven here or read here, and vice versa (${headed.join(", ")})`);
}
{
  assert(existsSync(join(ROOT, "scripts/check-consistency.ts")) && /function thoughtWritesAroundIn\(/.test(readFileSync(join(ROOT, "scripts/check-consistency.ts"), "utf8")),
    "scripts/check-consistency.ts check 10 holds the text of every file: no raw write of content or vector on thoughts");
}
report();
