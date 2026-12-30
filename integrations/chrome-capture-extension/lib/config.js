(function (global) {
  'use strict';

  // Daemonic Brain Capture — configuration module
  //
  // All user-specific values (API base URL, API key, per-platform toggles, etc.)
  // live in chrome.storage. There is deliberately NO hardcoded Supabase project
  // URL in this extension — the user supplies their own brain's REST core URL
  // on the first-run config screen. Until configured, the service
  // worker refuses to make outbound requests and the popup surfaces a
  // "Configure" call to action under the manifest's name.

  // The extension's one console prefix and one not-configured message, for
  // every script that loads this one: the service worker, both pages and the
  // content scripts (SMD-4093). Literals, never read from the manifest:
  // test-rest [10] runs this file in a sandbox holding chrome.storage alone.
  // The display name the pages show is the manifest's.
  const LOG_PREFIX = '[Daemonic Brain Capture]';
  const NOT_CONFIGURED_MESSAGE =
    "Daemonic Brain Capture is not configured. Open the Configure screen from the extension's popup and save your brain's REST core URL and API key.";

  // The one logger shape: LOG, WARN and ERR each take a message and then
  // anything console takes after it, and write the prefix first, then the
  // scope where one is given ('Gemini', 'Bridge'), so one DevTools filter on
  // the prefix finds every line the extension writes.
  function logger(scope) {
    const head = scope ? `${LOG_PREFIX} ${scope}:` : LOG_PREFIX;
    return {
      LOG: (msg, ...rest) => console.log(`${head} ${msg}`, ...rest),
      WARN: (msg, ...rest) => console.warn(`${head} ${msg}`, ...rest),
      ERR: (msg, ...rest) => console.error(`${head} ${msg}`, ...rest)
    };
  }

  const { WARN } = logger();

  const STORAGE_KEYS = {
    settings: 'ob_capture_settings',
    apiKey: 'ob_capture_api_key',
    // apiEndpoint moved to chrome.storage.local alongside apiKey — both are
    // per-device and must not follow the user's Google account across
    // profiles. See README Security section for rationale.
    //
    // A key of its own since the REST core (SMD-1931): a URL saved under the
    // old key ('ob_capture_api_endpoint', or in sync before that) named the
    // retired open-brain-rest gateway and reaches nothing now. Read under this
    // key, an upgraded install is unconfigured until the user enters the REST
    // core's URL — the banner asks, and the retry queue waits instead of
    // dead-lettering every capture on the old URL's 404.
    apiEndpoint: 'ob_capture_rest_core_endpoint',
    // The retired gateway's URL, read only to remove it.
    legacyApiEndpoint: 'ob_capture_api_endpoint',
    // Explicit boolean flag (chrome.storage.local) that signals the last
    // setConfig() write had to fall back to local because chrome.storage.sync
    // rejected the write (QUOTA_BYTES, managed policy, sync disabled).
    // While this flag is true, getConfig() MUST read the non-secret settings
    // blob from chrome.storage.local, not from sync — otherwise a subsequent
    // sync read would return whatever stale/empty value sync holds and
    // silently snap toggles back to defaults. The flag is cleared on the
    // next successful sync write.
    localFallbackActive: 'ob_capture_local_fallback_active',
    captureLog: 'ob_capture_log',
    retryQueue: 'ob_capture_retry_queue',
    seenFingerprints: 'ob_capture_seen_fingerprints',
    syncTimestamps: 'ob_capture_sync_timestamps',
    syncState: 'ob_capture_sync_state',
    syncTimestampsChatGPT: 'ob_capture_sync_timestamps_chatgpt',
    syncStateChatGPT: 'ob_capture_sync_state_chatgpt'
  };

  // No default endpoint. Users MUST supply their own brain's REST core URL
  // (SMD-1931): the stack's opt-in public route, e.g.
  //   https://brain.example.com/api
  const DEFAULT_SETTINGS = {
    apiEndpoint: '',
    apiKey: '',
    enabledPlatforms: {
      chatgpt: true,
      claude: true,
      gemini: true
    },
    // NOTE: the user-level "capture mode" setting (Auto/Manual toggle) was
    // removed in the initial public release because ambient capture was
    // never wired up. Per-message captureMode on ingest payloads remains
    // ('manual' for user clicks, 'sync' for bulk import) — that's a
    // source-provenance hint, not a user preference.
    //
    // NOTE: the former `minResponseLength` slider was also removed: it
    // only gated ambient capture, which does not exist. Manual capture and
    // bulk sync deliberately bypass any such gate (the user explicitly
    // asked to capture the turn), so the control was dead UI. Legacy saved
    // settings that still carry `minResponseLength` are harmless — they
    // are dropped during mergeSettings().
    autoSyncEnabled: false,
    autoSyncIntervalMinutes: 15
  };

  const PLATFORM_DEFINITIONS = {
    chatgpt: {
      id: 'chatgpt',
      label: 'ChatGPT',
      sourceTypes: {
        ambient: 'chatgpt_ambient',
        backfill: 'chatgpt_backfill',
        manual: 'chatgpt_manual'
      },
      matches: ['https://chatgpt.com/*', 'https://chat.openai.com/*']
    },
    claude: {
      id: 'claude',
      label: 'Claude',
      sourceTypes: {
        ambient: 'claude_ambient',
        backfill: 'claude_backfill',
        manual: 'claude_manual'
      },
      matches: ['https://claude.ai/*']
    },
    gemini: {
      id: 'gemini',
      label: 'Gemini',
      sourceTypes: {
        ambient: 'gemini_ambient',
        backfill: 'gemini_backfill',
        manual: 'gemini_manual'
      },
      matches: ['https://gemini.google.com/*']
    }
  };

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function mergeSettings(raw) {
    const merged = clone(DEFAULT_SETTINGS);
    const incoming = raw && typeof raw === 'object' ? raw : {};

    if (typeof incoming.apiEndpoint === 'string' && incoming.apiEndpoint.trim()) {
      merged.apiEndpoint = incoming.apiEndpoint.trim();
    }
    if (typeof incoming.apiKey === 'string') {
      merged.apiKey = incoming.apiKey.trim();
    }
    if (incoming.enabledPlatforms && typeof incoming.enabledPlatforms === 'object') {
      merged.enabledPlatforms = {
        ...merged.enabledPlatforms,
        ...incoming.enabledPlatforms
      };
    }
    // incoming.captureMode (auto/manual) and incoming.minResponseLength
    // are intentionally ignored — those user-preference controls were
    // removed. Legacy saved settings that still carry the fields are
    // harmless: they're simply dropped during merge.

    return merged;
  }

  function buildRestBase(endpoint) {
    const trimmed = String(endpoint || '').replace(/\/+$/, '');
    if (!trimmed) {
      throw new Error(NOT_CONFIGURED_MESSAGE);
    }
    // The REST core's routes (`/v1/...`) sit under the URL as given.
    return trimmed;
  }

  function getPlatformDefinition(platformId) {
    return PLATFORM_DEFINITIONS[platformId] || null;
  }

  function getSourceType(platformId, captureMode) {
    const platform = getPlatformDefinition(platformId);
    if (!platform) {
      return `${platformId || 'unknown'}_${captureMode || 'ambient'}`;
    }
    return platform.sourceTypes[captureMode] || `${platform.id}_${captureMode}`;
  }

  function resolvePlatformFromUrl(url) {
    if (!url) return null;
    for (const [id, def] of Object.entries(PLATFORM_DEFINITIONS)) {
      for (const pattern of def.matches) {
        const prefix = pattern.replace(/\*$/, '');
        if (url.startsWith(prefix)) return id;
      }
    }
    return null;
  }

  /**
   * Read the full merged configuration from chrome.storage.
   *
   * Privacy posture (post REVIEW BLOCKER fix):
   *   - apiKey AND apiEndpoint now both live in chrome.storage.local only.
   *     Neither follows the user's Google account across devices. This
   *     avoids leaking the endpoint to loaner Chromebooks / shared profiles
   *     and sidesteps chrome.storage.sync's 8KB-per-item / 100KB-total
   *     quota, which can reject silently for long URLs + settings.
   *   - Non-secret preferences (platform toggles) still live in
   *     chrome.storage.sync so they follow the user. If sync is disabled
   *     or over quota we fall back to local-only transparently.
   */
  async function getConfig() {
    const [syncStored, localStored, localSettings] = await Promise.all([
      chrome.storage.sync.get({
        [STORAGE_KEYS.settings]: DEFAULT_SETTINGS
      }).catch(() => ({ [STORAGE_KEYS.settings]: DEFAULT_SETTINGS })),
      chrome.storage.local.get({
        [STORAGE_KEYS.apiKey]: '',
        [STORAGE_KEYS.apiEndpoint]: '',
        [STORAGE_KEYS.legacyApiEndpoint]: '',
        [STORAGE_KEYS.localFallbackActive]: false
      }),
      // Fallback local-only settings blob (used when sync is unavailable).
      chrome.storage.local.get({
        [STORAGE_KEYS.settings]: null
      })
    ]);

    const syncSettings = mergeSettings(syncStored[STORAGE_KEYS.settings]);
    const localApiKey = String(localStored[STORAGE_KEYS.apiKey] || '').trim();
    const localApiEndpoint = String(localStored[STORAGE_KEYS.apiEndpoint] || '').trim();
    const localFallbackActive = Boolean(localStored[STORAGE_KEYS.localFallbackActive]);
    const localFallbackSettings = localSettings[STORAGE_KEYS.settings];

    // Migrate legacy installs where the API key lived in sync storage.
    if (!localApiKey && syncSettings.apiKey) {
      try {
        await Promise.all([
          chrome.storage.local.set({
            [STORAGE_KEYS.apiKey]: syncSettings.apiKey
          }),
          chrome.storage.sync.set({
            [STORAGE_KEYS.settings]: {
              ...syncSettings,
              apiKey: '',
              apiEndpoint: ''
            }
          })
        ]);
      } catch (err) {
        WARN('Legacy key migration hit storage error', err);
      }
    }

    // An endpoint left by a legacy install named the retired gateway (see
    // STORAGE_KEYS.apiEndpoint): it is removed, never carried over — the
    // local key at once, sync's copy while sync takes writes (when it does
    // not, the fallback below never reads it, and getConfig need not fail a
    // write on every call).
    if (localStored[STORAGE_KEYS.legacyApiEndpoint]) {
      try {
        await chrome.storage.local.remove(STORAGE_KEYS.legacyApiEndpoint);
      } catch (err) {
        WARN('Legacy endpoint removal hit storage error', err);
      }
    }
    if (syncSettings.apiEndpoint && !localFallbackActive) {
      try {
        await chrome.storage.sync.set({
          [STORAGE_KEYS.settings]: {
            ...syncSettings,
            apiEndpoint: '',
            apiKey: ''
          }
        });
      } catch (err) {
        WARN('Legacy endpoint cleanup hit storage error', err);
      }
    }

    // Fallback selection:
    //   * If the explicit `localFallbackActive` flag is true, trust the
    //     local-stored settings — the last setConfig() write couldn't reach
    //     sync, so sync is known to be stale/empty/rejected.
    //   * Otherwise fall through to syncSettings. We intentionally do NOT
    //     use reference-identity against DEFAULT_SETTINGS here: deserialized
    //     chrome.storage.sync.get() results are always fresh objects and
    //     would never match the module-scope DEFAULT_SETTINGS instance, so
    //     the old `=== DEFAULT_SETTINGS` check was effectively dead and let
    //     non-secret settings silently snap back to defaults after a sync
    //     failure. Console-log while the fallback is active so the user can
    //     diagnose persistence issues.
    let baseSettings;
    if (localFallbackActive && localFallbackSettings) {
      WARN('Local fallback active — reading settings from chrome.storage.local (last sync write failed).');
      baseSettings = mergeSettings(localFallbackSettings);
    } else {
      baseSettings = syncSettings;
    }

    return mergeSettings({
      ...baseSettings,
      apiEndpoint: localApiEndpoint,
      apiKey: localApiKey || baseSettings.apiKey || ''
    });
  }

  /**
   * Persist a configuration update. Writes:
   *   - apiKey + apiEndpoint to chrome.storage.local (private, per-device)
   *   - everything else to chrome.storage.sync (so toggles follow the user)
   * If sync writes fail (QUOTA_BYTES, managed policy, disabled sync) we
   * fall back to writing the non-secret settings blob to chrome.storage.local
   * so the extension keeps working instead of silently dropping saves.
   */
  async function setConfig(partial) {
    const current = await getConfig();
    const merged = mergeSettings({ ...current, ...(partial || {}) });

    // Always write secrets to local first — this must not fail silently.
    await chrome.storage.local.set({
      [STORAGE_KEYS.apiKey]: merged.apiKey,
      [STORAGE_KEYS.apiEndpoint]: merged.apiEndpoint
    });

    const nonSecretSettings = {
      ...merged,
      apiKey: '',
      apiEndpoint: ''
    };

    try {
      await chrome.storage.sync.set({
        [STORAGE_KEYS.settings]: nonSecretSettings
      });
      // Sync write succeeded — clear the fallback flag so getConfig() resumes
      // reading from sync. A stale local-fallback blob left behind is
      // harmless; the flag is what controls the read path.
      await chrome.storage.local.set({
        [STORAGE_KEYS.localFallbackActive]: false
      });
    } catch (err) {
      // Typical causes: QUOTA_BYTES_PER_ITEM, enterprise policy disables
      // sync, or the user signed out of Chrome sync. Fall back to local and
      // flip the explicit flag so getConfig() reads from local on the next
      // pass. Without the flag the fallback blob would be written but never
      // read back (sync reads return an empty/stale value, so settings
      // silently snap to defaults).
      WARN('chrome.storage.sync.set failed, falling back to local-only', err);
      await chrome.storage.local.set({
        [STORAGE_KEYS.settings]: nonSecretSettings,
        [STORAGE_KEYS.localFallbackActive]: true
      });
    }

    return merged;
  }

  /**
   * Returns true if the extension has enough configuration to make outbound
   * requests. Both the API base URL and the API key must be present.
   */
  function isConfigured(config) {
    if (!config) return false;
    return Boolean(String(config.apiEndpoint || '').trim() && String(config.apiKey || '').trim());
  }

  global.OBConfig = {
    LOG_PREFIX,
    NOT_CONFIGURED_MESSAGE,
    logger,
    DEFAULT_SETTINGS,
    PLATFORM_DEFINITIONS,
    STORAGE_KEYS,
    mergeSettings,
    buildRestBase,
    getPlatformDefinition,
    getSourceType,
    resolvePlatformFromUrl,
    getConfig,
    setConfig,
    isConfigured
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
