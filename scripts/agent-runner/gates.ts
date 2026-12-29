/**
 * gates.ts — what the schedule's tick checks before it may start a run (SMD-4087 cut 3c-1; docs, "A run, step by
 * step", steps 0 and 1, and "Limits"). Offline: the tick that calls these is cut 3c-2, and the launchd job that starts
 * the tick is cut 3c-3.
 *
 *   * **The tick lock** (`lockTick`): one tick at a time. A kernel lock on `tick.lock` in the state directory
 *     (lock.ts), which the kernel drops when its holder ends, however it ends, so it is stale once that process is
 *     gone. Its file names the holder's pid and when it took the lock. launchd never starts the job again while it
 *     runs; the lock covers a tick started by hand.
 *   * **Awake** (`holdAwake`): `caffeinate -i -w <pid>` from the lock to the tick's end. This Mac otherwise sleeps
 *     after a minute idle, and `-w` ends it with the tick, however the tick ends; the child is unreferenced, so it
 *     never keeps the tick alive.
 *   * **The kill switch** (`killSwitch`, `writeKillSwitch`): a `disabled` file beside the secrets stops new runs, while
 *     step 0 goes on renewing and releasing. Anything at that path counts, a link or a file that can't be read
 *     included.
 *   * **The hours** (`inHours`): a run starts on a weekday from 09:00 to 16:00 Central, by default, so one started at
 *     16:00 ends by 17:00; config.json's `hours` sets them (`parseHours`, SMD-4962).
 *   * **The day's runs and spend** (`dayUse`, `dayAdmits`): at most 3 runs a day, and a run starts only if the day's
 *     spend plus its ceilings fits within $40, by default; config.json's `limits` sets them (`parseLimits`, SMD-4963).
 *     Both are read from the run records started on the Central day: the spend is each session's reported cost, and a
 *     role the record can't vouch for counts at no less than the ceiling it ran under.
 *   * **Outages** (`noteOutage`, `clearOutages`): a tick that ends because GitHub or Linear doesn't answer is counted
 *     in `outages.json`, and three in a row turn the kill switch on, with the reasons; so does one while the count
 *     can't be kept.
 *
 *   bun scripts/agent-runner/gates-check.ts --self-check
 */

import { closeSync, constants, existsSync, fsyncSync, lstatSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { lockFile, readPlain } from "./lock.ts";
import { isRound, listRuns, readRecord, roundWorkerBegan, runDir, runsDir, SESSION_UNENDED, STEPS, type RunRecord } from "./record.ts";
import { markerAt } from "./session.ts";
import { shownText } from "./guard.ts";

// ── The tick lock ───────────────────────────────────────────────────────────────────────────────────────────────

/** The tick lock's file, in the state directory. */
export const TICK_LOCK = "tick.lock";

/** What the tick lock's file says of its holder: its pid and when it took the lock. */
export type TickHolder = { pid: number; since: string };

/**
 * Takes the tick lock, refused at once when held. The kernel holds it (lock.ts `lockFile`) and drops it when its
 * process ends, however it ends, so a lock is stale once its holder is gone and no tick takes one over on a pid's word.
 * A child the tick starts (a session, `caffeinate`) doesn't inherit it: Bun starts a child with only its standard
 * streams. A refusal names the holder the file names, when it names one, and is `held`; one whose file can't be
 * locked at all (lock.ts `lockFile`) is not `held`, a person's to mend.
 */
export function lockTick(state: string, now: Date, pid: number = process.pid): { ok: true; release: () => void } | { ok: false; problem: string; held: boolean } {
  const path = join(state, TICK_LOCK);
  const lock = lockFile(path, `${JSON.stringify({ pid, since: now.toISOString() } satisfies TickHolder)}\n`);
  if (lock.ok) return lock;
  if (!lock.held) return { ok: false, problem: lock.problem, held: false };
  const holder = holderOf(lock.holder);
  const who = holder ? ` by pid ${holder.pid}, since ${holder.since}` : "";
  // flock answers -1 for any failure, not only a lock held elsewhere.
  return { ok: false, problem: `the tick lock (${path}) is held${who}: another tick is running, so this one ends; if none is, the filesystem may not support flock`, held: true };
}

/** The holder a tick lock's text names, or null when it names none as `lockTick` writes it. */
export function holderOf(text: string | null): TickHolder | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v !== "object" || v === null) return null;
    const { pid, since } = v as Record<string, unknown>;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || typeof since !== "string" || Number.isNaN(Date.parse(since))) return null;
    return { pid, since: new Date(since).toISOString() };
  } catch {
    return null;
  }
}

