// How OB1_PLUGINS is split into names. A module that imports nothing: the
// coordinator (db/coordinator.ts, for its dispatch) reads which plugins are
// enabled without loading core/plugins.ts, whose registry imports every
// plugin's code. core/plugins.ts hands it on to the servers' readers.

/** The plugin names OB1_PLUGINS lists: comma-separated, each trimmed, blanks dropped. */
export function pluginNames(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((n) => n.trim()).filter(Boolean);
}
