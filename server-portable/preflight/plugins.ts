/**
 * preflight/plugins.ts — the plugins OB1_PLUGINS enables and their webhooks (SMD-2310, SMD-4720).
 */

import { enabledHooks, hookSecrets, loadPlugins, pluginNames, pluginProblem } from "../core/plugins.ts";
import type { Context } from "./context.ts";

// ── Plugins ──────────────────────────────────────────────────────────────────

export function check(ctx: Context): void {
  const { add, env } = ctx;
  // The plugins OB1_PLUGINS enables (SMD-2310). A name that is no plugin in this
  // build, or a manifest the tree should not hold, is refused: the server would
  // not start on it (root.ts's plugins), so the gate says why first. Silent when
  // unset.
  {
    const problem = pluginProblem(env.OB1_PLUGINS);
    const names = pluginNames(env.OB1_PLUGINS);
    if (problem) add("plugins", "fail", problem, "Name plugins from plugins/registry.ts in OB1_PLUGINS, comma-separated, or unset it");
    else if (names.length) add("plugins", "ok", `${names.join(", ")} — enabled`);
    // The webhooks (SMD-2310): OB1_HOOKS names enabled plugins with a webhook,
    // OB1_HOOK_SECRETS is well formed — the server does not start otherwise —
    // and a served plugin with no secret is said: its handler has nothing to
    // verify a delivery against, and the example's refuses every one.
    if (!problem && (env.OB1_HOOKS || env.OB1_HOOK_SECRETS)) {
      const { secrets, problem: secretProblem } = hookSecrets(env.OB1_HOOK_SECRETS);
      let hookProblem: string | null = secretProblem;
      let served: string[] = [];
      if (!hookProblem) {
        try {
          served = [...new Set(enabledHooks(loadPlugins(env.OB1_PLUGINS), env.OB1_HOOKS).map((h) => h.plugin))];
        } catch (e) {
          hookProblem = (e as Error).message;
        }
      }
      if (hookProblem) add("plugin webhooks", "fail", hookProblem, "Name plugins enabled in OB1_PLUGINS that have webhooks in OB1_HOOKS, and give OB1_HOOK_SECRETS as plugin=secret pairs separated by spaces");
      else {
        const unsecret = served.filter((n) => !secrets.has(n));
        const stray = [...secrets.keys()].filter((n) => !served.includes(n));
        if (unsecret.length || stray.length)
          add("plugin webhooks", "warn",
              `${served.join(", ") || "none"} served${unsecret.length ? `; no secret for ${unsecret.join(", ")}` : ""}${stray.length ? `; a secret for ${stray.join(", ")}, which OB1_HOOKS does not serve` : ""}`,
              "Give each served plugin a secret in OB1_HOOK_SECRETS (openssl rand -hex 32), and the sender the same one");
        else add("plugin webhooks", "ok", `${served.join(", ")} served at /hooks/<plugin>/<name>, each with its secret — public only with deploy/compose.hooks-public.yaml`);
      }
    }
  }
}