// ── Awake ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** macOS's `caffeinate`, by its full path, so no PATH entry stands in for it. */
export const CAFFEINATE = "/usr/bin/caffeinate";

/** Starts a process with no input or output, returning a way to end it; injected so the self-check stands in for it. */
export type AwakeSpawn = (cmd: string[]) => { kill: () => void };

/**
 * The real spawn: the child is unreferenced, so it never keeps the tick's process alive. Without that, a tick that
 * returned without its release would wait on `caffeinate`, which waits on the tick (`-w`): neither would end, and the
 * tick lock would be held for good (review pass 1).
 */
export const realAwakeSpawn: AwakeSpawn = (cmd) => {
  const child = Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  child.unref();
  return { kill: () => child.kill() };
};

/**
 * Holds this Mac awake for `pid` (`caffeinate -i -w <pid>`): idle sleep is refused until `release`, or until `pid`
 * ends, however it ends. A problem when there is no `caffeinate` (not macOS) or it can't be started; the tick decides
 * what that stops. `release` is safe to call twice.
 */
export function holdAwake(pid: number, spawn: AwakeSpawn = realAwakeSpawn, exists: (p: string) => boolean = existsSync): { ok: true; release: () => void } | { ok: false; problem: string } {
  if (!exists(CAFFEINATE)) return { ok: false, problem: `there is no ${CAFFEINATE}, so this Mac can't be held awake through a run` };
  let child: { kill: () => void };
  try {
    child = spawn([CAFFEINATE, "-i", "-w", String(pid)]);
  } catch (e) {
    return { ok: false, problem: `${CAFFEINATE} couldn't be started: ${(e as Error).message}` };
  }
  let held = true;
  return {
    ok: true,
    release: () => {
      if (!held) return;
      held = false;
      try {
        child.kill();
      } catch {
        // Already gone: `-w` ended it with its pid.
      }
    },
  };
}

// ── The kill switch ─────────────────────────────────────────────────────────────────────────────────────────────

/** The kill switch's file, beside the runner's secrets (docs, "Stopping it"). */
export const KILL_SWITCH = "disabled";

/** How much of the kill switch's text a refusal says. */
const REASON_CHARS = 300;

/**
 * Whether the kill switch is on, and its reason as its file gives it (shown printable, cut short). Anything at its
 * path counts, its link not followed: a plain file, a link, a directory, or a path that can't be checked, so a switch
 * that can't be read still stops new runs.
 */
export function killSwitch(runnerDir: string): { on: false } | { on: true; reason: string } {
  const path = join(runnerDir, KILL_SWITCH);
  const at = markerAt(path);
  if (at === "none") return { on: false };
  if (at === "other") return { on: true, reason: `${path} is there but no plain file (a link, a directory, or a path that can't be checked)` };
  let text: string;
  try {
    text = readPlain(path);
  } catch (e) {
    return { on: true, reason: `${path} is there but can't be read (${(e as Error).message})` };
  }
  const reason = text.trim();
  return { on: true, reason: reason ? shownText(reason, REASON_CHARS) : "(no reason given)" };
}

/**
 * Turns the kill switch on with a reason, unless it already is: written 0600, made new (never over a file, never
 * through a link). `written` is false when something was already at its path, which is left as it is. A switch made
 * whose reason couldn't be written is on all the same: `written`, with the problem said (review pass 2).
 */
export function writeKillSwitch(runnerDir: string, reason: string, now: Date): { written: boolean; problem?: string } | { problem: string } {
  const path = join(runnerDir, KILL_SWITCH);
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return { written: false };
    return { problem: `writing the kill switch ${path} failed: ${(e as Error).message}` };
  }
  try {
    writeAll(fd, `turned on by the agent runner at ${now.toISOString()}: ${reason}\nRemove this file to let the runner start runs again.\n`);
  } catch (e) {
    // The switch is on with no reason: it still stops new runs.
    return { written: true, problem: `the kill switch ${path} is on, but its reason couldn't be written: ${(e as Error).message}` };
  } finally {
    closeSync(fd);
  }
  return { written: true };
}

// ── The hours and the Central day ───────────────────────────────────────────────────────────────────────────────

/** The zone the runner's day is counted in, whatever zone its hours are set in: the day's runs and spend, and a report's days. */
const CENTRAL_ZONE = "America/Chicago";
const WEEK = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const WEEKDAYS = WEEK.slice(0, 5);

/**
 * The hours a run may start in: the days, and the first and last time of day, both inclusive, in a time zone. A run
 * may take 60 minutes, so one started at `to` ends by an hour after it.
 */
