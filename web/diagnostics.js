const LIMIT = 100;
const EVENTS = new Set([
  'host-opened', 'storage-unavailable', 'package-imported', 'archive-size', 'invalid-archive',
  'missing-zip-directory', 'truncated-ios-executable', 'unsupported-package', 'unsupported-engine',
  'package-store-failed', 'package-removed', 'offline-ready', 'offline-unavailable',
  'engine-unavailable', 'engine-started', 'engine-failed', 'save-failed',
  'engine-ios-uikit', 'engine-ios-nib', 'engine-ios-graphics', 'engine-ios-stopped', 'engine-android-jni-ready',
  'engine-android-stopped', 'engine-probe-error',
]);

export function createDiagnostics(history = [], persist = async () => {}) {
  const events = history.filter((entry) => EVENTS.has(entry?.code) && Number.isFinite(entry.at))
    .slice(-LIMIT).map(({ code, at }) => ({ code, at }));
  let writes = Promise.resolve();
  return {
    add(code) {
      if (!EVENTS.has(code)) return;
      events.push({ code, at: Date.now() });
      if (events.length > LIMIT) events.shift();
      const snapshot = events.slice();
      writes = writes.then(() => persist(snapshot)).catch(() => {});
    },
    export({ build, kind, version, offlineReady }) {
      return {
        schema: 1, build, target: 'Cartoon Wars 1', packageType: kind ?? null,
        packageVersion: version ?? null, offlineShellReady: offlineReady === true,
        events: events.slice(),
      };
    },
  };
}
