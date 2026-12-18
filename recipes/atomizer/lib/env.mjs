/**
 * env.mjs — `.env.local` for this recipe's scripts, with no dependency, so `atomize-packs.mjs` and `test-atomize.mjs`
 * still run under Node 18 (the Gmail tools import rest-client, TypeScript, and run under Bun; SMD-2140).
 */

import fs from "node:fs";

/**
 * Load .env.local into a plain object, merged with process.env (which wins). Keys are UPPER_SNAKE_CASE, values one
 * line. Callers pass an absolute path, resolved from the script's own place, so any working directory works.
 */
export function loadEnv(envPath = ".env.local") {
  const env = { ...process.env };
  if (!fs.existsSync(envPath)) return env;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return env;
}
