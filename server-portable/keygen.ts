#!/usr/bin/env bun
/**
 * keygen.ts — mint an access key.
 *
 * Prints the key once and the config line to store. The key itself is never
 * written anywhere, and the server only ever holds its hash, so this output is
 * the only chance to copy it.
 *
 *   bun keygen.ts --name laptop  --scope write
 *   bun keygen.ts --name chatgpt --scope read
 *   bun keygen.ts --name session-hook --scope capture   # may add a thought, and state a priority on its own (SMD-1298, SMD-3664)
 *   bun keygen.ts --name mcp-forwarder --scope forward  # no caller's; names who forwarded a client's key (SMD-2284)
 *   bun keygen.ts --name run-example --scope run        # no caller's; n8n's for one plugin's runs, listed for a plugin whose workflows provisioning loads (SMD-5501, SMD-5502)
 *   bun keygen.ts --name coordinator --scope coordinate # no caller's; the coordinator's, for its report of a run's end (SMD-5501), read by its dispatch as OB1_COORDINATE_KEY (SMD-5504); no stack needs one until the REST core sends a dispatch (SMD-5503)
 */

import { randomBytes } from "node:crypto";
import { hashKey, SCOPES, type Scope } from "./auth.ts";

const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };

const name = flag("name");
const scope = flag("scope") ?? "read";

if (!name || !/^[A-Za-z0-9_-]+$/.test(name)) {
  console.error(`usage: bun keygen.ts --name <client> [--scope ${SCOPES.join("|")}]`);
  console.error("  name must be [A-Za-z0-9_-]+ (it becomes part of the config line)");
  process.exit(2);
}
if (!(SCOPES as readonly string[]).includes(scope)) {
  console.error(`--scope must be one of ${SCOPES.join(", ")}, got "${scope}"`);
  process.exit(2);
}
const minted: Scope = scope as Scope;

const key = randomBytes(32).toString("hex");

console.log(`\n  Key for "${name}" (${scope}) — shown once, not recoverable:\n`);
console.log(`    ${key}\n`);
console.log(minted === "coordinate"
  ? `  Its line for MCP_ACCESS_KEYS, for a stack whose coordinator dispatches runs (the hash, never the key):\n`
  : minted === "run"
  ? `  Its line for MCP_ACCESS_KEYS, for a plugin whose n8n workflows provisioning loads (the hash, never the key):\n`
  : `  Add this line to MCP_ACCESS_KEYS (the hash, never the key):\n`);
console.log(`    ${name}:${scope}:${hashKey(key)}\n`);
if (minted === "read") {
  console.log(`  Read-only: the tools that write (capture_thought, update_thought,`);
  console.log(`  delete_thought; an extension's add/update tools) are not registered for`);
  console.log(`  this key, so they do not appear in tools/list. Safe for a URL-embedded connector.\n`);
} else if (minted === "capture") {
  console.log(`  Capture-only: capture_thought, set_priority and clear_priority on a thought`);
  console.log(`  this key captured, and the open-item writers on an item it opened, are the`);
  console.log(`  tools registered for it — no search, no update of a thought, no delete. For a`);
  console.log(`  hook or a pipeline that adds thoughts from a machine you do not sit at: a leak`);
  console.log(`  of this key can add, rank and track what it added, not read.\n`);
} else if (minted === "forward") {
  console.log(`  Forward: this key calls no tool — every server refuses it as a`);
  console.log(`  caller. It is for the MCP server's own use when it forwards a client's key to`);
  console.log(`  the REST core, in the x-brain-forwarder header: the client's key decides what`);
  console.log(`  the request may do, this one names who carried it (act). Never a client's:`);
  console.log(`  beside a caller's key it is answered that key's refusals and captures whole,`);
  console.log(`  the words the MCP server says them in, which REST withholds from the key alone.`);
  console.log(`  Alone in that header it asks one thing, whether callers still stand: a leak`);
  console.log(`  of this key lets its holder, inside the stack, learn of any key's digest`);
  console.log(`  whether that key is revoked or still listed, and of any caller's name whether`);
  console.log(`  an operator has ordered its listen streams ended (SMD-4493).`);
  console.log(`  Use a name no key has had: the registry reads a known name as a rotation.\n`);
} else if (minted === "run") {
  console.log(`  Run: this key calls no tool — every server refuses it as a caller. It is for`);
  console.log(`  n8n, on the run path the coordinator's record draws (SMD-3215, SMD-3477), one`);
  console.log(`  key per plugin, held by that plugin's workflows alone (SMD-5535). The REST`);
  console.log(`  core reads it in two places (SMD-5501): beside an open run's id, where the`);
  console.log(`  pair is that run's caller, held to the run's bound, and at the fetch of a`);
  console.log(`  run's input. Alone it grants nothing. Never a client's.`);
  console.log(`  List it only for a plugin whose n8n workflows provisioning loads: the key in`);
  console.log(`  OB1_RUN_KEYS as <plugin>=<key>, this line in MCP_ACCESS_KEYS, then recreate the`);
  console.log(`  REST core (plugins/README.md, "Loading into n8n"). Nothing asks for a plugin's`);
  console.log(`  workflow to be started yet (SMD-5503). A release from before the run scope`);
  console.log(`  fails its preflight on a run line and its api does not start:`);
  console.log(`  take the line out before rolling back to one.`);
  console.log(`  Use a name no key has had: the registry reads a known name as a rotation.\n`);
} else if (minted === "coordinate") {
  console.log(`  Coordinate: this key calls no tool — every server refuses it as a caller. It is`);
  console.log(`  for the coordinator, on the run path the coordinator's record draws`);
  console.log(`  (SMD-3215, SMD-3477): it reports a run's end, and will open the runs of`);
  console.log(`  declared tasks. The REST core reads it at that report alone (SMD-5501), which`);
  console.log(`  the coordinator's dispatch makes where OB1_DISPATCH_KEY is set (SMD-5504),`);
  console.log(`  for an end its answer to the REST core did not carry: it reads this key, itself,`);
  console.log(`  from OB1_COORDINATE_KEY. Never a client's.`);
  console.log(`  No stack needs it until the REST core sends a dispatch (SMD-5503), and a`);
  console.log(`  release before the run and coordinate scopes fails its preflight on a`);
  console.log(`  coordinate line and its api does not start, so a rollback to one would be`);
  console.log(`  down: list it only with the dispatch key.`);
  console.log(`  Use a name no key has had: the registry reads a known name as a rotation.\n`);
} else {
  console.log(`  Write scope: this key can capture and modify thoughts. Prefer --scope read`);
  console.log(`  for anything that only needs to search, --scope capture for a hook that`);
  console.log(`  only adds, and either for URL-embedded connectors.\n`);
}
