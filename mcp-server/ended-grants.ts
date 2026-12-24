// The pass's second question (SMD-4493, docs/mcp-listen-streams.md, decision 5): which of the grants that held
// listen streams name are on the authorization server's list of ended grants. This module asks it; the pass
// (listen-pass.ts) decides what to ask of and what an answer does.
//
// - The route is `POST /ended-grants` on the authorization server's admin listener (deploy/auth/admin.ts), by its
//   mesh name and port 3001: inside the stack's network, as the token endpoint is, and nowhere else.
// - This server asks as the client it trades tokens as (exchange.ts): its id and secret as HTTP Basic, each half
//   form-urlencoded. The listener takes an exchange client's credentials on that path and no other.
// - The question is a JSON body, `{"digests": [...]}`: at most ENDED_GRANTS_MAX of them, each of a digest's shape
//   (exchange.ts's GRANT_DIGEST). One member of another shape refuses the whole question, and a longer list too.
// - An answer is a 200 that gives each digest asked back, in the order asked, with `listed` true or false
//   (`listedOf`). Anything else is no answer, and ends no stream: a 401 says this server's secret is wrong there, or
//   that the authorization server was built before the route; a 429 that this server's address is turned away for
//   the listener's window, after refused credentials; a 400 or a 413 that the question was this server's fault; a
//   503 that the list could not be read.
// - `false` can follow `true` for one grant (a clock stepped back, a restore, a wipe of the store, the end of a
//   listing's 30 days): the pass remembers what it was told, and does not ask to be told again.

import type { ExchangeSettings } from "./exchange.ts";

/** The route by its mesh name, rooted as exchange.ts's AUTH_TOKEN_URL is, on the admin listener's port. */
export const ENDED_GRANTS_URL = "http://auth.ob1.internal.:3001/ended-grants";

/**
 * The most digests in one question: the route's own bound (deploy/auth/admin.ts's MAX_DIGESTS), written out, this
 * server's image holding no deploy/auth. A row of the suite holds the two to each other, and this to the server's
 * bound on streams, so that the grants its streams name fit one question.
 */
export const ENDED_GRANTS_MAX = 256;

/** One question's answer as it came: its status, and its body where it was JSON. */
export type GrantsAnswer = { status: number; body: unknown };

/** Asks the route of these digests. It throws where the authorization server is not reached, or `signal` ends the wait. */
export type GrantsAsker = (digests: readonly string[], init: { signal: AbortSignal }) => Promise<GrantsAnswer>;

/** The asker over the exchange's own client: `url` and `fetch` are for a suite. */
export function createGrantsAsker(s: Pick<ExchangeSettings, "clientId" | "secret">, opts: { url?: string; fetch?: (req: Request) => Promise<Response> } = {}): GrantsAsker {
  const send = opts.fetch ?? ((req: Request) => globalThis.fetch(req));
  const url = opts.url ?? ENDED_GRANTS_URL;
  const basic = `Basic ${Buffer.from(`${encodeURIComponent(s.clientId)}:${encodeURIComponent(s.secret)}`).toString("base64")}`;
  return async (digests, init) => {
    const r = await send(new Request(url, {
      method: "POST",
      headers: { authorization: basic, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ digests }),
      redirect: "manual",
      signal: init.signal,
    }));
    // A body that is no JSON is no answer's body; one that stalls past the deadline ends the wait, as a call that throws.
    const body: unknown = await r.json().catch((err: unknown) => {
      if ((err as Error)?.name === "TimeoutError" || (err as Error)?.name === "AbortError") throw err;
      return null;
    });
    return { status: r.status, body };
  };
}

/**
 * What a 200 says of the digests asked, one for each and in their order, or null where the answer is not that: the
 * route gives each digest back with a true or a false, and an answer that gives other digests, fewer, more, or
 * something that is neither answers for no grant.
 */
export function listedOf(asked: readonly string[], body: unknown): boolean[] | null {
  const given = (body as { grants?: unknown } | null)?.grants;
  if (!Array.isArray(given) || given.length !== asked.length) return null;
  const listed: boolean[] = [];
  for (const [i, digest] of asked.entries()) {
    const one = given[i] as { digest?: unknown; listed?: unknown } | null;
    if (one?.digest !== digest || typeof one.listed !== "boolean") return null;
    listed.push(one.listed);
  }
  return listed;
}

/** Why a question had no answer, for its line: the status and what it means here, never the answer's own words. */
export function noGrantsAnswerOf(status: number | null, thrown: unknown, deadlineMs: number): string {
  if (status === null) return (thrown as { name?: unknown } | null)?.name === "TimeoutError" ? `no answer within ${deadlineMs / 1000} s` : "the authorization server was not reached";
  if (status === 200) return "a 200 that does not give each grant asked back, listed or not";
  if (status === 401) return "401: this server's credentials refused there, OB1_AUTH_SECRET_MCP being another secret than the authorization server holds for the `mcp` client, or that server built before SMD-4493's route";
  if (status === 429) return "429: this server's address turned away for a while, after credentials the authorization server refused";
  if (status === 400 || status === 413) return `${status}: the question refused for its shape, which is this server's fault`;
  if (status === 503) return "503: the list of ended grants not read";
  return `${status}`;
}