export type Hours = { timeZone: string; days: readonly string[]; from: string; to: string };
/** The default: weekdays, 09:00 to 16:00, Central (decision 7). config.json's optional `hours` sets any of the four (SMD-4962). */
export const HOURS: Readonly<Hours> = Object.freeze({ timeZone: CENTRAL_ZONE, days: Object.freeze([...WEEKDAYS]), from: "09:00", to: "16:00" });
const HOUR_KEYS = Object.keys(HOURS) as (keyof Hours)[];

const clockOf = (timeZone: string): Intl.DateTimeFormat =>
  new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const CENTRAL = clockOf(CENTRAL_ZONE);

/** A moment's date, weekday and time by a zone's clock, by the zone's own rules (daylight saving time included). */
function readClock(clock: Intl.DateTimeFormat, at: Date): { day: string; weekday: string; seconds: number } {
  const parts: Record<string, string> = {};
  for (const p of clock.formatToParts(at)) parts[p.type] = p.value;
  return { day: `${parts.year}-${parts.month}-${parts.day}`, weekday: parts.weekday, seconds: Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second) };
}

/** A moment's Central date, weekday and time. */
export const central = (at: Date): { day: string; weekday: string; seconds: number } => readClock(CENTRAL, at);

const secondsOf = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 3600 + Number(hhmm.slice(3, 5)) * 60;

/**
 * config.json's `hours`, the default for each key left out (absent, HOURS whole). Refused, naming the setting at fault:
 * anything but an object of the four keys; a `timeZone` that is no zone's name Intl takes; `days` not a list of one or
 * more of Mon to Sun, each once; `from` or `to` not HH:MM on the 24-hour clock; or `from` not before `to`. So a window
 * never crosses midnight: an evening's runs end the day they start, and one past midnight would be two days' windows.
 */
export function parseHours(given: unknown): { hours: Hours } | { error: string } {
  if (given === undefined) return { hours: HOURS };
  if (typeof given !== "object" || given === null || Array.isArray(given)) return { error: `hours must be an object of ${HOUR_KEYS.join(", ")}, each optional` };
  const raw = given as Record<string, unknown>;
  const unknown = Object.keys(raw).filter((k) => !(HOUR_KEYS as string[]).includes(k));
  if (unknown.length) return { error: `hours has ${unknown.length} key(s) the runner doesn't know (it knows ${HOUR_KEYS.join(", ")})` };
  const { timeZone = HOURS.timeZone, days = HOURS.days, from = HOURS.from, to = HOURS.to } = raw;
  const zone = zoneNamed(timeZone);
  if (zone === null) return { error: "hours.timeZone must be a time zone's name, such as America/Chicago" };
  if (!Array.isArray(days) || days.length === 0 || days.some((d) => !WEEK.includes(d)) || new Set(days).size !== days.length) return { error: `hours.days must be a list of one or more of ${WEEK.join(", ")}, each once` };
  const time = (v: unknown): v is string => typeof v === "string" && /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(v);
  if (!time(from)) return { error: "hours.from must be a time as HH:MM on the 24-hour clock" };
  if (!time(to)) return { error: "hours.to must be a time as HH:MM on the 24-hour clock" };
  if (secondsOf(from) >= secondsOf(to)) return { error: `hours.from (${from}) must be before hours.to (${to}): a window doesn't cross midnight` };
  return { hours: { timeZone: zone, days: WEEK.filter((d) => days.includes(d)), from, to } };
}

