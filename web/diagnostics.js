const LIMIT = 100;
const EVENTS = new Set([
  'host-opened', 'storage-unavailable', 'package-imported', 'archive-size', 'invalid-archive',
  'missing-zip-directory', 'truncated-ios-executable', 'unsupported-package', 'unsupported-engine', 'encrypted-ios-executable',
  'package-store-failed', 'package-removed', 'offline-ready', 'offline-unavailable',
  'engine-unavailable', 'engine-started', 'engine-failed', 'engine-session-ended', 'game-frame-timing', 'save-failed', 'save-restored', 'audio-failed',
  'startup-reading-executable', 'startup-starting-engine', 'startup-loading-assets', 'startup-intro-loading',
  'startup-intro-muted', 'startup-intro-unmuted', 'startup-intro-soundtrack', 'startup-intro-skipped',
  'checkpoint-loaded', 'checkpoint-saved',
  'startup-intro-playing', 'startup-intro-ended', 'startup-intro-unavailable', 'startup-first-frame', 'startup-timeout',
  'engine-ios-uikit', 'engine-ios-nib', 'engine-ios-graphics', 'engine-ios-frame', 'engine-ios-stopped', 'engine-android-jni-ready',
  'engine-android-stopped', 'engine-probe-error',
]);
const ENGINE_EVENTS = new Set([
  'engine-ios-uikit', 'engine-ios-nib', 'engine-ios-graphics', 'engine-ios-frame', 'engine-ios-stopped',
  'engine-android-jni-ready', 'engine-android-stopped', 'engine-probe-error',
  'engine-failed', 'engine-session-ended',
]);
const PHASES = new Set(['entry', 'native-initializer', 'jni', 'uikit', 'nib-allocation', 'nib-initialization',
  'outlets', 'awake-from-nib', 'delegate', 'layout', 'run-loop', 'draw']);
const STOPS = new Set(['return', 'missing-service', 'memory-fault', 'undefined-instruction',
  'breakpoint', 'guest-supervisor-call', 'execution-budget', 'graphics-failure', 'probe-error', 'host-error', 'cancelled']);
const SERVICE = /^(?:Objective-C (?:structure )?[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$:]*|(?:_+|pthread_|AAsset)[A-Za-z0-9_$]+|(?:UIKit|WebGL|OpenGL|EAGL|Core Graphics|NSString|Guest|iOS|Audio|Android|JNI|JavaVM) [A-Za-z0-9 -]+)$/;
const SAFE_SERVICE_NAMES = new Set([
  'Objective-C object heap', 'Objective-C class metadata', 'Objective-C metadata table format',
  'NSDictionary key count', 'NSDictionary nil key or value', 'NSDictionary variadic arguments',
  'Asynchronous service in a synchronous guest callback', 'Unsupported OpenGL ES profile',
]);
const OBJC_BRIDGES = new Set(['_objc_msgSend', '_objc_msgSend_stret', '_objc_msgSendSuper', '_objc_msgSendSuper2']);
const WORDS = ['pc', 'link', 'instruction', 'graphicsError', 'graphicsParameter', 'framebufferStatus', 'frames', 'textures', 'drawCalls', 'callbacks',
  'faultAddress', 'faultLength', 'audioDecoded', 'audioRequested', 'hostCalls', 'instructionSlices',
  'relocations', 'bindings', 'dependencies', 'initializers', 'completed', 'jniVersion', 'allocationBytes', 'objcHeapBytes',
  'objcLiveObjects', 'guestThread', 'videoFailures', 'mappedBytes', 'mappedLimit', 'mappings'];

const WINDOW_INTERVALS = 300;
const TIMING_METRICS = ['durationMs', 'averageFps', 'medianFrameMs', 'p95FrameMs'];

