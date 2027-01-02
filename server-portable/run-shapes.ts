// The shapes a run's names take, and the route its end is reported at
// (SMD-3477; docs/brain-coordinator.md, "Identity"). A module that imports
// nothing, so the coordinator's dispatch (db/dispatch.ts, itself and through
// dispatch.ts here) reads them without the REST core's own graph;
// core/runs.ts hands them on to the REST core's readers.

/** A run's id or a handle: 128 random bits, as 32 lower-case hex digits. */
export const RUN_SECRET_RE = /^[0-9a-f]{32}$/;

/** The sha256 of a run's id (of its 16 bytes: runDigestOf) as 64 lower-case hex digits: how a close, a new handle, a reported end and a dispatch name a run, none of which needs its bearer secret. */
export const RUN_DIGEST_RE = /^[0-9a-f]{64}$/;

/** A failure's or a refusal's code as a run's row keeps one (migration 180's CHECK): upper-case words joined by underscores, at most 64 characters. */
export const RUN_FAILURE_CODE_RE = /^(?=.{1,64}$)[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/;

/**
 * The route of the coordinator's report of a run's end (SMD-5501 PR 2; docs/brain-coordinator.md, "Failure and
 * limits": the REST core records an end the coordinator reports with the `coordinate` key). On the main listener:
 * the coordinator is on no `runs` network. Inside the stack only, as a route a service's key reaches alone: a request
 * that came through /api is told there is no such route.
 */
export const RUN_END_PATH = "/v1/run-end";
