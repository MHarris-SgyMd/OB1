// The suite's own, a preload: starts the entry, as it ships, with the close of its listen streams made to hang or to
// throw, at the suite's word (SMD-4482).
//
//   OB1_TEST_LISTEN_CLOSE=hangs bun --preload ./test-listen-close.ts index.ts
//
// Nothing natural is known to make the SDK's close do either, so the entry's stop has had no row that gives it a
// close that does not finish: it said such streams were closed, with only their frames not seen to leave, where no
// frame was written. So this loads listen-streams.ts with the one line that closes the streams changed: `hangs`, a
// close that never settles, and `throws`, one that throws at once; either writes no frame and leaves every stream
// held. A word of another kind, or the line not there once, throws, and the entry does not start.
import { plugin } from "bun";

const CLOSE = "    close: () => closeHandler(),";
const made = { hangs: "    close: () => new Promise<void>(() => {}),", throws: '    close: () => { throw new Error("test-listen-close.ts: the close throws, at the suite\'s word"); },' } as const;
const word = process.env.OB1_TEST_LISTEN_CLOSE;
if (word !== "hangs" && word !== "throws") throw new Error(`test-listen-close.ts: OB1_TEST_LISTEN_CLOSE is ${JSON.stringify(word)}, not hangs or throws`);

plugin({
  name: "listen-close",
  setup(build) {
    build.onLoad({ filter: /[\\/]mcp-server[\\/]listen-streams\.ts$/ }, async (args) => {
      const source = await Bun.file(args.path).text();
      const lines = source.split(CLOSE).length - 1;
      if (lines !== 1) throw new Error(`test-listen-close.ts: ${args.path} has ${lines} line(s) \`${CLOSE.trim()}\` to change, and wants one`);
      return { contents: source.replace(CLOSE, made[word]), loader: "ts" };
    });
  },
});
