/**
 * 加载性能冒烟：在已启动的无头浏览器上禁用缓存重载一次 1440×900 首页。
 * 用法：CDP_PORT=9333 node qa/load-perf.mjs
 * 结果写到 qa/load-perf-results.json，供 README 与后续发布回归引用。
 */
import { writeFile } from 'node:fs/promises';
import { connectPage, sleep } from './cdp.mjs';

const port = Number(process.env.CDP_PORT || 9333);
const cdp = await connectPage('127.0.0.1:4173', port);
cdp.events.length = 0;
await cdp.send('Network.enable');
await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
await cdp.setViewport(1440, 900, { mobile: false, dpr: 1 });

const startedAt = Date.now();
await cdp.send('Page.reload', { ignoreCache: true });
let loading = null;
let guard = 0;
while (guard < 900) {
  try {
    loading = await cdp.evaluate(
      'window.__planetDebug && window.__planetDebug.getLoadingState ? window.__planetDebug.getLoadingState() : null',
    );
  } catch {}
  if (loading?.landmarks?.ready && loading.character?.ready) break;
  guard += 1;
  await sleep(100);
}
const reloadReadyWallMs = Date.now() - startedAt;
await sleep(700);

if (!loading) throw new Error('Loading state was not exposed');
const after = await cdp.evaluate(`(() => {
  const resources = performance.getEntriesByType('resource').map((r) => ({
    name: r.name.split('/').pop(),
    bytes: r.transferSize || 0,
    durationMs: Math.round(r.duration),
  }));
  const glb = resources.filter((r) => r.name.endsWith('.glb'));
  return {
    loading: window.__planetDebug.getLoadingState(),
    landmarks: (() => { const s = window.__planetDebug.getLandmarksState(); return {
      loaded: s.loaded, total: s.total, glbCount: s.glbCount, uniqueModelCount: s.uniqueModelCount,
      placeholderCount: s.placeholderCount, fallbackCount: s.fallbackCount, errors: s.errors,
      totalTrianglesBefore: s.totalTrianglesBefore, totalTrianglesAfter: s.totalTrianglesAfter,
    }; })(),
    character: (() => { const s = window.__planetDebug.getCharacterState(); return {
      ready: s.ready, source: s.characterSource, trianglesBefore: s.characterTrianglesBefore,
      trianglesAfter: s.characterTrianglesAfter, gaitShaderActive: s.gaitShaderActive,
    }; })(),
    render: window.__planetDebug.getState().render,
    resources,
    totalResourceMb: +(resources.reduce((n, r) => n + r.bytes, 0) / 1048576).toFixed(1),
    glbPayloadMb: +(glb.reduce((n, r) => n + r.bytes, 0) / 1048576).toFixed(1),
    glbResources: glb.length,
  };
})()`);
const errors = cdp.events.filter(
  (event) =>
    event.method === 'Runtime.exceptionThrown' ||
    (event.method === 'Log.entryAdded' && event.params.entry.level === 'error') ||
    (event.method === 'Runtime.consoleAPICalled' && event.params.type === 'error'),
);

const checks = {
  firstFrameBeforeAssets:
    loading.firstFrameAt != null &&
    loading.assetsStartedAt != null &&
    loading.assetsStartedAt >= loading.firstFrameAt,
  landmarksLoaded:
    after.landmarks.loaded === after.landmarks.total &&
    after.landmarks.total === 15 &&
    after.landmarks.glbCount === 15 &&
    after.landmarks.uniqueModelCount === 13 &&
    after.landmarks.placeholderCount === 0 &&
    after.landmarks.fallbackCount === 0 &&
    after.landmarks.errors.length === 0,
  characterReady: after.character.ready && after.character.source === 'glb' && after.character.gaitShaderActive,
  overlaysSettled:
    loading.bootScreenHidden === true &&
    after.loading.loadProgressHidden === true &&
    after.loading.landmarks.ready === true,
  glbPayloadUnder30Mb: after.glbPayloadMb < 30,
  totalPayloadUnder35Mb: after.totalResourceMb < 35,
  reloadUnder5s: reloadReadyWallMs < 5000,
  noConsoleErrors: errors.length === 0,
};

const result = {
  timestamp: new Date().toISOString(),
  viewport: { width: 1440, height: 900, dpr: 1, mobile: false },
  cache: 'disabled',
  reloadReadyWallMs,
  timeline: {
    firstFrameAt: Math.round(loading.firstFrameAt),
    assetsStartedAt: Math.round(loading.assetsStartedAt),
    landmarksReadyAt: Math.round(loading.landmarksReadyAt),
    firstFrameToLandmarksMs: Math.round(loading.landmarksReadyAt - loading.firstFrameAt),
    assetWindowMs: Math.round(loading.landmarksReadyAt - loading.assetsStartedAt),
  },
  after,
  errorCount: errors.length,
  checks,
  passed: Object.values(checks).every(Boolean),
};
await writeFile(new URL('./load-perf-results.json', import.meta.url), JSON.stringify(result, null, 2));
console.log(JSON.stringify({
  reloadReadyWallMs,
  timeline: result.timeline,
  glbPayloadMb: after.glbPayloadMb,
  totalResourceMb: after.totalResourceMb,
  landmarks: after.landmarks,
  character: after.character,
  checks,
  passed: result.passed,
}, null, 2));
cdp.close();
if (!result.passed) process.exitCode = 1;
