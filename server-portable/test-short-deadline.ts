// The suite's own, a preload: starts a REST core with the keyed /health's deadline shortened (SMD-4715).
//
//   OB1_TEST_HEALTH_DEADLINE_MS=2000 bun --preload ./test-short-deadline.ts api.ts
//
// deadlines.ts says `HEALTH_DEADLINE_MS = 2_500`, and nothing an operator sets changes it. test-server.ts's [13d]
// holds a keyed /health in flight at a child's SIGTERM, against a database that never replies, and reads its answer
// at that deadline; so it starts that child with the one number changed, and waits two seconds, not two and a half.
// OB1_TEST_HEALTH_DEADLINE_MS is the suite's own word: this preload reads it, nothing in the server does. If the line
// is not there to change, or the value is not a whole number of milliseconds, this throws and the child does not start.
import { plugin } from "bun";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const LINE = "export const HEALTH_DEADLINE_MS = 2_500;";
const raw = process.env.OB1_TEST_HEALTH_DEADLINE_MS ?? "";
// Past a timer's most (2^31 - 1 ms), Bun fires it after a millisecond: such a deadline would end every read at once.
if (!/^[1-9]\d*$/.test(raw) || Number(raw) > 2_147_483_647) {
  throw new Error(`test-short-deadline.ts: OB1_TEST_HEALTH_DEADLINE_MS is ${JSON.stringify(raw)}, not a whole number of milliseconds from 1 to 2147483647`);
}
const deadlines = fileURLToPath(new URL("./deadlines.ts", import.meta.url));
if (!readFileSync(deadlines, "utf8").includes(LINE)) throw new Error(`test-short-deadline.ts: ${deadlines} has no line \`${LINE}\` to shorten`);

plugin({
  name: "short-health-deadline",
  setup(build) {
    build.onLoad({ filter: /[\\/]server-portable[\\/]deadlines\.ts$/ }, async (args) => {
      const source = await Bun.file(args.path).text();
      if (!source.includes(LINE)) throw new Error(`test-short-deadline.ts: ${args.path} has no line \`${LINE}\` to shorten`);
      return { contents: source.replace(LINE, `export const HEALTH_DEADLINE_MS = ${raw};`), loader: "ts" };
    });
  },
});
