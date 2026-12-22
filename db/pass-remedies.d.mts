/**
 * pass-remedies.d.mts — types for pass-remedies.mjs.
 *
 * pass-remedies.mjs is plain JavaScript, like the config.mjs it moved out of
 * (SMD-4745). A TypeScript consumer would see `any`, which `tsc --noEmit`
 * rejects under `noImplicitAny`; this file is the missing half. CI's typecheck
 * reads this file, not pass-remedies.mjs, so a name declared here and missing there
 * passes it — a static import of the name then fails when its module loads, a
 * dynamic one only when the value is used — and a declared type is never
 * checked against the code.
 */

/** The command that starts a long-running worker again, from its heartbeat's worker and job (SMD-2261). */
export function restartCommand(worker: "board-sync" | "extract" | "consolidate" | "sleep" | "reembed" | "retag", job: string | null): string;
/** What mends the start refusal that ended the sleep scheduler, by its kind; "" for one not of the list (SMD-2752). `worker`, the follower's, where its remedy differs (a re-embed follower's embedding endpoint, SMD-2679; a re-tag follower's key and model, retag.ts's to switch, SMD-2298). */
export function startRefusalRemedy(kind: string, worker?: string): string;
