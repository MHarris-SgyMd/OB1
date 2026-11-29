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
// …and its deadline, ten seconds as it comes, so that a row can leave the entry's own request unanswered past it.
const TEN_SECONDS = "export const LISTEN_PASS_DEADLINE_MS = 10_000;";
const deadlineMs = process.env.OB1_TEST_LISTEN_PASS_DEADLINE_MS;
/** A suite's time in whole milliseconds that a timer takes, or a throw that names the variable. */
const whole = (name: string, value: string) => {
  // Past a timer's most, Bun makes the interval a millisecond (review pass 1: 156 requests in 600 ms).
  if (!/^[1-9]\d*$/.test(value) || Number(value) > 2_147_483_647) throw new Error(`test-listen-on.ts: ${name} is ${JSON.stringify(value)}, not a whole number of milliseconds from 1 to 2147483647`);
  return value;
};

plugin({
  name: "hold-listen-streams",
  setup(build) {
    build.onLoad({ filter: /[\\/]mcp-server[\\/]listen-streams\.ts$/ }, async (args) => {
      const source = await Bun.file(args.path).text();
      if (!source.includes(OFF)) throw new Error(`test-listen-on.ts: ${args.path} has no line \`${OFF}\` to turn on`);
      return { contents: source.replace(OFF, "export const HOLD_LISTEN_STREAMS = true;"), loader: "ts" };
    });
    if (passMs !== undefined || deadlineMs !== undefined) {
      const interval = passMs === undefined ? undefined : whole("OB1_TEST_LISTEN_PASS_MS", passMs);
      const deadline = deadlineMs === undefined ? undefined : whole("OB1_TEST_LISTEN_PASS_DEADLINE_MS", deadlineMs);
      build.onLoad({ filter: /[\\/]mcp-server[\\/]listen-pass\.ts$/ }, async (args) => {
        let source = await Bun.file(args.path).text();
        for (const [line, name, value] of [[MINUTE, "LISTEN_PASS_INTERVAL_MS", interval], [TEN_SECONDS, "LISTEN_PASS_DEADLINE_MS", deadline]] as const) {
          if (value === undefined) continue;
          if (!source.includes(line)) throw new Error(`test-listen-on.ts: ${args.path} has no line \`${line}\` to shorten`);
          source = source.replace(line, `export const ${name} = ${value};`);
        }
        return { contents: source, loader: "ts" };
      });
    }
  },
});
