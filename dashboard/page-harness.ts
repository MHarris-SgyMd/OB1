/**
 * page-harness.ts — what an offline suite of a GUI page needs, once: importing it lets the suite import a page's
 * +page.svelte and +page.server.ts as they are. Shared by test-approvals-page.ts, whose harness it was, and
 * test-window-marks.ts (SMD-5728); test-parts-page.ts keeps its own, which also records what it loaded and compiled.
 *
 * A Bun plugin compiles a component by the dashboard's own Svelte with the options the build gives it, writes
 * SvelteKit's `$lib` as the library's own path in what it loads, and stands in for `$app/paths` and for the core's
 * reader and writer (`$lib/server/rest`), which answer what a row sets in `core` and keep what they were asked. No
 * stack, no server, no generated file. A suite imports its pages with `await import(…)`, after this module.
 */

import { join } from 'node:path';
import { compile } from 'svelte/compiler';
import svelteConfig from './svelte.config.js';

const LIB = join(import.meta.dir, 'src/lib');
const CORE = 'gui-test:the-core';
export type Asked = { op: string; input: unknown };
/**
 * What the stand-ins answer. `reply`, where a row sets it, answers `readOrRefused` by what was asked (SMD-3303: a walk
 * of the proposals' pages, each by its cursor, or a refusal by its status and body); otherwise it answers `answer`.
 */
export const core: { asked: Asked[]; answer: unknown; reply: ((op: string, input: unknown) => { status: number; body: unknown }) | null; wrote: Asked[]; writes: { status: number; ok: boolean; body: unknown }; may: Set<string> } =
	{ asked: [], answer: null, reply: null, wrote: [], writes: { status: 200, ok: true, body: {} }, may: new Set() };
const codeOf = (body: unknown) => (typeof body === 'object' && body !== null && typeof (body as { code?: unknown }).code === 'string' ? (body as { code: string }).code : undefined);
/** SvelteKit's `$lib` as the library's own path; the core's reader and writer as this module's stand-in (test-parts-page.ts's rule). */
const inLib = (code: string): string =>
	code.replace(/(from\s*|import\s*\(\s*)(['"])\$lib\/([^'"]+)\2/g, (_m, lead: string, _q: string, rest: string) =>
		`${lead}${JSON.stringify(rest === 'server/rest' ? CORE : join(LIB, /\.[a-z]+$/.test(rest) ? rest : `${rest}.ts`))}`);
type BuildOptions = Record<string, unknown>;
/**
 * A component compiled with the options the build gives it (svelte.config.js): for the server, as this module loads a
 * page, or for the browser, as test-approvals-page.ts reads a page's filter menus (SMD-4612). One function, so the two
 * cannot be compiled differently.
 */
export const compileAsBuilt = async (source: string, filename: string, generate: 'server' | 'client' = 'server'): Promise<string> => {
	const ask = (svelteConfig as { vitePlugin?: { dynamicCompileOptions?: (data: { filename: string; code: string; compileOptions: BuildOptions }) => unknown } }).vitePlugin?.dynamicCompileOptions;
	const options: BuildOptions = { generate, dev: false, ...((await ask?.({ filename, code: '', compileOptions: {} })) as BuildOptions | undefined ?? {}), filename };
	return compile(source, options as never).js.code;
};
Bun.plugin({
	name: 'the-page-compiled-for-the-server',
	setup: (build) => {
		build.onLoad({ filter: /\.svelte$/ }, async ({ path }) => ({ contents: inLib(await compileAsBuilt(await Bun.file(path).text(), path)), loader: 'js' }));
		build.onLoad({ filter: /\+page\.server\.ts$/ }, async ({ path }) => ({ contents: inLib(await Bun.file(path).text()), loader: 'ts' }));
		build.module('$app/paths', () => ({ exports: { base: '/dashboard' }, loader: 'object' }));
		build.module(CORE, () => ({
			exports: {
				read: async (_e: unknown, _s: unknown, op: string, input: unknown) => { core.asked.push({ op, input }); return core.answer; },
				// rest.ts's: a 400 with one of `codes` handed back; any other refusal thrown, as the page's error is.
				readOrRefused: async (_e: unknown, _s: unknown, op: string, input: unknown, codes: readonly string[]) => {
					core.asked.push({ op, input });
					const r = core.reply ? core.reply(op, input) : { status: 200, body: core.answer };
					if (r.status < 400) return { ok: true, body: r.body };
					const code = codeOf(r.body);
					if (r.status === 400 && code !== undefined && codes.includes(code)) return { ok: false, code, facts: r.body };
					throw Object.assign(new Error(`the page's error: ${r.status} ${code ?? ''}`.trimEnd()), { status: r.status });
				},
				write: async (_e: unknown, _s: unknown, op: string, input: unknown) => { core.wrote.push({ op, input }); return { ...core.writes, headers: new Headers(), sent: true }; },
				may: (_s: unknown, op: string) => core.may.has(op),
				codeOf,
			},
			loader: 'object',
		}));
	},
});

/** A rendered text's five escapes, read back. */
export const unescaped = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
/** An element's text by its test id, up to the element's end. */
export const said = (html: string, id: string): string | null => {
	const m = new RegExp(`<([a-z][a-z0-9]*) [^<>]*data-testid="${id}"[^<>]*>([\\s\\S]*?)</\\1>`).exec(html);
	return m ? unescaped(m[2].replace(/<!--[\s\S]*?-->/g, '').replace(/<[^<>]+>/g, '')) : null;
};
