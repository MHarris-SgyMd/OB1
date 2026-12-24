// The REST core's run listener (SMD-5670; docs/brain-coordinator.md, "Identity",
// "Inside the stack means n8n alone"). Run calls — the fetch of a run's input and
// the calls a run's id makes — are n8n's alone, over the `runs` network that the
// REST core and n8n alone join. The REST core serves them on a second listener
// bound to its own address on that network, so a container on any other network
// cannot connect to it, and its main listener refuses every run call
// (rest/app.ts's door). This reads where that listener listens.

import { isIP } from "node:net";

/** The run listener's port where OB1_RUN_PORT is unset or blank. */
export const RUN_PORT_DEFAULT = 8001;

/** Where the run listener listens, why it cannot, or null where none is asked for. */
export type RunListen = { host: string; port: number } | { problem: string } | null;

/**
 * The run listener's address and port: OB1_RUN_LISTEN_HOST (`rawHost`), a name this container answers to on the
 * `runs` network (compose gives the REST core `run.ob1.internal` there alone) or an IP address, and OB1_RUN_PORT
 * (`rawPort`). Null where the host is unset or blank: no run listener, as outside compose. The name must resolve
 * (`lookup`, every address it has) to exactly one address of this host (`mine`): one on no network of this
 * container's would not bind, and one on several would not be one network's alone. The port must be a port, and
 * not the main listener's (`mainPort`, unless 0, which the runtime picks). A problem stops the server at start, in
 * words that show no value, as OB1_LISTEN_HOST's do (auth.ts listenHostFrom).
 */
export async function runListenFrom(
  rawHost: string | undefined,
  rawPort: string | undefined,
  lookup: (name: string) => Promise<string[]>,
  mine: readonly string[],
  mainPort: number,
): Promise<RunListen> {
  const host = rawHost?.trim() ?? "";
  if (!host) return null;
  const portText = rawPort?.trim() ?? "";
  const port = portText === "" ? RUN_PORT_DEFAULT : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { problem: "OB1_RUN_PORT (a value not shown) is not a port (1-65535), so the server did not start" };
  if (mainPort !== 0 && port === mainPort) return { problem: "OB1_RUN_PORT is the main listener's PORT, where run calls are refused, so the server did not start" };
  let addresses: string[];
  try {
    addresses = isIP(host) ? [host] : await lookup(host);
  } catch {
    return { problem: "OB1_RUN_LISTEN_HOST (a value not shown) does not resolve, so the server did not start: is this container on the `runs` network?" };
  }
  const ours = [...new Set(addresses.filter((a) => mine.includes(a)))];
  if (ours.length === 0) return { problem: "OB1_RUN_LISTEN_HOST (a value not shown) is not an address of this host, so the server did not start" };
  if (ours.length > 1) return { problem: "OB1_RUN_LISTEN_HOST (a value not shown) names more than one address of this host, where the run listener takes one network's alone, so the server did not start" };
  return { host: ours[0], port };
}
