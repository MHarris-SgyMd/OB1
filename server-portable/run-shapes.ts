// The shapes a run's names take (SMD-3477; docs/brain-coordinator.md,
// "Identity"). A module that imports nothing, so the coordinator's dispatch
// (db/dispatch.ts, through dispatch.ts here) reads them without the REST
// core's own graph; core/runs.ts hands them on to the REST core's readers.

/** A run's id or a handle: 128 random bits, as 32 lower-case hex digits. */
export const RUN_SECRET_RE = /^[0-9a-f]{32}$/;

/** The sha256 of a run's id (of its 16 bytes: runDigestOf) as 64 lower-case hex digits: how a close, a new handle, a reported end and a dispatch name a run, none of which needs its bearer secret. */
export const RUN_DIGEST_RE = /^[0-9a-f]{64}$/;

/** The most seconds a run's deadline may be from its opening: a day. A run is a call's, a hook's or a task's, never a standing grant. */
export const RUN_DEADLINE_MAX_S = 86_400;

/**
 * The route of the coordinator's report of a run's end (SMD-5501 PR 2; docs/brain-coordinator.md, "Failure and
 * limits": the REST core records an end the coordinator reports with the `coordinate` key). On the main listener:
 * the coordinator is on no `runs` network. Inside the stack only, as a route a service's key reaches alone: a request
 * that came through /api is told there is no such route.
 */
export const RUN_END_PATH = "/v1/run-end";