/** A time zone by its name as Intl writes it (`america/chicago` is America/Chicago), or null for what is no zone's name. An offset (`-06:00`) is none: it holds no daylight saving time. */
function zoneNamed(v: unknown): string | null {
  if (typeof v !== "string" || !/^[A-Za-z]/.test(v)) return null;
  try {
    return clockOf(v).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

const zoneText = (h: Hours): string => (h.timeZone === CENTRAL_ZONE ? "Central" : h.timeZone);
const daysText = (h: Hours): string => (h.days.join() === WEEKDAYS.join() ? "weekdays" : h.days.length === WEEK.length ? "every day" : h.days.join(", "));

/** The hours in words, for --plan, `setup.ts verify` and a tick whose config sets them. */
export const hoursText = (h: Hours): string => `${daysText(h)}, ${h.from} to ${h.to} ${zoneText(h)}`;

/** Whether `h` holds the default's values, so a reader can say the config sets none. */
export const isDefaultHours = (h: Hours): boolean => HOUR_KEYS.every((k) => String(h[k]) === String(HOURS[k]));

/** Whether a run may start at `now`, by the hours the config sets: one of their days, from `from` to `to` on the second, by their zone's clock. */
export function inHours(now: Date, hours: Hours): { ok: true } | { ok: false; why: string } {
  const c = readClock(clockOf(hours.timeZone), now);
  if (!hours.days.includes(c.weekday)) return { ok: false, why: `it is ${c.weekday} in ${zoneText(hours)} time, and runs start on ${daysText(hours)} alone` };
  if (c.seconds < secondsOf(hours.from) || c.seconds > secondsOf(hours.to)) return { ok: false, why: `it is outside ${hours.from} to ${hours.to} ${zoneText(hours)}, when runs start` };
  return { ok: true };
}

// ── The limits ──────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The runner's spending limits (decisions 6 and 7; docs, "Limits"): a run's two ceilings, the worker's and the
 * review's `--max-budget-usd` over both their sessions, and the day's caps, the runs started and the dollars spent on
 * one Central day. Beside them, `reworkRounds`: the rework rounds one draft PR may have (SMD-5324, the maintainer's
 * decision 4; docs, "Responding to review"), a whole number, 0 turning rework off. It is no money limit: `moneyText`
 * leaves it out, and `limitsText` says it only where it differs from the default. DEFAULT_LIMITS are the values;
 * config.json's optional `limits` sets any of them (SMD-4963, `parseLimits`), read at each tick and each run, so a
 * change needs no move of the install.
 */
export type Limits = { workerUsd: number; reviewUsd: number; runsPerDay: number; usdPerDay: number; reworkRounds: number };
export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({ workerUsd: 10, reviewUsd: 3, runsPerDay: 3, usdPerDay: 40, reworkRounds: 2 });
/**
 * The least a run's ceiling may be: the $1 the worker's resume and the review's second read each need left (live-run.ts
 * RUN_LIMITS `resumeMinUsd`, `secondReviewMinUsd`). A ceiling below it would give a session a budget the resume rule
 * never uses.
 */
export const SESSION_MIN_USD = 1;
/**
 * Where each limit reads as unusually high: ten times its default. A value at it or past it is taken and used, never
 * refused (the maintainer, 2026-12-11: a refusal would make going past it a change to the code, which the settings exist
 * to spare), but `setup.ts verify`, `live-run.ts --plan` and each tick say it (`limitsWarnings`), since it is more
 * likely a slip of the keyboard than a choice. A slip of one zero lands on it exactly ($400 for $40), so it is warned of
 * at the value itself (review pass 2). The Anthropic Console's workspace limit is the ceiling past all of these.
 */
export const LIMITS_HIGH: Readonly<Limits> = Object.freeze({ workerUsd: 100, reviewUsd: 30, runsPerDay: 30, usdPerDay: 400, reworkRounds: 20 });
/** The limits counted in whole numbers, not dollars. */
const COUNT_KEYS: readonly (keyof Limits)[] = ["runsPerDay", "reworkRounds"];
const LIMIT_KEYS = Object.keys(DEFAULT_LIMITS) as (keyof Limits)[];

/**
 * config.json's `limits`, today's value for each left out (absent, the defaults whole). Refused, naming the setting at
 * fault: anything but an object of the five keys; an amount that isn't a finite number of whole cents (`toCents`), of
 * at least SESSION_MIN_USD for a ceiling (above 0 for the day's dollars); `runsPerDay` not a whole number from 1;
 * `reworkRounds` not a whole number from 0; or a run's two ceilings together over `usdPerDay`, in cents, when no run
 * could ever start. A value at or past LIMITS_HIGH is taken, and warned of (`limitsWarnings`).
 */
export function parseLimits(given: unknown): { limits: Limits } | { error: string } {
  if (given === undefined) return { limits: { ...DEFAULT_LIMITS } };
  if (typeof given !== "object" || given === null || Array.isArray(given)) return { error: `limits must be an object of ${LIMIT_KEYS.join(", ")}, each optional` };
  const raw = given as Record<string, unknown>;
  const unknown = Object.keys(raw).filter((k) => !(LIMIT_KEYS as string[]).includes(k));
  if (unknown.length) return { error: `limits has ${unknown.length} key(s) the runner doesn't know (it knows ${LIMIT_KEYS.join(", ")})` };
  const out: Limits = { ...DEFAULT_LIMITS };
  for (const key of LIMIT_KEYS) {
    const v = raw[key];
    if (v === undefined) continue;
    if (key === "runsPerDay") {
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) return { error: "limits.runsPerDay must be a whole number from 1" };
    } else if (key === "reworkRounds") {
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return { error: "limits.reworkRounds must be a whole number from 0 (0 turns rework off)" };
    } else {
      const day = key === "usdPerDay";
      const floor = day ? "above $0" : `at least $${SESSION_MIN_USD}, what a resume or a second read needs left`;
      const fits = typeof v === "number" && Number.isFinite(v) && (day ? v > 0 : v >= SESSION_MIN_USD);
      if (!fits) return { error: `limits.${key} must be a number of dollars ${floor}` };
      // To the cent, so what verify and --plan show is what a session is given (review pass 2: $10.005 read $10.01).
      if (toCents(v) / 100 !== v) return { error: `limits.${key} must be whole cents (it has ${String(v)})` };
    }
    out[key] = v;
  }
  if (toCents(out.workerUsd) + toCents(out.reviewUsd) > toCents(out.usdPerDay)) return { error: `limits.usdPerDay (${usd(out.usdPerDay)}) is less than a run's two ceilings (${usd(out.workerUsd)} + ${usd(out.reviewUsd)}), so no run could ever start` };
  return { limits: out };
}

/**
 * Dollars as whole cents, for a comparison binary fractions can't tip: 1.1 + 2.2 is 3.3000000000000003, which a plain
 * `>` reads as past 3.3 (review pass 2). NaN and Infinity stay as they are, so a comparison with one still refuses.
 */
export const toCents = (n: number): number => Math.round(n * 100);

/** Dollars as the runner says them: whole ones bare, others to the cent (so $1.10 + $2.20 reads $3.30). */
export const usd = (n: number): string => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

/** The money limits and the day's runs in words, for the day gate's refusal, which they alone decide (SMD-5325 review pass 2). */
export const moneyText = (l: Limits): string =>
  `${usd(l.workerUsd)} a worker and ${usd(l.reviewUsd)} a review (a run's ceilings, ${usd(l.workerUsd + l.reviewUsd)}), ${l.runsPerDay} run(s) and ${usd(l.usdPerDay)} a day`;

/** Every limit in words, for --plan and `setup.ts verify`. */
export const limitsText = (l: Limits): string =>
  moneyText(l) +
  // The rework rounds only where they differ from the default, so a config setting them alone says what it sets
  // (SMD-5325 review pass 1), and the text everyone else reads stays as it was.
  (l.reworkRounds === DEFAULT_LIMITS.reworkRounds ? "" : l.reworkRounds === 0 ? ", rework off" : `, ${l.reworkRounds} rework round(s) a PR`);

/**
 * Each limit at or past LIMITS_HIGH, in words, for `setup.ts verify`, `live-run.ts --plan` and each tick to say: taken
 * and used, but more likely a slip than a choice. None when every limit is under it.
 */
export function limitsWarnings(l: Limits): string[] {
  return LIMIT_KEYS.filter((k) => l[k] >= LIMITS_HIGH[k]).map((k) => {
    const say = (n: number): string => (COUNT_KEYS.includes(k) ? String(n) : usd(n));
    return `limits.${k} is ${say(l[k])}, ten times its default (${say(DEFAULT_LIMITS[k])}) or more: it is used as given, so check it isn't a slip`;
  });
}

/** Whether `l` holds today's values, so a reader can say the config sets none. */
export const isDefaultLimits = (l: Limits): boolean => LIMIT_KEYS.every((k) => l[k] === DEFAULT_LIMITS[k]);

// ── The day's runs and spend ────────────────────────────────────────────────────────────────────────────────────

/**
 * A run's ceilings, the sessions' `--max-budget-usd` (the limits' `workerUsd` and `reviewUsd`): what a role is counted
 * at, at least, when its record can't vouch for it (`runSpend`).
 */
export type Ceilings = { workerUsd: number; reviewUsd: number };

/** A run's ceilings under `l`. */
export const ceilingsOf = (l: Limits): Ceilings => ({ workerUsd: l.workerUsd, reviewUsd: l.reviewUsd });

/**
 * The ceilings a run whose record keeps none ran under: the defaults, since every such record was written before
 * SMD-4963 made the limits settings, when they were fixed at these (review pass 1: the limits now would count a run
 * from before a lowered limit at less than it may have spent).
 */
export const UNRECORDED_CEILINGS: Readonly<Ceilings> = Object.freeze(ceilingsOf(DEFAULT_LIMITS));

/**
 * The ceilings a record says its run ran under (record.ts `ceilings`), when each is an amount a config could have
 * given (`parseLimits`: at least SESSION_MIN_USD); else null. A record is JSON from disk, so its ceilings may be
 * anything, a hand-edited $0 among them (review pass 1).
 */
const recordCeilings = (r: RunRecord): Ceilings | null => {
  const c: unknown = r.ceilings;
  if (typeof c !== "object" || c === null) return null;
  const { workerUsd, reviewUsd } = c as Record<string, unknown>;
  const amount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= SESSION_MIN_USD;
  return amount(workerUsd) && amount(reviewUsd) ? { workerUsd, reviewUsd } : null;
};

/**
 * What a run spent, as its record says (docs, "Limits"): each role's reported costs (run.ts records a resume's and a
 * second read's own increment). A role the record can't vouch for counts at no less than its ceiling: one holding a
 * session that never ended (run.ts writes each session as started before it starts, record.ts SESSION_UNENDED, so a
 * run killed during any session, the worker's resume and the review's second read among them, leaves one however it is
 * then settled), or one whose cost wasn't reported or isn't a cost (NaN, negative). A role's sessions together are
 * held to its ceiling (the resume and the second read get only what the first left), so the ceiling bounds what an
 * unvouched role spent unless it overshot, which a reported cost shows and counts whole. A session killed after it
 * overshot, before its end was recorded, counts at the ceiling: short by that one overshoot (review passes 1 to 4).
 * The ceiling is the one the run ran under, as its record keeps it (SMD-4963), so limits changed since count it by its
 * own sessions' budgets. A record written before records kept them ran under the defaults (UNRECORDED_CEILINGS), and
 * one whose ceilings aren't amounts a config could give is read the same way.
 */
export function runSpend(r: RunRecord): number {
  const c = recordCeilings(r) ?? UNRECORDED_CEILINGS;
  let usd = 0;
  for (const role of ["worker", "review"] as const) {
    let reported = 0;
    let unvouched = false;
    for (const s of r.sessions) {
      if ((s.role === "review" ? "review" : "worker") !== role) continue;
      if (s.ended !== SESSION_UNENDED && typeof s.costUsd === "number" && !Number.isNaN(s.costUsd) && s.costUsd >= 0) reported += s.costUsd;
      else unvouched = true;
    }
    usd += unvouched ? Math.max(reported, c[role === "review" ? "reviewUsd" : "workerUsd"]) : reported;
  }
  return usd;
}

/** How far ahead of now a record's start may be and still be counted as today's (a clock moved back). */
const FUTURE_SLACK_MS = 24 * 3600 * 1000;

/** A time as `toISOString` writes it, the one form a run record's start takes. */
const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** The day's use: the runs started on the Central day, their spend, and each run's name. */
export type DayUse = { day: string; runs: string[]; usd: number };

/**
 * The runs started on `now`'s Central day, by their records, and what they spent (`runSpend`). Every run record counts
 * (the live run writes one only once its claim is made), a rework round's once its worker session started. One started
 * later than `now` counts too (a clock moved back), and one more than a day later refuses, named. A record that can't
 * be read, or whose start, sessions or step aren't a record's, is a problem, not a run left out, and so is a runs
 * directory that is there but can't be read: the caps can't be checked without them. No runs directory yet is a day
 * with no runs.
 */
export function dayUse(state: string, now: Date): { ok: true; use: DayUse } | { ok: false; problem: string } {
  const day = central(now).day;
  if (markerAt(runsDir(state)) === "none") return { ok: true, use: { day, runs: [], usd: 0 } };
  const listed = listRuns(state);
  if (!listed.exists) return { ok: false, problem: `the runs directory ${runsDir(state)} can't be read, so the day's runs can't be counted` };
  if (listed.unreadable.length) return { ok: false, problem: `${listed.unreadable.length} run record(s) can't be read (${listed.unreadable.slice(0, 3).map((n) => shownText(n, 60)).join(", ")}), so the day's runs can't be counted` };
  const runs: string[] = [];
  let usd = 0;
  for (const name of listed.runs) {
    let r: RunRecord;
    try {
      r = readRecord(runDir(state, name));
    } catch (e) {
      return { ok: false, problem: `the run record ${shownText(name, 60)} can't be read (${shownText((e as Error).message, 200)}), so the day's runs can't be counted` };
    }
    // A start as the runner writes one (toISOString): a date read another way could fall on another day.
    const started = typeof r.startedAt === "string" && ISO_Z.test(r.startedAt) ? Date.parse(r.startedAt) : Number.NaN;
    const sessionsOk = Array.isArray(r.sessions) && r.sessions.every((s) => typeof s === "object" && s !== null && !Array.isArray(s));
    if (Number.isNaN(started) || !sessionsOk || !STEPS.includes(r.step)) return { ok: false, problem: `the run record ${shownText(name, 60)} has no start, sessions or step a record has, so the day's runs can't be counted` };
    // A start later than now (the clock moved back) counts as today's: counted too much, never too little. One more
    // than a day ahead would hold a run of every day until then, so it refuses, named, for a person (review pass 3).
    if (started > now.getTime() + FUTURE_SLACK_MS) return { ok: false, problem: `the run record ${shownText(name, 60)} started at ${r.startedAt}, more than a day after now: the clock was wrong when it was written, so mend its start or remove it before the day's runs can be counted` };
    if (started <= now.getTime() && central(new Date(started)).day !== day) continue;
    // A rework round counts once its worker session started (run.ts writes the session's entry before it starts it):
    // one that ended before, at a conflict or a service not answering, spent nothing (SMD-5327 PR 2a); nor did one
    // whose worker session Anthropic left unanswered before its first tool call (record.ts `roundWorkerBegan`, PR 2c-1
    // review pass 1).
    if (isRound(r) && !roundWorkerBegan(r)) continue;
    runs.push(name);
    usd += runSpend(r);
  }
  return { ok: true, use: { day, runs, usd } };
}

/**
 * Whether the day admits another run under `l`: fewer than `runsPerDay` started, and the day's spend plus a run's
 * ceilings within `usdPerDay`. A refusal names the limits it used, so a changed limit shows in the tick's line.
 */
export function dayAdmits(use: DayUse, l: Limits): { ok: true } | { ok: false; why: string } {
  if (![l.workerUsd, l.reviewUsd].every((v) => Number.isFinite(v) && v >= 0)) return { ok: false, why: "a run's ceilings aren't amounts, so the day's spend can't be checked" };
  if (!(Number.isSafeInteger(l.runsPerDay) && l.runsPerDay >= 1 && Number.isFinite(l.usdPerDay))) return { ok: false, why: "the day's caps aren't a count and an amount, so the day can't be checked" };
  const under = `(the limits: ${moneyText(l)})`;
  if (use.runs.length >= l.runsPerDay) return { ok: false, why: `${use.runs.length} run(s) started on ${use.day} already, and the day's cap is ${l.runsPerDay} ${under}` };
  const ceiling = l.workerUsd + l.reviewUsd;
  // Written so a figure that isn't a number refuses: NaN compares false either way. Compared in whole cents, so a sum
  // binary fractions push a hair over ($0.10 + $0.20 + $13 against $13.30) isn't read as past it; a spend within half a
  // cent of the day's dollars is read as at them (review pass 2).
  if (!(toCents(use.usd + ceiling) <= toCents(l.usdPerDay))) return { ok: false, why: `${use.day}'s spend is $${use.usd.toFixed(2)}, and a run's ceilings ($${ceiling.toFixed(2)}) on top would pass the day's ${usd(l.usdPerDay)} ${under}` };
  return { ok: true };
}

// ── The gates, in order ─────────────────────────────────────────────────────────────────────────────────────────

/** Which gate refused: the kill switch, the hours, or the day's runs and spend. */
export type Gate = "kill switch" | "hours" | "day";

/**
 * Step 1's own gates, in order: the kill switch, the hours, then the day's runs and spend. The first that refuses ends
 * the tick quietly with its reason; a day that can't be counted refuses too. Whether GitHub and Linear answer is the
 * tick's to read (an outage, `noteOutage`), after these.
 */
export function checkGates(a: { runnerDir: string; state: string; now: Date; hours: Hours; limits: Limits }): { open: true; use: DayUse } | { open: false; gate: Gate; why: string } {
  const sw = killSwitch(a.runnerDir);
  if (sw.on) return { open: false, gate: "kill switch", why: `the kill switch is on: ${sw.reason}` };
  const hours = inHours(a.now, a.hours);
  if (!hours.ok) return { open: false, gate: "hours", why: hours.why };
  // Each run counted by its own ceilings, not the limits now: a.limits judge only the run to come (dayAdmits).
  const use = dayUse(a.state, a.now);
  if (!use.ok) return { open: false, gate: "day", why: use.problem };
  const admits = dayAdmits(use.use, a.limits);
  if (!admits.ok) return { open: false, gate: "day", why: admits.why };
  return { open: true, use: use.use };
}

// ── Outages ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** The outage count's file, in the state directory. */
export const OUTAGES_FILE = "outages.json";

/** How many ticks in a row ending in an outage turn the kill switch on. */
export const OUTAGE_TICKS = 3;

/** The outage count: the ticks in a row that ended in one, each with when and why (the last OUTAGE_TICKS kept). */
export type Outages = { count: number; ticks: { at: string; why: string }[] };

/**
 * The outage count as its file has it: none when there is no file. One that isn't a plain file (a link, a directory, a
 * pipe, never opened), can't be read, or isn't a count is a problem, its count read as none; each tick's time and
 * reason are cut short as they are read.
 */
export function readOutages(state: string): { outages: Outages; problem: string | null } {
  const path = join(state, OUTAGES_FILE);
  const none: Outages = { count: 0, ticks: [] };
  const at = markerAt(path);
  if (at === "none") return { outages: none, problem: null };
  if (at === "other") return { outages: none, problem: `${path} is there but no plain file (a link, a directory, a pipe, or a path that can't be checked)` };
  try {
    const v = JSON.parse(readPlain(path)) as Outages;
    if (!Number.isSafeInteger(v.count) || v.count < 0 || !Array.isArray(v.ticks) || !v.ticks.every((t) => typeof t?.at === "string" && typeof t?.why === "string")) throw new Error("not an outage count");
    return { outages: { count: v.count, ticks: v.ticks.slice(-OUTAGE_TICKS).map((t) => ({ at: shownText(t.at, 40), why: shownText(t.why, REASON_CHARS) })) }, problem: null };
  } catch (e) {
    return { outages: none, problem: `${path} can't be read as an outage count (${shownText((e as Error).message, 120)})` };
  }
}

/** Writes all of `text` at `fd`, however many writes it takes. */
function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at, bytes.length - at);
}

