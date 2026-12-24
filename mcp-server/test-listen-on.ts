// The suite's own, a preload: starts the entry with the suite's times, and, at the suite's word, holding no listen
// stream (SMD-4347).
//
//   bun --preload ./test-listen-on.ts index.ts
//
// listen-streams.ts says `HOLD_LISTEN_STREAMS = true` since SMD-4347's last pull request, and nothing an operator
// sets turns it off. Until then it said `false`, and this preload turned it on, which is where its name is from.
// test-mcp.ts still needs the real entry, in a process of its own with its signals and its stop, holding none: the
// stop of a server that holds none is the REST core's too, and the word set back is how this would be rolled back.
// So, where OB1_TEST_LISTEN_OFF is 1, it loads that one module with the one word changed. If the line that says
// `true` is not there, this throws and the entry does not start, whether or not the word is to be changed: a suite
// that ran with the streams off would hold nothing. Where the suite names them it changes five lines more, each
// said below, and throws the same way for one that is not there, or, of the count's, there more than once. And it
// gives the module one statement more, its last, which stops the entry where the module does not say what this
// preload read of it.
import { plugin } from "bun";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ON = "export const HOLD_LISTEN_STREAMS = true;";
// …and it is the module's one line that begins so. A line quoted at a line's start, in a block comment or a
// template string, beside the real one is two, and which of them the module means is not this preload's to guess
// (review pass 1: a `//` comment that quoted the line passed for it; review pass 2: so did a block comment's line,
// and with the word to hold none given, the quoted line was the one changed).
const DECLARED = /^export const HOLD_LISTEN_STREAMS\b.*$/gm;
// …and the module, once loaded, must say what this preload's reading of that line made it. The line read above is
// one shape of the word. A module that quotes the line and says its real word in another shape (`export let`, an
// indent) passed the reading and held otherwise than it was started to (review pass 3), so the module is given a
// last statement that looks at the word and stops the entry where the two differ. It reads the module's own name
// as the module finishes loading: a name exported under another's, or changed later, is past it, and a module
// with no such name of its own (a re-export) is stopped in these words too (review pass 4). It begins with a `;`,
// so that it is no body of a statement the module left open.
const said = (contents: string, hold: boolean) =>
  `${contents}\n;if (typeof HOLD_LISTEN_STREAMS === "undefined" || HOLD_LISTEN_STREAMS !== ${hold}) throw new Error("test-listen-on.ts: the module's HOLD_LISTEN_STREAMS is " + (typeof HOLD_LISTEN_STREAMS === "undefined" ? "no name of the module's own" : String(HOLD_LISTEN_STREAMS)) + ", where this preload's reading of its one line made it ${hold}");\n`;
