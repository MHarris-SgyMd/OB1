/**
 * preflight/access-keys.ts — the access keys' rows (SMD-4720). Returns the parsed records, which the
 * `agent identity` row reads too.
 */

import { CLIENT_SCOPES, isClientScope, parseKeyRecords, SERVICE_SCOPES } from "../auth.ts";
import type { Context } from "./context.ts";

// ── Access keys ──────────────────────────────────────────────────────────────

export function check(ctx: Context): ReturnType<typeof parseKeyRecords> {
  const { add, env } = ctx;
  // Parsed once; the `agent identity` row reads the same records (eighth review pass).
  const accessKeys: ReturnType<typeof parseKeyRecords> = env.MCP_ACCESS_KEYS ? parseKeyRecords(env.MCP_ACCESS_KEYS) : { keys: [], problems: [] };
  if (!env.MCP_ACCESS_KEYS && !env.MCP_ACCESS_KEY) {
    add("access keys", "fail", "neither MCP_ACCESS_KEYS nor MCP_ACCESS_KEY is set",
        "Mint one: bun keygen.ts --name laptop --scope write");
  } else if (env.MCP_ACCESS_KEYS) {
    const { keys, problems } = accessKeys;
    if (problems.length) {
      for (const p of problems) add("access keys", "fail", p, `bun keygen.ts --name <client> --scope ${CLIENT_SCOPES.join("|")}`);
    } else {
      // A capture-only key (SMD-1298) adds thoughts and reads nothing: it counts
      // as a capturer here and as a writer for the "every client key can write" warning,
      // since either kind of leak can put a thought into the brain. A service's
      // key (a forwarder's, SMD-2284; a run or coordinate key, SMD-5499) is no
      // server's caller: it is neither, and a list of services' keys alone is a
      // server no client can reach. The legacy single key, set beside the list,
      // is one more client, with write scope.
      const clients = keys.filter((k) => isClientScope(k.scope));
      const legacyClient = env.MCP_ACCESS_KEY ? 1 : 0;
      const capturers = clients.filter((k) => k.scope !== "read").length + legacyClient;
      add("access keys", "ok",
          `${keys.length} key(s): ${keys.map((k) => `${k.name}(${k.scope})`).join(", ")}`);
      if (clients.length + legacyClient === 0) {
        add("access keys scope", "fail", `every key is a service's (${SERVICE_SCOPES.join(", ")}) — no caller holds such a key, so no client can authenticate`,
            "Mint a client key: bun keygen.ts --name laptop --scope write");
      } else if (capturers === 0) {
        add("access keys scope", "warn", "every key is read-only — capture_thought will not be registered for anyone",
            "Mint a write key (or a capture key for a hook) if you intend to capture thoughts.");
      }
      // Write keys alone here: a capture key can add a thought and nothing else,
      // so a laptop's write key beside a hook's capture key is not "every key
      // can write" (second review pass).
      const writers = clients.filter((k) => k.scope === "write").length + legacyClient;
      if (writers === clients.length + legacyClient && clients.length + legacyClient > 1) {
        add("access keys scope", "warn", "every client key can write",
            "Prefer --scope read for clients that only search, especially URL-embedded connectors.");
      }
    }
  } else {
    // Legacy form: one raw key, full write access, stored in plaintext.
    add("access keys", "warn",
        "using the legacy single MCP_ACCESS_KEY — unhashed, unnamed, write scope, not individually revocable",
        "Move to MCP_ACCESS_KEYS: bun keygen.ts --name laptop --scope write");
  }
  // The raw key authenticates whenever it is set, beside MCP_ACCESS_KEYS too
  // (auth.ts), so it is judged whenever it is set (SMD-2309 review: a short one
  // beside a hashed list passed silently).
  if (env.MCP_ACCESS_KEY && env.MCP_ACCESS_KEYS) {
    add("legacy access key", "warn",
        "MCP_ACCESS_KEY is set beside MCP_ACCESS_KEYS — it still authenticates, unhashed, with write scope",
        "Remove MCP_ACCESS_KEY once every client uses a key from MCP_ACCESS_KEYS");
  }
  // Refused, not warned (SMD-2309): nothing limits guessing a key at /mcp, by
  // design (deploy/README.md, "No rate limits on `/mcp`"), so a short one is the
  // endpoint's whole defence. The one key the server sees in plain; a hashed
  // MCP_ACCESS_KEYS entry is only as strong as what was hashed.
  // The other way in a sentence of its own: in parentheses after the command, bash refused it pasted with it (SMD-4584).
  if (env.MCP_ACCESS_KEY && env.MCP_ACCESS_KEY.length < 32) {
    add("access key strength", "fail",
        `${env.MCP_ACCESS_KEY.length} chars — this key alone opens the endpoint with write scope, and nothing limits guessing it`,
        "Generate 32 bytes: openssl rand -hex 32. Or move to MCP_ACCESS_KEYS with bun keygen.ts --name laptop --scope write, and unset MCP_ACCESS_KEY.");
  }
  return accessKeys;
}