/**
 * Writes a file whole: a temporary file, synced, renamed over it, so a reader meets the old text or the new, never a
 * torn one.
 */
function writeWhole(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeAll(fd, text);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw e;
  }
  closeSync(fd);
  try {
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Counts a tick that ended in an outage (GitHub or Linear not answering). The OUTAGE_TICKS-th in a row turns the kill
 * switch on, with each tick's reason, and the count starts again, so a switch the maintainer removes starts a fresh
 * count. A count that can't be kept, read or written, turns the switch on at this outage, since the runner can't
 * tell how many came in a row (review pass 1). A switch that couldn't be written keeps the count, so the next outage
 * tries again. `tripped` says the switch was turned on by this call; `problems` says what couldn't be read or written.
 */
export function noteOutage(state: string, runnerDir: string, why: string, now: Date): { count: number; tripped: boolean; problems: string[] } {
  const path = join(state, OUTAGES_FILE);
  const problems: string[] = [];
  const read = readOutages(state);
  if (read.problem) problems.push(read.problem);
  const ticks = [...read.outages.ticks, { at: now.toISOString(), why: shownText(why, REASON_CHARS) }].slice(-OUTAGE_TICKS);
  const count = read.outages.count + 1;
  const next: Outages = { count, ticks };
  let unkept = read.problem;
  if (count < OUTAGE_TICKS && unkept === null) {
    try {
      writeWhole(path, `${JSON.stringify(next)}\n`);
      return { count, tripped: false, problems };
    } catch (e) {
      unkept = `the outage count ${path} couldn't be written: ${(e as Error).message}`;
      problems.push(unkept);
    }
  }
  const reason = count >= OUTAGE_TICKS
    ? `${count} ticks in a row ended in an outage: ${ticks.map((t) => `${t.at}: ${t.why}`).join("; ")}`
    : `a tick ended in an outage (${ticks[ticks.length - 1].why}) while the outage count can't be kept, so the runner can't tell how many came in a row: ${unkept}`;
  const sw = writeKillSwitch(runnerDir, reason, now);
  if (sw.problem !== undefined) problems.push(sw.problem);
  if (!("written" in sw)) {
    // The count is kept where it can be, so the next outage tries the switch again: at least one short of the switch,
    // since a count that couldn't be read started again from nothing (review pass 2).
    try {
      writeWhole(path, `${JSON.stringify({ ...next, count: Math.max(count, OUTAGE_TICKS - 1) })}\n`);
    } catch (e) {
      const p = `the outage count ${path} couldn't be written: ${(e as Error).message}`;
      if (!problems.includes(p)) problems.push(p);
    }
    return { count, tripped: false, problems };
  }
  try {
    rmSync(path, { force: true });
  } catch (e) {
    problems.push(`the outage count ${path} couldn't be cleared once the kill switch was on: ${(e as Error).message}`);
  }
  return { count, tripped: sw.written, problems };
}

/**
 * Clears the outage count: a tick whose GitHub and Linear answered breaks the row. A problem when it can't be
 * removed.
 */
export function clearOutages(state: string): string | null {
  const path = join(state, OUTAGES_FILE);
  try {
    if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) rmSync(path, { force: true });
    return null;
  } catch (e) {
    return `the outage count ${path} couldn't be cleared: ${(e as Error).message}`;
  }
}