export function createFrameTiming() {
  const intervals = new Float64Array(WINDOW_INTERVALS);
  const graphics = new Array(WINDOW_INTERVALS);
  let previous;
  let index = 0;
  let count = 0;
  let changed = false;
  return {
    present(now, frame) {
      if (previous !== undefined && now >= previous) {
        intervals[index] = now - previous;
        graphics[index] = frame;
        index = (index + 1) % intervals.length;
        count = Math.min(count + 1, intervals.length);
        changed = true;
      }
      previous = now;
    },
    suspend() {
      previous = undefined;
      if (!changed) return;
      changed = false;
      const sorted = intervals.slice(0, count).sort();
      const duration = sorted.reduce((sum, interval) => sum + interval, 0);
      if (!duration) return;
      const tenths = (n) => Math.round(n * 10) / 10;
      const sample = { intervals: count, durationMs: tenths(duration), averageFps: tenths(1000 * count / duration),
        medianFrameMs: tenths(sorted[Math.ceil(count * 0.5) - 1]), p95FrameMs: tenths(sorted[Math.ceil(count * 0.95) - 1]) };
      const frames = graphics.slice(0, count);
      if (frames.every(Boolean)) {
        sample.averageDrawCalls = tenths(frames.reduce((sum, f) => sum + f.draws, 0) / count);
        sample.averageResolveMs = tenths(frames.reduce((sum, f) => sum + f.resolveMs, 0) / count);
        sample.averagePresentMs = tenths(frames.reduce((sum, f) => sum + f.presentMs, 0) / count);
        sample.batchedFrames = frames.filter((f) => f.submissions > 0).length;
      }
      return sample;
    },
  };
}

function eventRecord(code, at, input, build) {
  const entry = { code, at };
  if (code === 'game-frame-timing') {
    if (input?.game !== 'infinity-blade-1' || !Number.isInteger(input.intervals) || input.intervals < 1 ||
        input.intervals > WINDOW_INTERVALS || !TIMING_METRICS.every((key) => Number.isFinite(input[key]) && input[key] >= 0)) return entry;
    const timing = { game: input.game, intervals: input.intervals };
    if (typeof build === 'string' && /^[a-f0-9]{12}$/.test(build)) timing.build = build;
    for (const key of TIMING_METRICS) timing[key] = input[key];
    for (const key of ['averageDrawCalls', 'averageResolveMs', 'averagePresentMs']) {
      if (Number.isFinite(input[key]) && input[key] >= 0 && input[key] <= 1e6) timing[key] = input[key];
    }
    if (Number.isInteger(input.batchedFrames) && input.batchedFrames >= 0 && input.batchedFrames <= input.intervals) {
      timing.batchedFrames = input.batchedFrames;
    }
    for (const key of ['renderWidth', 'renderHeight']) {
      if (Number.isInteger(input[key]) && input[key] > 0 && input[key] <= 4096) timing[key] = input[key];
    }
    return { ...entry, timing };
  }
  if (!ENGINE_EVENTS.has(code) || !input || !STOPS.has(input.stop) || !PHASES.has(input.phase)) return entry;
  const engine = { phase: input.phase, stop: input.stop };
  if (typeof build === 'string' && /^[a-f0-9]{12}$/.test(build)) engine.build = build;
  if (OBJC_BRIDGES.has(input.bridge)) engine.bridge = input.bridge;
  if (typeof input.service === 'string' && input.service.length <= 128 &&
      (SAFE_SERVICE_NAMES.has(input.service) || SERVICE.test(input.service))) {
    engine.service = input.service;
  }
  if (input.mode === 'arm' || input.mode === 'thumb') engine.mode = input.mode;
  if ([16, 32].includes(input.instructionWidth)) engine.instructionWidth = input.instructionWidth;
  for (const key of WORDS) {
    if (Number.isInteger(input[key]) && input[key] >= 0 && input[key] <= 0xffffffff) engine[key] = input[key];
  }
  return { ...entry, engine };
}

export function createDiagnostics(history = [], persist = async () => {}, build) {
  const events = history.filter((entry) => EVENTS.has(entry?.code) && Number.isFinite(entry.at))
    .slice(-LIMIT).map(({ code, at, engine, timing }) => {
      const details = code === 'game-frame-timing' ? timing : engine;
      return eventRecord(code, at, details, details?.build);
    });
  let writes = Promise.resolve();
  return {
    add(code, engine) {
      if (!EVENTS.has(code)) return;
      events.push(eventRecord(code, Date.now(), engine, build));
      if (events.length > LIMIT) events.shift();
      const snapshot = events.slice();
      writes = writes.then(() => persist(snapshot)).catch(() => {});
    },
    export({ build, target = 'Cartoon Wars 1', kind, version, offlineReady }) {
      return {
        schema: 1, build, target, packageType: kind ?? null,
        packageVersion: version ?? null, offlineShellReady: offlineReady === true,
        events: events.slice(),
      };
    },
  };
}
