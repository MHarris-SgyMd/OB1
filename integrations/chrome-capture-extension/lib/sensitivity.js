(function (global) {
  'use strict';

  // data/sensitivity-patterns.json is generated from the brain's own patterns
  // (db/sensitivity.ts, by scripts/gen-sensitivity-patterns.ts; SMD-4721), and
  // this reads it as the brain's sensitivityOf does: the text NFKC-folded with
  // the hidden characters dropped, the rules marked urlBlind run over it with
  // each URL and base64 payload spaced out, the first restricted rule found
  // alone, else every personal one. The repository's consistency check 58
  // holds this reader to sensitivityOf's verdict over a table of probes.

  const EMPTY_PATTERNS = {
    normalize: null,
    hidden: null,
    urlBlanks: [],
    restricted: [],
    personal: []
  };

  let compiledPatternsPromise = null;

  // The extension's one logger (OBConfig, lib/config.js), which the service
  // worker loads before this file. Check 58 runs this file alone, with a
  // silent console and no OBConfig, so the bare console stands in there.
  function log() {
    return global.OBConfig
      ? global.OBConfig.logger()
      : { WARN: (...args) => console.warn(...args), ERR: (...args) => console.error(...args) };
  }

  function getPatternsUrl() {
    if (global.chrome && global.chrome.runtime && typeof global.chrome.runtime.getURL === 'function') {
      return global.chrome.runtime.getURL('data/sensitivity-patterns.json');
    }
    return 'data/sensitivity-patterns.json';
  }

  function compileOne(entry) {
    if (!entry || typeof entry.pattern !== 'string') {
      return null;
    }
    try {
      return new RegExp(entry.pattern, entry.flags || '');
    } catch (error) {
      log().WARN('Invalid sensitivity pattern skipped', entry, error);
      return null;
    }
  }

  function compileGroup(entries) {
    return (Array.isArray(entries) ? entries : [])
      .map((entry) => {
        const regex = compileOne(entry);
        return regex
          ? { label: String(entry.label || '').trim() || 'pattern', regex, urlBlind: entry.urlBlind === true }
          : null;
      })
      .filter(Boolean);
  }

  /** The text as the patterns read it: normalized as the file says (the core's NFKC), the hidden characters dropped. */
  function foldText(patterns, text) {
    const folded = patterns.normalize ? text.normalize(patterns.normalize) : text;
    return patterns.hidden ? folded.replace(patterns.hidden, '') : folded;
  }

  /** Each URL and base64 payload spaced out, offsets kept, as the brain's hex-key rules read the text. */
  function blankUrls(patterns, text) {
    return patterns.urlBlanks.reduce((value, regex) => value.replace(regex, (match) => ' '.repeat(match.length)), text);
  }

  async function loadPatterns() {
    if (!compiledPatternsPromise) {
      compiledPatternsPromise = fetch(getPatternsUrl())
        .then((response) => {
          if (!response.ok) {
            throw new Error(`Unable to load bundled sensitivity patterns (${response.status})`);
          }
          return response.json();
        })
        .then((raw) => ({
          normalize: raw.fold && typeof raw.fold.normalize === 'string' ? raw.fold.normalize : 'NFKC',
          hidden: compileOne(raw.fold && raw.fold.hidden),
          urlBlanks: (Array.isArray(raw.urlBlanks) ? raw.urlBlanks : []).map(compileOne).filter(Boolean),
          restricted: compileGroup(raw.restricted),
          personal: compileGroup(raw.personal)
        }))
        .catch((error) => {
          // Do NOT cache the failure: a transient startup fetch error would
          // otherwise disable the sensitivity gate (fail-open) for the whole
          // service-worker lifetime. Returning EMPTY_PATTERNS covers only
          // this call; the next call retries the load.
          log().ERR('Sensitivity patterns failed to load — gate degraded for this call only, will retry', error);
          compiledPatternsPromise = null;
          return EMPTY_PATTERNS;
        });
    }

    return compiledPatternsPromise;
  }

  async function detectSensitivity(text) {
    const patterns = await loadPatterns();
    const value = foldText(patterns, String(text || ''));
    let blanked = null;
    for (const entry of patterns.restricted) {
      if (entry.urlBlind && blanked === null) {
        blanked = blankUrls(patterns, value);
      }
      if (entry.regex.test(entry.urlBlind ? blanked : value)) {
        return {
          tier: 'restricted',
          labels: [entry.label]
        };
      }
    }

    const personalMatches = patterns.personal.filter((entry) => entry.regex.test(value)).map((entry) => entry.label);
    if (personalMatches.length > 0) {
      return {
        tier: 'personal',
        labels: [...new Set(personalMatches)]
      };
    }

    return {
      tier: 'standard',
      labels: []
    };
  }

  async function containsRestrictedContent(text) {
    const result = await detectSensitivity(text);
    return result.tier === 'restricted';
  }

  global.OBSensitivity = {
    loadPatterns,
    detectSensitivity,
    containsRestrictedContent
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
