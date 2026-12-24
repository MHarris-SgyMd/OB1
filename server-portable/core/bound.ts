// A plugin operation's bound (SMD-5498; docs/brain-coordinator.md, "Identity",
// "One bound for both implementations"): what a call made on its behalf may do.
// It is the caller's scope intersected with the operation's, and the calls the
// operation's declaration lists. A handler's ctx.call is held to it now. The run
// path (SMD-5501, not built) is to hold a workflow's calls to it as well, so
// swapping a handler for a workflow changes nothing a caller can do.

import type { Scope } from "../auth.ts";
import { scopeOf, unlocks, type ToolName } from "../tools.ts";
import type { PluginScope } from "../plugin-sdk.ts";

/** What an operation or a hook declares: the scope it needs, and the core operations it calls. */
export type Declaration = { readonly scope: PluginScope; readonly calls: readonly ToolName[] };

/** The scope a call made for this declaration acts with, and the calls it may make. */
export type Bound = { readonly scope: PluginScope; readonly calls: ReadonlySet<ToolName> };

/**
 * The bound of a declaration called by a key of `caller`'s scope, or null when
 * the key does not cover the declaration's scope. Scopes are ordered as
 * tools.ts's UNLOCKS has them: write covers read and capture, and read and
 * capture cover themselves alone. So where the key covers the declaration, the
 * intersection is the declaration's own scope (a write key calling a read
 * operation gets a read bound), and where it does not, there is none: the REST
 * core and the MCP server refuse such a caller before any handler runs.
 */
export function boundOf(caller: { scope: Scope }, declared: Declaration): Bound | null {
  if (!unlocks(caller, declared.scope)) return null;
  return { scope: declared.scope, calls: new Set(declared.calls) };
}

/**
 * Whether a bound lets a call through: `ok`; `undeclared`, a call the
 * declaration does not list; or `scope`, any call where there is no bound (a
 * key that does not cover the declaration), and a listed call past the
 * bound's scope. The load refuses that last in a shipped manifest, so only a
 * bound narrowed further than its declaration, as a child run's would be,
 * reaches it.
 */
export function boundAllows(bound: Bound | null, name: ToolName): "ok" | "undeclared" | "scope" {
  if (!bound) return "scope";
  if (!bound.calls.has(name)) return "undeclared";
  return unlocks({ scope: bound.scope }, scopeOf(name)) ? "ok" : "scope";
}
