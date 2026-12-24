/**
 * plugin-logins.d.mts — types for plugin-logins.mjs.
 *
 * plugin-logins.mjs is plain JavaScript, like the config.mjs it moved out of
 * (SMD-4745). A TypeScript consumer would see `any`, which `tsc --noEmit`
 * rejects under `noImplicitAny`; this file is the missing half. CI's typecheck
 * reads this file, not plugin-logins.mjs, so a name declared here and
 * missing there passes it — a static import of the name then fails when its
 * module loads, a dynamic one only when the value is used — and a declared type
 * is never checked against the code.
 */

/** A plugin's name: lower-case words joined by single hyphens (SMD-2310). */
export const PLUGIN_NAME_RE: RegExp;
/** A plugin's own Postgres schema, the role that owns it and the login role its SQL runs on: `plugin_<name>`, `ob1_plugin_<name>`, `ob1_plugins_<name>`, hyphens read as underscores (SMD-2310, SMD-2756). */
export function pluginIdents(name: string): { schema: string; role: string; login: string };
/** The one login role every plugin's SQL ran on before SMD-2756, SET on every plugin role: the migrator retires it. */
export const SHARED_PLUGIN_LOGIN: string;
/** A plugin's login password: the hex HMAC-SHA256 of its login role's name under OB1_PLUGIN_DB_PASSWORD (SMD-2756). */
export function pluginLoginPassword(secret: string, name: string): string;
/** `url` as the plugin's login role with its derived password, every other part kept. */
export function pluginLoginUrl(url: string, name: string, secret: string): string;
/** What in a plugin's schema its role does not own — relations, routines, types — each with the ALTER keyword that hands it back and its owner; none for a missing role (SMD-2310). */
export function pluginForeignOwned(sql: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>, schema: string, role: string): Promise<{ kind: string; ident: string; owner: string }[]>;
