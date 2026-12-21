/**
 * preflight/origin.ts — the public origin OAuth is advertised at (SMD-2382, SMD-4720).
 */

import { configuredIn, edgeSettings, originProblem } from "../oauth-edge.ts";
import type { Context } from "./context.ts";

// ── Public origin ────────────────────────────────────────────────────────────

export function check(ctx: Context): void {
  const { add, env } = ctx;
  // Configured (COMPOSE_PROFILES names auth) is ADR decision 16's switch; the
  // origin is what the server advertises OAuth at (oauth-edge.ts, SMD-2382). A
  // warning, not a failure: keys work in every state, and refusing to start
  // would take them down with OAuth. The authorization server refuses an unsound
  // origin itself (deploy/auth/config.ts). Silent on a stack with neither.
  if (configuredIn(env.COMPOSE_PROFILES)) {
    const problem = originProblem(env.OB1_PUBLIC_ORIGIN);
    if (problem) {
      add("public origin", "warn",
          `${problem}, and COMPOSE_PROFILES names auth — the MCP server advertises no OAuth, and the authorization server will not start`,
          "Set OB1_PUBLIC_ORIGIN in deploy/.env to the origin clients reach the stack at, e.g. https://brain.example.com");
    } else {
      // The MCP server's, by name: the REST core's container runs this preflight
      // on the same environment, and advertises nothing itself.
      const { origin } = edgeSettings(env);
      add("public origin", "ok",
          `${origin} — configured for OAuth: the MCP server advertises ${origin}/mcp while it reaches the authorization server`);
    }
  } else if (env.OB1_PUBLIC_ORIGIN) {
    // Named through originProblem, which never echoes a value holding an `@`.
    const problem = originProblem(env.OB1_PUBLIC_ORIGIN);
    if (problem) {
      add("public origin", "warn", `${problem} — unused while COMPOSE_PROFILES does not name auth (keys only); with it, the authorization server refuses to start`,
          "Set OB1_PUBLIC_ORIGIN to the origin alone, e.g. https://brain.example.com, or unset it");
    } else {
      add("public origin", "ok", `${new URL(env.OB1_PUBLIC_ORIGIN).origin} — COMPOSE_PROFILES does not name auth, so keys only (no OAuth)`);
    }
  }
}