const off = process.env.OB1_TEST_LISTEN_OFF;
// …and, where the suite names one, the pass's interval (listen-pass.ts, SMD-4493): a minute as it comes, which no row
// can wait. The suite's own word, read by this preload and by nothing in the server.
const MINUTE = "export const LISTEN_PASS_INTERVAL_MS = 60_000;";
const passMs = process.env.OB1_TEST_LISTEN_PASS_MS;
// …and its deadline, ten seconds as it comes, so that a row can leave the entry's own request unanswered past it.
const TEN_SECONDS = "export const LISTEN_PASS_DEADLINE_MS = 10_000;";
const deadlineMs = process.env.OB1_TEST_LISTEN_PASS_DEADLINE_MS;
// …and what the pass's second question reads as unanswered (listen-pass.ts, SMD-5037): the seconds a row gives, at
// every reading, where a key caller's stream would have it read 0. So a row can see the entry's own guard, which
// has that reading sent as 0 from the end of the stop's drain, and another can see that the entry sends it as read
// with no stream held. As it comes it is above 0 only once a stream that names a grant has been held, for which the
// suite has no authorization server to stand in.
const GRANTS_READ = "    grantsUnansweredS: () => (grantsUnansweredSince === null ? 0 : Math.max(0, (now() - grantsUnansweredSince) / 1000)),";
const grantsS = process.env.OB1_TEST_GRANTS_UNANSWERED_S;
// …and how many held streams name a grant (listen-streams.ts, SMD-5037), for the same reason and the first of those
// rows: the count a row gives, where a key caller's stream would have it 0.
const GRANTED_READ = "    granted: () => [...heldStreams].filter((s) => s.grant !== undefined).length,";
const grantedN = process.env.OB1_TEST_GRANTED_STREAMS;
// …and the metric reader's shortest interval (otel-setup.ts), a second as it comes, so that a row waiting on the
// exports waits a few of the suite's intervals and not a few seconds (SMD-4715). The entry's
// OTEL_METRIC_EXPORT_INTERVAL still names the interval, held to this floor.
const FLOOR = "export const MIN_METRIC_EXPORT_INTERVAL_MS = 1_000;";
const floorMs = process.env.OB1_TEST_METRIC_FLOOR_MS;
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
      const declared = source.match(DECLARED) ?? [];
      if (declared.length !== 1 || declared[0] !== ON) throw new Error(`test-listen-on.ts: ${args.path} has ${declared.length} line(s) that begin \`export const HOLD_LISTEN_STREAMS\`${declared.length === 1 ? `, \`${declared[0]}\`` : ""}: it wants one, \`${ON}\`, the entry's own word that it holds listen streams`);
      if (off !== undefined && off !== "1") throw new Error(`test-listen-on.ts: OB1_TEST_LISTEN_OFF is ${JSON.stringify(off)}, not 1`);
      const held = off === undefined ? source : source.replace(DECLARED, "export const HOLD_LISTEN_STREAMS = false;");
      if (grantedN !== undefined && !/^[1-9]\d{0,2}$/.test(grantedN)) throw new Error(`test-listen-on.ts: OB1_TEST_GRANTED_STREAMS is ${JSON.stringify(grantedN)}, not a whole number from 1 to 999`);
      // The count's line once, as the word's is: a second, a quoted one, would be the one changed (review pass 5).
      if (grantedN !== undefined && source.split(GRANTED_READ).length !== 2) throw new Error(`test-listen-on.ts: ${args.path} has ${source.split(GRANTED_READ).length - 1} line(s) \`${GRANTED_READ.trim()}\` to give a count, and wants one`);
      // One place gives the module its last statement, with a count or without (review pass 4: there were two, and no row held the one with a count).
      return { contents: said(grantedN === undefined ? held : held.replace(GRANTED_READ, `    granted: () => ${grantedN},`), off === undefined), loader: "ts" };
    });
    if (grantsS !== undefined && !/^[1-9]\d{0,5}$/.test(grantsS)) throw new Error(`test-listen-on.ts: OB1_TEST_GRANTS_UNANSWERED_S is ${JSON.stringify(grantsS)}, not a whole number of seconds from 1 to 999999`);
    if (passMs !== undefined || deadlineMs !== undefined || grantsS !== undefined) {
      const interval = passMs === undefined ? undefined : whole("OB1_TEST_LISTEN_PASS_MS", passMs);
      const deadline = deadlineMs === undefined ? undefined : whole("OB1_TEST_LISTEN_PASS_DEADLINE_MS", deadlineMs);
      build.onLoad({ filter: /[\\/]mcp-server[\\/]listen-pass\.ts$/ }, async (args) => {
        let source = await Bun.file(args.path).text();
        for (const [line, name, value] of [[MINUTE, "LISTEN_PASS_INTERVAL_MS", interval], [TEN_SECONDS, "LISTEN_PASS_DEADLINE_MS", deadline]] as const) {
          if (value === undefined) continue;
          if (!source.includes(line)) throw new Error(`test-listen-on.ts: ${args.path} has no line \`${line}\` to shorten`);
          source = source.replace(line, `export const ${name} = ${value};`);
        }
        if (grantsS !== undefined) {
          if (!source.includes(GRANTS_READ)) throw new Error(`test-listen-on.ts: ${args.path} has no line \`${GRANTS_READ.trim()}\` to give a reading`);
          source = source.replace(GRANTS_READ, `    grantsUnansweredS: () => ${grantsS},`);
        }
        return { contents: source, loader: "ts" };
      });
    }
    if (floorMs !== undefined) {
      const floor = whole("OB1_TEST_METRIC_FLOOR_MS", floorMs);
      // Looked for here, as the preload runs, and not only as the module loads: the telemetry's start loads it, and
      // says a throw there as `telemetry: not started` and serves on, so a line not found would only have turned the
      // telemetry off (review pass 1). Here it stops the entry, as a line not found in the other two modules does.
      const otelSetup = fileURLToPath(new URL("../server-portable/otel-setup.ts", import.meta.url));
      if (!readFileSync(otelSetup, "utf8").includes(FLOOR)) throw new Error(`test-listen-on.ts: ${otelSetup} has no line \`${FLOOR}\` to lower`);
      build.onLoad({ filter: /[\\/]server-portable[\\/]otel-setup\.ts$/ }, async (args) => {
        const source = await Bun.file(args.path).text();
        if (!source.includes(FLOOR)) throw new Error(`test-listen-on.ts: ${args.path} has no line \`${FLOOR}\` to lower`);
        return { contents: source.replace(FLOOR, `export const MIN_METRIC_EXPORT_INTERVAL_MS = ${floor};`), loader: "ts" };
      });
    }
  },
});
