/**
 * preflight/report.ts — the report (SMD-4720): every row as JSON under --json, else one line per row with its
 * fix under it, then the verdict. The exit code is preflight's: 0 when no row failed, else 1.
 */

import type { Check, Status } from "./context.ts";

/** Prints the report through `log` (console.log unless a suite passes its own) and returns preflight's exit code. */
export function report(results: readonly Check[], asJson: boolean, log: (line: string) => void = console.log): 0 | 1 {
  const failed = results.filter((r) => r.status === "fail");
  const warned = results.filter((r) => r.status === "warn");

  if (asJson) {
    log(JSON.stringify({ ok: failed.length === 0, checks: results }, null, 2));
  } else {
    const glyph: Record<Status, string> = { ok: "✓", fail: "✗", warn: "!", skip: "·" };
    for (const r of results) {
      log(`  ${glyph[r.status]}  ${r.name.padEnd(26)} ${r.detail}`);
      if (r.fix && r.status !== "ok") log(`     → ${r.fix}`);
    }
    log(`\n${"─".repeat(52)}`);
    log(
      failed.length === 0
        ? `preflight OK${warned.length ? ` (${warned.length} warning${warned.length > 1 ? "s" : ""})` : ""}\n`
        : `preflight FAILED — ${failed.length} problem${failed.length > 1 ? "s" : ""}\n`
    );
  }

  return failed.length === 0 ? 0 : 1;
}
