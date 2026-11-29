// The suite's own, a preload: starts the entry as it will be once it holds listen streams (SMD-4347).
//
//   bun --preload ./test-listen-on.ts index.ts
//
// listen-streams.ts says `HOLD_LISTEN_STREAMS = false`, and nothing an operator sets turns it on. test-mcp.ts needs
// the real entry, in a process of its own with its signals and its stop, holding a stream; so it loads that one
// module with the one word changed. If the line is not there to change, this throws and the entry does not start:
// a suite that ran with the streams off would hold nothing.
import { plugin } from "bun";

const OFF = "export const HOLD_LISTEN_STREAMS = false;";
// …and, where the suite names one, the pass's interval (listen-pass.ts, SMD-4493): a minute as it comes, which no row
// can wait. The suite's own word, read by this preload and by nothing in the server.
const MINUTE = "export const LISTEN_PASS_INTERVAL_MS = 60_000;";
const passMs = process.env.OB1_TEST_LISTEN_PASS_MS;

plugin({
  name: "hold-listen-streams",
  setup(build) {
    build.onLoad({ filter: /[\\/]mcp-server[\\/]listen-streams\.ts$/ }, async (args) => {
      const source = await Bun.file(args.path).text();
      if (!source.includes(OFF)) throw new Error(`test-listen-on.ts: ${args.path} has no line \`${OFF}\` to turn on`);
      return { contents: source.replace(OFF, "export const HOLD_LISTEN_STREAMS = true;"), loader: "ts" };
    });
    if (passMs !== undefined) {
      // Past a timer's most, Bun makes the interval a millisecond (review pass 1: 156 requests in 600 ms).
      if (!/^[1-9]\d*$/.test(passMs) || Number(passMs) > 2_147_483_647) throw new Error(`test-listen-on.ts: OB1_TEST_LISTEN_PASS_MS is ${JSON.stringify(passMs)}, not a whole number of milliseconds from 1 to 2147483647`);
      build.onLoad({ filter: /[\\/]mcp-server[\\/]listen-pass\.ts$/ }, async (args) => {
        const source = await Bun.file(args.path).text();
        if (!source.includes(MINUTE)) throw new Error(`test-listen-on.ts: ${args.path} has no line \`${MINUTE}\` to shorten`);
        return { contents: source.replace(MINUTE, `export const LISTEN_PASS_INTERVAL_MS = ${passMs};`), loader: "ts" };
      });
    }
  },
});
