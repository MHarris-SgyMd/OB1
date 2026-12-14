// What a database error says, read in one place (SMD-4733: about 28 sites read it by hand, and two private helpers
// read it two ways). A leaf that imports nothing, as is-record.ts is, so any module may take it: brain-info.ts
// included, which the dashboard's image stage builds (server-portable/Dockerfile, held by test-server [36h]).
//
// Bun's SQL keeps a Postgres error's SQLSTATE in `errno`, a string of five digits and capitals. Its `code` is the
// driver's own: ERR_POSTGRES_SERVER_ERROR for every server error, ERR_POSTGRES_CONNECTION_CLOSED for a closed
// connection. A socket's `errno` is a number and no state (SMD-4446 PR 3a-3, review pass 6: 10061 or 12345 read as
// one). Every read here is total: what was thrown can be null, a Proxy, or carry a getter that throws, and these run
// inside a catch (core/settled.ts's review passes 4 to 6: each made a label reject from inside its catch).

const SQLSTATE = /^[0-9A-Z]{5}$/;

/** A value made text, or words saying it cannot be: String() of an object with no prototype throws, as a getter can. */
const said = (read: () => unknown): string => {
  try { return String(read()); } catch { return "a value that cannot be made text"; }
};
const fields = (e: unknown) => (e ?? {}) as { errno?: unknown; code?: unknown; message?: unknown };

/**
 * The SQLSTATE on the error's `errno`, where Bun's SQL sets it; "" for anything else: a socket's number, a driver's
 * code, no error object, a field that throws. For comparing against a state.
 */
export function sqlState(e: unknown): string {
  try {
    const n = fields(e).errno;
    return typeof n === "string" && SQLSTATE.test(n) ? n : "";
  } catch {
    return "";
  }
}

/**
 * The error's code as a log line or a label says it: `errno`, else `code`, else "no code". That is the SQLSTATE for a
 * server error, and the driver's or the socket's code for a failure on the client's side. For text: to ask whether an
 * error is a given state, use sqlState. The few sites that compare this one always read `code` too (a fake error can
 * carry a state there), and keep that.
 */
export const faultCode = (e: unknown): string => said(() => fields(e).errno ?? fields(e).code ?? "no code");

/** The error's message, or what was thrown made text. */
export const faultMessage = (e: unknown): string => said(() => fields(e).message ?? e);

/** A failed read's log line: `<what> (<code>): <message, cut at 200 characters>`. The caller adds what its result carries. */
export const readFailedLine = (what: string, e: unknown): string => `${what} (${faultCode(e)}): ${faultMessage(e).slice(0, 200)}`;

/**
 * Whether the error is Postgres's 42883 for the function `name` itself: a brain whose migrations stop before it, or
 * a role's search_path that misses it. A 42883 for a function it calls is not, nor one for a longer name
 * (`agenda_v2(`). The name is matched as written, as a whole word followed by its `(`. It is never read as a
 * pattern, so this cannot throw inside the catch it runs in, whatever name a caller passes (review pass 1).
 */
export function missingFunction(e: unknown, name: string): boolean {
  if (name === "" || sqlState(e) !== "42883") return false;
  const message = faultMessage(e);
  for (let at = message.indexOf(`${name}(`); at !== -1; at = message.indexOf(`${name}(`, at + 1)) {
    if (at === 0 || !/[A-Za-z0-9_]/.test(message[at - 1])) return true;
  }
  return false;
}
