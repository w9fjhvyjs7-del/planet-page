import { connectPage, sleep } from './cdp.mjs';
import { createDesertField, desertMask, createRng, TAU, terrainSample } from '../src/terrain.js';
import { writeFile } from 'node:fs/promises';

const cdp = await connectPage();
const results = {};

/* ---------- A. offline 30% single-region desert audit ---------- */
{
  const field = createDesertField(0.3, 4096);
  const rng = createRng(24680);
  let total = 0;
  for (let i = 0; i < 50000; i++) {
    const y = rng() * 2 - 1;
    const r = Math.sqrt(1 - y * y);
    const a = rng() * TAU;
    total += desertMask(field, Math.cos(a) * r, y, Math.sin(a) * r, 0.026);
  }
  const rows = 90, cols = 180, mask = new Uint8Array(rows * cols);
  for (let j = 0; j < rows; j++) {
    const y = 1 - (2 * (j + 0.5)) / rows, r = Math.sqrt(1 - y * y);
    for (let i = 0; i < cols; i++) {
      const a = ((i + 0.5) / cols) * TAU;
      mask[j * cols + i] = desertMask(field, Math.cos(a) * r, y, Math.sin(a) * r, 0.05) >= 0.5 ? 1 : 0;
    }
  }
  const seen = new Uint8Array(rows * cols), comps = [];
  for (let s = 0; s < mask.length; s++) {
    if (!mask[s] || seen[s]) continue;
    const stack = [s]; let size = 0; seen[s] = 1;
    while (stack.length) {
      const k = stack.pop(); size++;
      const ci = k % cols, cj = Math.floor(k / cols);
      for (const [di, dj] of [[1,0],[-1,0],[0,1],[0,-1]]) {
        const ni = (ci + di + cols) % cols, nj = cj + dj;
        if (nj < 0 || nj >= rows) continue;
        const nk = nj * cols + ni;
        if (mask[nk] && !seen[nk]) { seen[nk] = 1; stack.push(nk); }
      }
    }
    comps.push(size);
  }
  comps.sort((a, b) => b - a);
  results.desert = {
    coverage: +(total / 50000 * 100).toFixed(2),
    components: comps.length,
    componentShare: comps.map(s => +(s / (rows * cols) * 100).toFixed(2)),
    threshold: field.threshold,
  };
}

/* ---------- A2. relief audit: stronger green ridges, dunes and desert mesas ---------- */
{
  const field = createDesertField(0.3, 4096);
  const samples = 24000;
  const heights = [], greenHeights = [], desertHeights = [], greenRelief = [], duneRelief = [];
  let desertCount = 0, mesaDesert = 0;
  for (let i = 0; i < samples; i++) {
    const y = 1 - (2 * (i + 0.5)) / samples;
    const r = Math.sqrt(1 - y * y);
    const a = i * 2.399963229728653;
    const x = Math.cos(a) * r, z = Math.sin(a) * r;
    const dryness = desertMask(field, x, y, z, 0.026);
    const s = terrainSample(x, y, z, null, dryness);
    heights.push(s.height);
    if (dryness > 0.5) {
      desertCount++;
      desertHeights.push(s.height);
      duneRelief.push(s.duneRelief);
      if (s.mesa > 0.5) mesaDesert++;
    } else {
      greenHeights.push(s.height);
      greenRelief.push(s.greenRelief);
    }
  }
  const mean = (a) => a.reduce((sum, v) => sum + v, 0) / a.length;
  const std = (a) => { const m = mean(a); return Math.sqrt(a.reduce((sum, v) => sum + (v - m) ** 2, 0) / a.length); };
  const hmin = Math.min(...heights), hmax = Math.max(...heights);
  results.terrain = {
    samples,
    heightMin: +hmin.toFixed(4),
    heightMax: +hmax.toFixed(4),
    heightRange: +(hmax - hmin).toFixed(4),
    greenStd: +std(greenHeights).toFixed(4),
    desertStd: +std(desertHeights).toFixed(4),
    greenReliefMax: +Math.max(...greenRelief).toFixed(4),
    duneReliefRange: +(Math.max(...duneRelief) - Math.min(...duneRelief)).toFixed(4),
    desertMesaShare: +(mesaDesert / desertCount).toFixed(3),
  };
}

const clearErrors = () => { cdp.events.length = 0; };
const errors = () => cdp.events.filter(e =>
  e.method === 'Runtime.exceptionThrown' ||
  (e.method === 'Log.entryAdded' && e.params.entry.level === 'error') ||
  (e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error')
).map(e => e.params.exceptionDetails?.text || e.params.entry?.text || JSON.stringify(e.params.args));
const waitCharacter = async () => {
  const started = Date.now();
  while (Date.now() - started < 120000) {
    const s = await cdp.evaluate('window.__planetDebug.getCharacterState()');
    if (s.ready && s.flagReady) {
      const l = await cdp.evaluate('window.__planetDebug.getLandmarksState()');
      if (l && l.ready) return s;
    }
    await sleep(100);
  }
  throw new Error('Character, flag or landmarks did not finish loading');
};
const readState = () => cdp.evaluate(`({
  state: window.__planetDebug.getState(),
  config: window.__planetDebug.getConfig(),
  layers: window.__planetDebug.getLayerTransforms(),
  clouds: window.__planetDebug.getCloudState(),
  surface: window.__planetDebug.getSurfaceCloudState(),
  planet: window.__planetDebug.getPlanetMetrics()
})`);
const angleBetween = (a, b) => 2 * Math.acos(Math.min(1, Math.abs(a.reduce((s,v,i)=>s+v*b[i],0))));
const directionAngle = (a, b) =>
  Math.acos(Math.min(1, Math.max(-1, a.reduce((s,v,i)=>s+v*b[i],0))));
const waitSimSeconds = async (seconds) => {
  const start = await cdp.evaluate('window.__planetDebug.getState().elapsedTime');
  const target = start + seconds;
  for (;;) {
    await sleep(160);
    const now = await cdp.evaluate('window.__planetDebug.getState().elapsedTime');
    if (now >= target) return now;
  }
};
const drain = async (label, dx, dy, steps = 12, stepMs = 28, settleMs = 220) => {
  const x0 = 720, y0 = 450;
  await cdp.send('Input.dispatchMouseEvent', { type:'mouseMoved', x:x0, y:y0, button:'none', buttons:0 });
  await cdp.send('Input.dispatchMouseEvent', { type:'mousePressed', x:x0, y:y0, button:'left', buttons:1, clickCount:1 });
  for (let i = 1; i <= steps; i++) {
    await cdp.send('Input.dispatchMouseEvent', { type:'mouseMoved', x:x0+dx*i/steps, y:y0+dy*i/steps, button:'left', buttons:1 });
    await sleep(stepMs);
  }
  if (settleMs > 0) await sleep(settleMs);
};

/* ---------- B. desktop ---------- */
await cdp.setViewport(1440, 900, { mobile:false, dpr:1 });
await cdp.send('Emulation.setEmulatedMedia', { features:[{ name:'prefers-reduced-motion', value:'no-preference' }] });
await cdp.reload(); clearErrors(); await waitCharacter(); await sleep(450);
const d0 = await readState();
results.vegetationInitial = await cdp.evaluate('window.__planetDebug.getVegetationState()');
results.lighting = await cdp.evaluate('window.__planetDebug.getLightState()');
results.landmarks = await cdp.evaluate('window.__planetDebug.getLandmarksState()');
results.cloudAdjustments = {
  sizeScales: { ...d0.config.params.cloudSizeScale },
  densityScales: { ...d0.config.params.cloudDensityScale },
  followValues: {
    far: d0.clouds.find((c) => c.layer === 'far')?.follow,
    mid: d0.clouds.find((c) => c.layer === 'mid')?.follow,
    near: d0.clouds.find((c) => c.layer === 'near')?.follow,
  },
};
results.cloudCounts = {
  ...d0.config.cloudsByLayer,
  inside: d0.config.cloudsInsideByLayer,
  outside: d0.config.cloudsOutsideByLayer,
  total: d0.config.clouds,
  puffs: d0.config.cloudPuffs,
};
{
  const summarize = (values) => {
    const sorted = values.slice().sort((a, b) => a - b);
    return {
      min: +sorted[0].toFixed(3),
      max: +sorted[sorted.length - 1].toFixed(3),
      ratio: +(sorted[sorted.length - 1] / sorted[0]).toFixed(2),
      count: sorted.length,
    };
  };
  results.cloudSizeVariation = {
    near: summarize(d0.clouds.filter(c => c.layer === 'near').map(c => c.width)),
    surface: summarize(d0.surface.map(s => s.width)),
  };
}
results.renderInfo = {
  baseDistance: d0.state.baseDistance,
  render: d0.state.render,
  config: d0.config,
};
results.planet = d0.planet;
results.zoomCapacity = await cdp.evaluate(`(()=>{
  const d = window.__planetDebug;
  d.setZoom(d.getConfig().params.minZoom);
  const zoom = d.getState().zoom;
  d.resetView();
  return { zoom };
})()`);
results.dom = await cdp.evaluate(`({
  skyDiv: Boolean(document.querySelector('#sky')),
  bodyText: document.body.innerText.trim(),
  visibleTextNodes: [...document.querySelectorAll('body *')].filter(el => el.children.length===0 && el.tagName!=='CANVAS' && el.tagName!=='SCRIPT' && el.getClientRects().length>0 && el.textContent.trim().length>0).length,
  stageBackgroundImage: getComputedStyle(document.querySelector('.stage')).backgroundImage,
  bodyBackgroundImage: getComputedStyle(document.body).backgroundImage,
  canvasAlpha: getComputedStyle(document.querySelector('canvas')).opacity,
  canvasRect: (()=>{const r=document.querySelector('canvas').getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height}})()
})`);
results.resources = await cdp.evaluate(`performance.getEntriesByType('resource').map(r=>({name:r.name.split('/').pop(), status:r.responseStatus||0}))`);
results.resourceOrigins = await cdp.evaluate(`[...new Set(performance.getEntriesByType('resource').map(r=>new URL(r.name).origin))]`);
await cdp.screenshot('qa/final-desktop-1440.png');

// no auto rotation at rest
await sleep(1200);
const dRest = await readState();
results.restStability = {
  quaternionDelta: angleBetween(d0.state.quaternion, dRest.state.quaternion),
  angularVelocity: dRest.state.angularVelocity,
};
results.vegetationWindLater = await cdp.evaluate('window.__planetDebug.getVegetationState()');
results.vegetationLod = await cdp.evaluate(`(()=>{
  const d = window.__planetDebug;
  d.setZoom(0.55);
  const near = d.getVegetationState().grass.visibleAtCurrentZoom;
  d.setZoom(1);
  const middle = d.getVegetationState().grass.visibleAtCurrentZoom;
  d.setZoom(1.22);
  const far = d.getVegetationState().grass.visibleAtCurrentZoom;
  d.setZoom(1);
  return { near, middle, far };
})()`);

// drag & hold
await drain('view', 140, 50);
const dHeld = await readState();
await cdp.screenshot('qa/final-drag.png');
const view = dHeld.state.view;
const yaw = view.yaw, pitch = view.pitch;
const ratio = (layer) => ({
  yaw: yaw !== 0 ? +(dHeld.layers[layer][1] / yaw).toFixed(4) : 0,
  pitch: pitch !== 0 ? +(dHeld.layers[layer][0] / -view.pitch).toFixed(4) : 0,
});
results.drag = {
  view,
  layerRatios: { sky: ratio('sky'), far: ratio('far'), mid: ratio('mid'), near: ratio('near') },
  layerTransforms: dHeld.layers,
  angularVelocityWhileHeld: dHeld.state.angularVelocity,
  planetQuatDeltaFromRest: angleBetween(d0.state.quaternion, dHeld.state.quaternion),
  cloudLayers: dHeld.config.cloudsByLayer,
  surfaceCloudCount: dHeld.config.surfaceClouds,
};
results.drag.heldCloudTilt = await cdp.evaluate('window.__planetDebug.getCloudTilt()');
await cdp.send('Input.dispatchMouseEvent', { type:'mouseReleased', x:860, y:500, button:'left', buttons:0, clickCount:1 });
const returnSequence = [];
for (const waitMs of [120, 500, 900, 1200, 1600, 2200]) {
  await sleep(waitMs);
  const s = (await readState()).state;
  returnSequence.push({ waitMs, yaw:+s.view.yaw.toFixed(4), pitch:+s.view.pitch.toFixed(4), targetYaw:+s.view.targetYaw.toFixed(4), targetPitch:+s.view.targetPitch.toFixed(4) });
}
const dReturned = await readState();
await cdp.screenshot('qa/final-return.png');
results.returnSequence = returnSequence;
results.returned = { view:dReturned.state.view, angularVelocity:dReturned.state.angularVelocity };

// inertia: release immediately after the last move, then verify planet keeps rotating
await cdp.evaluate('window.__planetDebug.resetView()');
await sleep(140);
{
  const x0 = 720, y0 = 450, dx = 140, dy = 50;
  await cdp.send('Input.dispatchMouseEvent', { type:'mouseMoved', x:x0, y:y0, button:'none', buttons:0 });
  await cdp.send('Input.dispatchMouseEvent', { type:'mousePressed', x:x0, y:y0, button:'left', buttons:1, clickCount:1 });
  for (let i = 1; i <= 12; i++) {
    await cdp.send('Input.dispatchMouseEvent', { type:'mouseMoved', x:x0+dx*i/12, y:y0+dy*i/12, button:'left', buttons:1 });
    await sleep(18);
  }
  const beforeRelease = (await readState()).state;
  await cdp.send('Input.dispatchMouseEvent', { type:'mouseReleased', x:x0+dx, y:y0+dy, button:'left', buttons:0, clickCount:1 });
  await sleep(60); const i0 = (await readState()).state;
  await waitSimSeconds(0.9); const i1 = (await readState()).state;
  await sleep(3200); const i2 = (await readState()).state;
  results.inertia = {
    dragAngle: angleBetween(d0.state.quaternion, beforeRelease.quaternion),
    releaseVelocity: beforeRelease.angularVelocity,
    extraAfter60ms: angleBetween(beforeRelease.quaternion, i0.quaternion),
    extraAfter960ms: angleBetween(i0.quaternion, i1.quaternion),
    extraAfter4160ms: angleBetween(i1.quaternion, i2.quaternion),
    finalVelocity: i2.angularVelocity,
    finalViewYaw: i2.view.yaw,
  };
}
await cdp.evaluate('window.__planetDebug.resetView()');
await sleep(160);

// max angle clamp check (and reset)
await cdp.evaluate('window.__planetDebug.resetView()');
await sleep(140);
{
  const x0 = 420, y0 = 220, dx = 520, dy = 520;
  await cdp.send('Input.dispatchMouseEvent', { type:'mouseMoved', x:x0, y:y0, button:'none', buttons:0 });
  await cdp.send('Input.dispatchMouseEvent', { type:'mousePressed', x:x0, y:y0, button:'left', buttons:1, clickCount:1 });
  for (let i = 1; i <= 16; i++) {
    await cdp.send('Input.dispatchMouseEvent', { type:'mouseMoved', x:x0+dx*i/16, y:y0+dy*i/16, button:'left', buttons:1 });
    await sleep(22);
  }
  await sleep(200);
  const dClamp = (await readState()).state;
  results.clamp = {
    targetYaw: dClamp.view.targetYaw, targetPitch: dClamp.view.targetPitch,
    viewYaw: dClamp.view.yaw, viewPitch: dClamp.view.pitch,
  };
  await cdp.send('Input.dispatchMouseEvent', { type:'mouseReleased', x:x0+dx, y:y0+dy, button:'left', buttons:0, clickCount:1 });
  await sleep(140);
}
await cdp.evaluate('window.__planetDebug.resetView()');
await sleep(160);

// background clouds that remain inside the viewport at the extreme parallax angles
results.cloudVisibility = {};
for (const [name, yaw, pitch] of [
  ['rest', 0, 0],
  ['yawRight', 0.82, 0],
  ['yawLeft', -0.82, 0],
  ['pitchUp', 0, 0.48],
  ['pitchDown', 0, -0.48],
  ['corner1', 0.82, 0.48],
  ['corner2', -0.82, 0.48],
  ['corner3', 0.82, -0.48],
  ['corner4', -0.82, -0.48],
]) {
  results.cloudVisibility[name] = await cdp.evaluate(`(()=>{window.__planetDebug.setView(${yaw},${pitch}); return window.__planetDebug.getVisibleCloudCounts();})()`);
}
results.cloudTiltDown = await cdp.evaluate(`(()=>{window.__planetDebug.setView(0,0.3); return window.__planetDebug.getCloudTilt();})()`);
results.cloudTiltUp = await cdp.evaluate(`(()=>{window.__planetDebug.setView(0,-0.3); return window.__planetDebug.getCloudTilt();})()`);
await cdp.evaluate('window.__planetDebug.resetView()');
await sleep(160);

// no cloud may cut into the planet at any zoom / parallax angle
results.cloudClearance = { worstGap: Infinity, intersections: 0, cases: 0, worstCase: null };
for (const zoom of [0.55, 0.86, 1, 1.22]) {
  await cdp.evaluate(`window.__planetDebug.setZoom(${zoom})`);
  await sleep(100);
  for (const [name, yaw, pitch] of [
    ['rest', 0, 0],
    ['yawRight', 0.82, 0],
    ['yawLeft', -0.82, 0],
    ['pitchUp', 0, 0.48],
    ['pitchDown', 0, -0.48],
    ['corner1', 0.82, 0.48],
    ['corner2', -0.82, 0.48],
    ['corner3', 0.82, -0.48],
    ['corner4', -0.82, -0.48],
  ]) {
    await cdp.evaluate(`window.__planetDebug.setView(${yaw},${pitch})`);
    await sleep(70);
    const audit = await cdp.evaluate('window.__planetDebug.getCloudClearanceAudit()');
    results.cloudClearance.cases += 1;
    results.cloudClearance.intersections += audit.intersections;
    if (audit.minGap < results.cloudClearance.worstGap) {
      results.cloudClearance.worstGap = audit.minGap;
      results.cloudClearance.worstCase = { zoom, view: name, minGap: audit.minGap };
    }
  }
}
await cdp.evaluate('window.__planetDebug.setZoom(1); window.__planetDebug.resetView()');
await sleep(160);

// clouds & particles still drift at rest (world + surface)
const cA = await readState();
await waitSimSeconds(0.9);
const cB = await readState();
await waitSimSeconds(0.9);
const cC = await readState();
results.restDrift = {
  world: cB.clouds.slice(0, 4).map((c,i) => +(c.x - cA.clouds[i].x).toFixed(3)),
  surface: angleBetween(cA.surface[0].local, cB.surface[0].local),
};
{
  const snapshots = [cA, cB, cC];
  results.cloudWander = {};
  for (const layer of ['far', 'mid', 'near']) {
    const sequence = snapshots.map(s => s.clouds.filter(c => c.layer === layer));
    const n = sequence[0].length;
    const rangeX = [], rangeY = [];
    for (let i = 0; i < n; i++) {
      const xs = sequence.map(s => s[i].wanderX);
      const ys = sequence.map(s => s[i].wanderY);
      rangeX.push(Math.max(...xs) - Math.min(...xs));
      rangeY.push(Math.max(...ys) - Math.min(...ys));
    }
    const positive = sequence[2].filter((c, i) => c.wanderX - sequence[0][i].wanderX > 0.001).length;
    const negative = sequence[2].filter((c, i) => c.wanderX - sequence[0][i].wanderX < -0.001).length;
    results.cloudWander[layer] = {
      clouds: n,
      maxRangeX: +Math.max(...rangeX).toFixed(4),
      maxRangeY: +Math.max(...rangeY).toFixed(4),
      movedX: rangeX.filter(v => v > 0.004).length,
      movedY: rangeY.filter(v => v > 0.001).length,
      positive,
      negative,
    };
  }
}

/* ---------- B2. character navigation ---------- */
{
  const clickAt = async (x, y) => {
    await cdp.send('Input.dispatchMouseEvent', { type:'mouseMoved', x, y, button:'none', buttons:0 });
    await cdp.send('Input.dispatchMouseEvent', { type:'mousePressed', x, y, button:'left', buttons:1, clickCount:1 });
    await sleep(45);
    await cdp.send('Input.dispatchMouseEvent', { type:'mouseReleased', x, y, button:'left', buttons:0, clickCount:1 });
  };
  results.characterInitial = await cdp.evaluate('window.__planetDebug.getCharacterState()');
  await cdp.screenshot('qa/final-character-initial.png');

  await clickAt(720, 450);
  await sleep(120);
  results.characterClick = await cdp.evaluate('window.__planetDebug.getCharacterState()');
  results.characterMidWalk = await cdp.evaluate('window.__planetDebug.advanceCharacter(0.45)');
  await sleep(140);
  await cdp.screenshot('qa/final-character-walk.png');

  const ringSamples = [];
  for (const offset of [0, 0.35, 0.7, 1.05]) {
    const s = await cdp.evaluate(`window.__planetDebug.advanceCharacter(0.004, ${offset})`);
    ringSamples.push(s.ringOpacity);
  }
  results.characterRingPulse = {
    samples: ringSamples.map(v => +v.toFixed(3)),
    range: +(Math.max(...ringSamples) - Math.min(...ringSamples)).toFixed(3),
  };
  const trailLater = await cdp.evaluate('window.__planetDebug.advanceCharacter(0.15)');
  results.characterTrailFade = {
    before: results.characterMidWalk.footprintMinFade,
    after: trailLater.footprintMinFade,
    activeBefore: results.characterMidWalk.footprintsActive,
    activeAfter: trailLater.footprintsActive,
  };

  const beforeReplan = await cdp.evaluate('window.__planetDebug.getCharacterState()');
  await clickAt(680, 470);
  results.characterReplanImmediate = await cdp.evaluate('window.__planetDebug.getCharacterState()');
  await sleep(180);
  results.characterReplan = await cdp.evaluate('window.__planetDebug.getCharacterState()');
  results.characterReplanDelta = {
    startShift: directionAngle(beforeReplan.dir, results.characterReplan.routeStartDir),
    oldStartShift: directionAngle(beforeReplan.routeStartDir, results.characterReplan.routeStartDir),
    oldTargetShift: directionAngle(beforeReplan.targetDir, results.characterReplan.targetDir),
  };

  results.characterArrivalFeedback = await cdp.evaluate(`(()=>{
    const pick = (s) => ({
      mode: s.mode, arrived: s.arrived, hasTarget: s.targetDir !== null,
      arrivalActive: s.arrivalActive, arrivalProgress: s.arrivalProgress,
      arrivalDuration: s.arrivalDuration, angleToTarget: s.angleToTarget,
      stopAngle: s.stopAngle, dashCount: s.dashCount,
      dashVisibleCount: s.dashVisibleCount, footprintsActive: s.footprintsActive,
      hasRing: s.hasRing, flagVisible: s.flagVisible, ringScale: s.ringScale,
      ringOpacity: s.ringOpacity, flagScale: s.flagScale,
      routeVersion: s.routeVersion, targetDir: s.targetDir,
    });
    let s; let steps = 0;
    for (; steps < 1000; steps++) {
      s = window.__planetDebug.advanceCharacter(0.05);
      if (s.arrived) break;
    }
    const start = pick(s);
    const routeBefore = s.routeVersion;
    const accepted = window.__planetDebug.setCharacterDestination([-0.9, -0.06, 0.431]);
    const afterRejected = window.__planetDebug.getCharacterState();
    const mid = pick(window.__planetDebug.advanceCharacter(0.25));
    const end = pick(window.__planetDebug.advanceCharacter(0.4));
    return {
      steps, start, mid, end, accepted, routeBefore,
      routeAfterRejected: afterRejected.routeVersion,
      blockedStillArriving: afterRejected.arrivalActive,
    };
  })()`);
  await sleep(100);

  await clickAt(720, 450);
  await sleep(120);
  results.characterReenabled = await cdp.evaluate('window.__planetDebug.getCharacterState()');
  results.characterCleared = await cdp.evaluate(`(()=>{
    window.__planetDebug.clearCharacterDestination();
    return window.__planetDebug.getCharacterState();
  })()`);
  await sleep(100);
}
results.desktopErrors = errors();

/* ---------- C. mobile ---------- */
clearErrors();
await cdp.setViewport(390, 844, { mobile:true, dpr:2 });
await cdp.reload(); await waitCharacter(); await sleep(400);
const m0 = await readState();
await cdp.screenshot('qa/final-mobile.png');
results.mobile = {
  state: m0.state,
  config: {
    compact: m0.config.compact, cloudsByLayer: m0.config.cloudsByLayer,
    surfaceClouds: m0.config.surfaceClouds, starCount: m0.config.starCount,
    riverSplashes: m0.config.riverSplashes, trees: m0.config.trees,
  },
  overflow: await cdp.evaluate(`({iw:innerWidth,ih:innerHeight,sw:document.documentElement.scrollWidth,sh:document.documentElement.scrollHeight})`),
};
results.mobileLandmarks = await cdp.evaluate('window.__planetDebug.getLandmarksState()');
results.mobile.cloudVisibility = {};
for (const [name, yaw, pitch] of [
  ['rest', 0, 0],
  ['pitchUp', 0, 0.48],
  ['pitchDown', 0, -0.48],
  ['corner1', 0.82, 0.48],
  ['corner2', -0.82, -0.48],
]) {
  results.mobile.cloudVisibility[name] = await cdp.evaluate(`(()=>{window.__planetDebug.setView(${yaw},${pitch}); return window.__planetDebug.getVisibleCloudCounts();})()`);
}
await cdp.evaluate('window.__planetDebug.resetView()');
await sleep(120);
// touch view drag
await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:195,y:430,id:1,radiusX:4,radiusY:4,force:1}]});
for (let i = 1; i <= 8; i++) {
  await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:195+i*8,y:430+i*3,id:1,radiusX:4,radiusY:4,force:1}]});
  await sleep(28);
}
await sleep(180);
const mHeld = await readState();
await cdp.screenshot('qa/final-mobile-drag.png');
await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
await sleep(300);
results.mobile.touchDrag = {
  view:mHeld.state.view,
  layers:mHeld.layers,
  planetAngle: angleBetween(m0.state.quaternion, mHeld.state.quaternion),
};
// pinch zoom
await cdp.evaluate('window.__planetDebug.resetView()');
await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:130,y:430,id:1,radiusX:4,radiusY:4,force:1},{x:260,y:430,id:2,radiusX:4,radiusY:4,force:1}]});
for (let i = 1; i <= 5; i++) {
  await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:130-i*5,y:430,id:1,radiusX:4,radiusY:4,force:1},{x:260+i*5,y:430,id:2,radiusX:4,radiusY:4,force:1}]});
  await sleep(28);
}
await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
await sleep(250);
const mPinch = (await readState()).state;
results.mobile.pinch = { zoom:+mPinch.zoom.toFixed(3), targetZoom:+mPinch.targetZoom.toFixed(3) };
results.mobileErrors = errors();

/* ---------- D. extra viewports ---------- */
results.viewports = {};
for (const cfg of [
  {name:'fullhd', w:1920, h:1080, mobile:false, dpr:1, shot:true},
  {name:'retina', w:1440, h:900, mobile:false, dpr:2, shot:false},
  {name:'tablet', w:768, h:1024, mobile:true, dpr:2, shot:false},
  {name:'landscape', w:844, h:390, mobile:true, dpr:2, shot:false},
  {name:'small', w:360, h:640, mobile:true, dpr:2, shot:false},
]) {
  clearErrors();
  await cdp.setViewport(cfg.w, cfg.h, { mobile:cfg.mobile, dpr:cfg.dpr });
  await cdp.reload(); await waitCharacter(); await sleep(350);
  const s = await readState();
  const lm = await cdp.evaluate('window.__planetDebug.getLandmarksState()');
  if (cfg.shot) await cdp.screenshot('qa/final-desktop-1920.png');
  results.viewports[cfg.name] = {
    aspect:+s.state.aspect.toFixed(3), baseDistance:+s.state.baseDistance.toFixed(3), compact:s.config.compact,
    layers:s.config.cloudsByLayer, pixelRatio:s.state.render.pixelRatio,
    landmarkReady:lm.ready, landmarksLoaded:lm.loaded, landmarkTriangles:lm.totalTrianglesAfter,
    overflow:await cdp.evaluate(`({iw:innerWidth,ih:innerHeight,sw:document.documentElement.scrollWidth,sh:document.documentElement.scrollHeight})`),
    errors:errors(),
  };
}

/* ---------- E. reduced motion ---------- */
clearErrors();
await cdp.setViewport(1440, 900, { mobile:false, dpr:1 });
await cdp.send('Emulation.setEmulatedMedia', { features:[{ name:'prefers-reduced-motion', value:'reduce' }] });
await cdp.reload(); await waitCharacter(); await sleep(350);
const rA = await readState(); await sleep(900); const rB = await readState();
results.reducedMotion = {
  reduceMotion:rB.config.reduceMotion,
  restQuaternionDelta: angleBetween(rA.state.quaternion, rB.state.quaternion),
  restAngularVelocity: rB.state.angularVelocity,
  errors:errors(),
};
await cdp.send('Emulation.setEmulatedMedia', { features:[{ name:'prefers-reduced-motion', value:'no-preference' }] });
await cdp.setViewport(1440, 900, { mobile:false, dpr:1 });
await cdp.reload(); await waitCharacter(); await sleep(300);

/* ---------- summary ---------- */
const exp = results.renderInfo.config.params;
const v0 = results.vegetationInitial;
const v1 = results.vegetationWindLater;
const land = results.landmarks;
const landById = Object.fromEntries(land.entries.map((entry) => [entry.id, entry]));
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const annotatedA = [-0.31077, -0.68259, 0.66143];
const grasslandBelly = [0.44415, -0.85926, 0.25377];
const kongtongSite = [0.91789, -0.37487, -0.13018];
const qingyangSite = [0.07883, -0.84413, -0.53031];
const checks = {
  skySphereBackSide: results.renderInfo.config.skyDomeSide === 1,
  noFlatBackground: results.dom.skyDiv === false && results.dom.stageBackgroundImage === 'none' && results.dom.bodyBackgroundImage === 'none',
  starfieldPresent: results.renderInfo.config.starCount > 0,
  desertNear30: Math.abs(results.desert.coverage - 30) < 1.2,
  desertSingleRegion: results.desert.components === 1,
  cloudSizesUp10Percent: ['far','mid','near'].every(k => Math.abs(results.cloudAdjustments.sizeScales[k] - 1.1) < 1e-6),
  rearCloudParallaxDown15Percent:
    Math.abs(results.cloudAdjustments.followValues.far - 0.1275) < 1e-6 &&
    Math.abs(results.cloudAdjustments.followValues.mid - 0.2975) < 1e-6 &&
    Math.abs(results.cloudAdjustments.followValues.near - 0.6) < 1e-6,
  rearCloudDensityDown5Percent:
    Math.abs(results.cloudAdjustments.densityScales.far - 0.95) < 1e-6 &&
    Math.abs(results.cloudAdjustments.densityScales.mid - 0.95) < 1e-6 &&
    results.cloudAdjustments.densityScales.near === 1,
  backgroundCloudsIncreased:
    results.cloudCounts.total >= 37 && results.cloudCounts.puffs >= 343,
  cloudOffscreenBalance:
    ['far','mid','near'].every(k =>
      results.cloudCounts.inside[k] === [13,6,6][['far','mid','near'].indexOf(k)] &&
      results.cloudCounts.outside[k] === 4),
  cloudsRemainOnScreenAfterParallax:
    Object.values(results.cloudVisibility).every(v => v.total >= 16 && v.far >= 10 && v.mid >= 2 && v.near >= 2),
  outsideCloudsEnterOnPitch:
    results.cloudVisibility.rest.outsideTotal === 0 &&
    results.cloudVisibility.pitchUp.outsideTotal >= 5 &&
    results.cloudVisibility.pitchDown.outsideTotal >= 5 &&
    ['pitchUp','pitchDown'].every(k => results.cloudVisibility[k].outside.far >= 2 && results.cloudVisibility[k].outside.mid >= 1 && results.cloudVisibility[k].outside.near >= 1) &&
    ['corner1','corner2','corner3','corner4'].every(k => results.cloudVisibility[k].outsideTotal >= 3),
  verticalCloudDensityEven:
    Math.abs(results.cloudVisibility.pitchUp.total - results.cloudVisibility.pitchDown.total) <= 2 &&
    ['far','mid','near'].every(k => Math.abs(results.cloudVisibility.pitchUp[k] - results.cloudVisibility.pitchDown[k]) <= 1) &&
    Math.abs(results.cloudVisibility.pitchUp.outsideTotal - results.cloudVisibility.pitchDown.outsideTotal) <= 1,
  mobileCloudsRemainAfterParallax:
    Object.values(results.mobile.cloudVisibility).every(v => v.total >= 8 && v.far >= 5),
  cloudObservationTilt:
    ['far','mid','near'].every((k,i,a) =>
      results.cloudTiltDown.net[k] > 0 && results.cloudTiltUp.net[k] < 0 &&
      results.drag.heldCloudTilt.net[k] > 0 &&
      (i === 0 || results.cloudTiltDown.net[k] > results.cloudTiltDown.net[a[i-1]]) &&
      Math.abs(results.cloudTiltDown.net[k] - 0.3 * exp.cloudViewTilt[k]) < 1e-6 &&
      Math.abs(results.cloudTiltUp.net[k] + 0.3 * exp.cloudViewTilt[k]) < 1e-6),
  initialPlanetCompositionPreserved:
    Math.abs(exp.cameraDistanceScale - 2.2218) < 1e-6 &&
    Math.abs(exp.planetSizeScale / exp.cameraDistanceScale - 1.1 / 1.587) < 1e-6 &&
    Math.abs(results.renderInfo.baseDistance - (2 * 1.35 * exp.cameraDistanceScale / Math.tan(17.5 * Math.PI / 180))) < 0.01 &&
    Math.abs(results.planet.worldRadius / results.renderInfo.baseDistance - 0.18386212227310905) < 1e-5,
  planetSizeUp40Percent:
    Math.abs(exp.planetSizeScale - 1.54) < 1e-6 &&
    Math.abs(results.planet.scale - 1.54) < 1e-6 &&
    Math.abs(results.planet.worldRadius / results.planet.localRadius - 1.54) < 1e-6 &&
    Math.abs(results.planet.atmosphereScale - 1.54) < 1e-6,
  zoomCapacityIncreased:
    Math.abs(exp.minZoom - 0.55) < 1e-6 &&
    Math.abs(results.zoomCapacity.zoom - 0.55) < 1e-6,
  cloudClearanceAcrossZoomAndView:
    results.cloudClearance.cases === 36 &&
    results.cloudClearance.intersections === 0 &&
    results.cloudClearance.worstGap > 0.2,
  nearCloudSizesVaried:
    results.cloudSizeVariation.near.ratio >= 1.7 &&
    results.cloudSizeVariation.near.count >= 8 &&
    results.cloudSizeVariation.surface.ratio >= 1.35,
  cloudWanderAllLayers:
    ['far','mid','near'].every(k => {
      const w = results.cloudWander[k];
      return w.maxRangeX > 0.01 && w.maxRangeY > 0.004 &&
        w.movedX >= 3 && w.movedY >= 3 && w.positive > 0 && w.negative > 0;
    }),
  greenTerrainReliefStrengthened:
    results.terrain.greenStd >= 0.038 && results.terrain.greenReliefMax >= 0.1,
  desertDuneReliefStrengthened:
    results.terrain.desertStd >= 0.032 &&
    results.terrain.duneReliefRange >= 0.1 &&
    results.terrain.heightRange >= 0.22,
  desertMesaLandformsPresent: results.terrain.desertMesaShare >= 0.08,
  characterModelSizedAndGrounded:
    results.characterInitial.ready &&
    results.characterInitial.characterSource === 'glb' &&
    results.characterInitial.characterHeight >= 0.25 &&
    results.characterInitial.characterHeight <= 0.35 &&
    results.characterInitial.characterHeight < results.characterInitial.treeReference &&
    results.characterInitial.uprightDot > 0.999 &&
    results.characterInitial.footGap >= 0.005 &&
    results.characterInitial.footGap <= 0.02 &&
    results.characterInitial.mode === 'idle' &&
    results.characterInitial.targetDir === null,
  characterMeshOptimized:
    results.characterInitial.characterTrianglesBefore > 200000 &&
    results.characterInitial.characterTrianglesAfter >= 5000 &&
    results.characterInitial.characterTrianglesAfter <= 60000 &&
    results.characterInitial.characterTrianglesAfter <
      results.characterInitial.characterTrianglesBefore * 0.25,
  characterLegAndArmGaitWeights:
    results.characterInitial.gaitShaderActive === true &&
    results.characterInitial.armWeightedVertices > 500 &&
    results.characterInitial.legWeightedVertices > 500,
  surfaceClickStartsNavigation:
    results.characterClick.walking === true &&
    results.characterClick.routeVersion === 1 &&
    results.characterClick.dashCount >= 4 &&
    results.characterClick.hasRing === true &&
    results.characterClick.flagVisible === true &&
    results.characterClick.flagChildCount === 1,
  characterFollowsSphereArc:
    results.characterMidWalk.mode === 'walking' &&
    results.characterMidWalk.walkedAngle > 0.02 &&
    results.characterMidWalk.angleToTarget > 0.2 &&
    results.characterMidWalk.dashVisibleCount < results.characterMidWalk.dashCount &&
    results.characterMidWalk.dashVisibleCount >= 2 &&
    results.characterMidWalk.footprintsActive > 0 &&
    Math.abs(
      results.characterMidWalk.totalAngle -
        directionAngle(results.characterMidWalk.routeStartDir, results.characterMidWalk.targetDir),
    ) < 1e-4 &&
    results.characterMidWalk.uprightDot > 0.99 &&
    results.characterMidWalk.modelForwardDot > 0.99,
  characterFootprintsFade:
    results.characterTrailFade.activeBefore > 0 &&
    results.characterTrailFade.activeAfter > 0 &&
    results.characterTrailFade.after < results.characterTrailFade.before,
  surfaceClickReplansFromCurrentPoint:
    results.characterReplan.walking === true &&
    results.characterReplan.routeVersion === 2 &&
    results.characterReplan.dashCount >= 3 &&
    results.characterReplan.dashMeshCount === 1 &&
    results.characterReplan.flagChildCount === 1 &&
    results.characterReplanImmediate.footprintsActive === 0 &&
    results.characterReplanDelta.startShift < 0.08 &&
    results.characterReplanDelta.oldStartShift > 0.03 &&
    results.characterReplanDelta.oldTargetShift > 0.001,
  characterArrivalFeedback:
    Math.abs(results.characterArrivalFeedback.start.arrivalDuration - 0.5) < 1e-6 &&
    results.characterArrivalFeedback.start.mode === 'idle' &&
    results.characterArrivalFeedback.start.arrived === true &&
    results.characterArrivalFeedback.start.arrivalActive === true &&
    results.characterArrivalFeedback.start.arrivalProgress < 0.5 &&
    Math.abs(
      results.characterArrivalFeedback.start.angleToTarget -
        results.characterArrivalFeedback.start.stopAngle,
    ) < 0.002 &&
    results.characterArrivalFeedback.start.dashCount === 0 &&
    results.characterArrivalFeedback.start.footprintsActive === 0 &&
    results.characterArrivalFeedback.start.hasRing === true &&
    results.characterArrivalFeedback.start.flagVisible === true &&
    results.characterArrivalFeedback.mid.arrivalActive === true &&
    results.characterArrivalFeedback.mid.arrivalProgress >
      results.characterArrivalFeedback.start.arrivalProgress &&
    results.characterArrivalFeedback.mid.ringScale >
      results.characterArrivalFeedback.start.ringScale &&
    results.characterArrivalFeedback.mid.flagScale >
      results.characterArrivalFeedback.start.flagScale &&
    results.characterArrivalFeedback.mid.ringOpacity <
      results.characterArrivalFeedback.start.ringOpacity &&
    results.characterArrivalFeedback.accepted === false &&
    results.characterArrivalFeedback.routeAfterRejected ===
      results.characterArrivalFeedback.routeBefore &&
    results.characterArrivalFeedback.blockedStillArriving === true &&
    results.characterArrivalFeedback.end.arrivalActive === false &&
    results.characterArrivalFeedback.end.hasTarget === false &&
    results.characterArrivalFeedback.end.arrived === true &&
    results.characterArrivalFeedback.end.dashCount === 0 &&
    results.characterArrivalFeedback.end.footprintsActive === 0 &&
    results.characterArrivalFeedback.end.hasRing === false &&
    results.characterArrivalFeedback.end.flagVisible === false,
  characterReenabledAfterFeedback:
    results.characterReenabled.walking === true &&
    results.characterReenabled.routeVersion >
      results.characterArrivalFeedback.end.routeVersion,
  targetRingPulses: results.characterRingPulse.range > 0.1,
  characterRouteClearsCleanly:
    results.characterCleared.targetDir === null &&
    results.characterCleared.dashCount === 0 &&
    results.characterCleared.dashMeshCount === 0 &&
    results.characterCleared.footprintsActive === 0 &&
    results.characterCleared.routeStartDir === null &&
    results.characterCleared.hasRing === false &&
    results.characterCleared.flagVisible === false,
  grassInstancedClustered:
    v0.grass.instanced === true &&
    v0.grass.meshCount === 1 &&
    v0.grass.bladeCount >= v0.grass.bladeTarget - 2 &&
    v0.grass.bladeCount <= v0.grass.bladeTarget &&
    v0.grass.clusterSizeMin >= v0.grass.configuredClusterSize.min &&
    v0.grass.clusterSizeMax <= v0.grass.configuredClusterSize.max &&
    v0.grass.clusterSizeMin === 3 &&
    v0.grass.clusterSizeMax === 6 &&
    v0.grass.bladeTriangles === 3 &&
    v0.grass.bladeVertices === 5 &&
    v0.grass.clusterCount > 500,
  grassBladeShapeGroundedAligned:
    v0.grass.heightRange[1] / v0.grass.heightRange[0] > 1.8 &&
    v0.grass.widthRange[1] / v0.grass.widthRange[0] > 1.3 &&
    Math.abs(v0.grass.baseGapRange[0]) < 0.002 &&
    Math.abs(v0.grass.baseGapRange[1]) < 0.002 &&
    v0.grass.minNormalAlignment > 0.98 &&
    v0.grass.hasWindPhase === true &&
    v0.grass.hasLodRank === true &&
    v0.grass.hasCustomDepth === true,
  grassDistanceLod:
    results.vegetationLod.near > results.vegetationLod.middle &&
    results.vegetationLod.middle > results.vegetationLod.far &&
    results.vegetationLod.near > v0.grass.bladeCount * 0.85 &&
    results.vegetationLod.far < v0.grass.bladeCount * 0.2,
  treeCrownsClusteredAndLeafy:
    v0.trees.instances === 140 &&
    v0.trees.trunks === 140 &&
    v0.trees.crownClusters === v0.trees.expectedClusters &&
    v0.trees.leafCards === v0.trees.expectedLeafCards &&
    v0.trees.leafCardsPerCluster === 4 &&
    Object.values(v0.trees.clusterCounts).every((n) => n >= 6 && n <= 12) &&
    v0.trees.hasTreeWindAttributes === true &&
    v0.trees.hasCustomDepth === true,
  windParametersAndDriver:
    v0.wind.strength > 0 &&
    v0.wind.gustPeriod >= 3 && v0.wind.gustPeriod <= 5 &&
    v0.wind.treeGustPeriod >= 4 && v0.wind.treeGustPeriod <= 8 &&
    v0.wind.treeGustPeriod > v0.wind.gustPeriod &&
    v0.wind.flutterPeriod >= 0.3 && v0.wind.flutterPeriod <= 0.8 &&
    v0.wind.directionSpeed > 0 &&
    v1.wind.time > v0.wind.time &&
    v1.wind.directionAngle !== v0.wind.directionAngle &&
    v1.wind.shadowRefreshCount > v0.wind.shadowRefreshCount &&
    v0.wind.shadowMapSize === 2048 &&
    v0.wind.shadowMapAutoUpdate === false,
  warmDuskLighting:
    results.lighting.sun.elevationDeg < 45 &&
    results.lighting.sun.intensity > 2 &&
    results.lighting.hemisphere.intensity > 1 &&
    results.lighting.hemisphere.groundColor === '#ffe2b5' &&
    results.lighting.shadow.mapSize === 2048 &&
    results.lighting.shadow.intensity === 0.7,
  landmarksAllLoadedFromGLB:
    land.ready === true &&
    land.loading === false &&
    land.loaded === 14 &&
    land.total === 14 &&
    land.glbCount === 14 &&
    land.uniqueModelCount === 12 &&
    land.placeholderCount === 0 &&
    land.fallbackCount === 0 &&
    land.errors.length === 0 &&
    landById['white-pagoda-hill'].source === 'glb' &&
    landById['white-pagoda-hill'].model === '模型/白塔山.glb',
  landmarkZonesMatchEcology:
    ['crescent-spring', 'mogao-caves', 'jiayuguan-pass'].every(
      (id) => landById[id].zone === 'desert' && landById[id].desertMask >= 0.95,
    ) &&
    landById['zhangye-danxia'].zone === 'desert' &&
    landById['zhangye-danxia'].desertMask >= 0.75 &&
    landById['zhangye-danxia'].desertMask < 0.95 &&
    land.entries.filter((entry) => entry.zone === 'desert-edge').length === 3 &&
    land.entries
      .filter((entry) => entry.zone === 'desert-edge')
      .every((entry) => entry.desertMask >= 0.5 && entry.desertMask <= 0.82) &&
    ['gansu-museum', 'zhagana', 'kongtong-temple', 'qingyang-old-city'].every(
      (id) => landById[id].zone === 'grass' && landById[id].desertMask < 0.05,
    ),
  bridgeCrossesPerpendicularToRiver: (() => {
    const b = landById['zhongshan-bridge'];
    return (
      b.bridge &&
      b.bridge.perpendicularity < 0.0001 &&
      b.bridge.spansRiver === true &&
      b.bridge.halfSpanAngle > b.bridge.riverHalfWidth + 0.05 &&
      Math.abs(dot3(b.bridge.axis, b.direction)) < 0.001 &&
      Math.min(...b.bridge.bankHeights) + 0.001 >=
        b.groundHeight + b.groundOffset
    );
  })(),
  motherMovedToAnnotatedA: (() => {
    const m = landById['yellow-river-mother'];
    const angleToA = Math.acos(
      Math.min(1, Math.max(-1, dot3(m.direction, annotatedA))),
    );
    return (
      angleToA < 0.03 &&
      m.faceAwayFromRiverDot > 0.999 &&
      m.desertMask < 0.05 &&
      m.riverEdgeGap > 0.1 &&
      m.nearestTreeAngle > m.footprintAngle + 0.04
    );
  })(),
  zhaganaMovedToGrasslandBelly: (() => {
    const z = landById['zhagana'];
    const angleToBelly = Math.acos(
      Math.min(1, Math.max(-1, dot3(z.direction, grasslandBelly))),
    );
    return (
      angleToBelly < 0.02 &&
      z.zone === 'grass' &&
      z.desertMask < 0.05 &&
      z.riverEdgeGap > 1 &&
      z.treeClearance > 0.03
    );
  })(),
  newBuildingsInsideTwoCircledGrassSites: (() => {
    const k = landById['kongtong-temple'];
    const q = landById['qingyang-old-city'];
    return (
      k.model === '模型/崆峒山道观.glb' &&
      q.model === '模型/庆阳环州故城.glb' &&
      Math.acos(Math.min(1, Math.max(-1, dot3(k.direction, kongtongSite)))) < 0.02 &&
      Math.acos(Math.min(1, Math.max(-1, dot3(q.direction, qingyangSite)))) < 0.02 &&
      k.zone === 'grass' &&
      q.zone === 'grass' &&
      k.desertMask < 0.05 &&
      q.desertMask < 0.05 &&
      k.treeClearance > 0.01 &&
      q.treeClearance > 0.01 &&
      k.scale === 0.552 &&
      q.scale === 0.48
    );
  })(),
  whitePagodaHighlandAcrossRiver: (() => {
    const b = landById['zhongshan-bridge'];
    const m = landById['yellow-river-mother'];
    const w = landById['white-pagoda-hill'];
    return (
      w.desertMask < 0.05 &&
      w.groundHeight > b.groundHeight + 0.02 &&
      dot3(m.direction, b.bridge.axis) > 0.05 &&
      dot3(w.direction, b.bridge.axis) < -0.05 &&
      w.nearestTreeAngle > w.footprintAngle + 0.04
    );
  })(),
  landmarksGroundedAndUpright:
    land.entries.every(
      (entry) =>
        entry.baseGap <= 0 &&
        entry.baseGap >= -0.015 &&
        Math.abs(entry.uprightDot - 1) < 0.0001,
    ),
  landmarksSizedBetweenTreesAndHills:
    land.entries.every((entry) => {
      const maxSize = Math.max(...entry.size);
      return maxSize >= 0.4 && maxSize <= 0.65;
    }),
  landmarkSpacingAndTreeClearance:
    land.minimumPairClearance > 0.01 &&
    land.minTreeClearance > 0.01 &&
    land.separations.every((pair) => pair.clearance > 0) &&
    land.entries.every((entry) => entry.treeClearance === null || entry.treeClearance > 0),
  landmarkSandGridsEvenlyAlongEdge: (() => {
    const grids = land.entries.filter((entry) => entry.zone === 'desert-edge');
    if (grids.length !== 3) return false;
    const nearest = grids.map((entry, i) =>
      Math.min(
        ...grids
          .filter((_, j) => j !== i)
          .map((other) =>
            Math.acos(
              Math.min(1, Math.max(-1, dot3(entry.direction, other.direction))),
            ),
          ),
      ),
    );
    return (
      grids.filter((entry) => entry.cloneOf === 'sand-grid').length === 2 &&
      grids.every((entry) => entry.scale === 0.504) &&
      Math.min(...nearest) > 1.15
    );
  })(),
  landmarkGeometryOptimized:
    land.totalTrianglesBefore > 500000 &&
    land.totalTrianglesAfter < land.totalTrianglesBefore * 0.25 &&
    land.entries.every((entry) => entry.trianglesAfter <= 17000) &&
    ['mogao-caves', 'jiayuguan-pass', 'gansu-museum'].every(
      (id) => landById[id].mergeMode === 'merged',
    ) &&
    results.renderInfo.render.calls <= 36,
  landmarkMobileBudget:
    results.mobileLandmarks.ready === true &&
    results.mobileLandmarks.loaded === 14 &&
    results.mobileLandmarks.glbCount === 14 &&
    results.mobileLandmarks.errors.length === 0 &&
    results.mobileLandmarks.totalTrianglesAfter < land.totalTrianglesAfter * 0.8 &&
    results.mobileLandmarks.totalTrianglesAfter > land.totalTrianglesAfter * 0.5,
  landmarkAllViewportsReady:
    Object.values(results.viewports).every(
      (viewport) => viewport.landmarkReady === true && viewport.landmarksLoaded === 14,
    ),
  followsOrdered: ['sky','far','mid','near'].every((k,i,arr) => i===0 || results.drag.layerRatios[k].yaw > results.drag.layerRatios[arr[i-1]].yaw),
  followsMatchParams: ['sky','far','mid','near'].every(k => Math.abs(results.drag.layerRatios[k].yaw - exp.follow[({sky:'sky',far:'farCloud',mid:'midCloud',near:'nearCloud'})[k]]) < 0.002),
  dragReturns: results.returnSequence.every((s,i,a) => i===0 || Math.abs(s.yaw) <= Math.abs(a[i-1].yaw) + 0.002),
  dragClamped: Math.abs(Math.abs(results.clamp.targetYaw) - exp.maxYawRad) < 0.001 && Math.abs(results.clamp.targetPitch - exp.maxPitchRad) < 0.001,
  stationaryPlanetAtRest: results.restStability.quaternionDelta < 0.0001,
  directPlanetDrag: results.drag.planetQuatDeltaFromRest > 0.3,
  inertiaAfterRelease: results.inertia.extraAfter960ms > 0.01,
  reducedMotionSafe: results.reducedMotion.reduceMotion === true && results.reducedMotion.restQuaternionDelta < 0.0001 && results.reducedMotion.errors.length === 0,
  noConsoleErrors: [results.desktopErrors,results.mobileErrors,results.reducedMotion.errors].every(a=>a.length===0) && Object.values(results.viewports).every(v=>v.errors.length===0),
  noVisibleText: results.dom.bodyText === '' && results.dom.visibleTextNodes === 0,
  localResourcesOnly: results.resourceOrigins.length === 1 && results.resourceOrigins[0] === 'http://127.0.0.1:4173',
  noViewportOverflow: results.mobile.overflow.sw === 390 && results.mobile.overflow.sh === 844 && Object.values(results.viewports).every(v=>v.overflow.sw===v.overflow.iw && v.overflow.sh===v.overflow.ih),
  pixelRatioCappedAt15:
    Object.values(results.viewports).every((v) => v.pixelRatio <= 1.5) &&
    results.viewports.retina.pixelRatio > 1.4,
};
results.checks = checks;
await writeFile('qa/verification-results.json', JSON.stringify(results,null,2));
console.log(JSON.stringify({ checks, desert:results.desert, render:results.renderInfo.render, cloudCounts:results.cloudCounts, cloudVisibility:results.cloudVisibility, cloudTiltDown:results.cloudTiltDown, cloudTiltUp:results.cloudTiltUp, restStability:results.restStability, dragView:results.drag.view, planetDragAngle:results.drag.planetQuatDeltaFromRest, ratios:results.drag.layerRatios, inertia:results.inertia, returnSeq:results.returnSequence, mobile:{touchView:results.mobile.touchDrag.view, touchPlanetAngle:results.mobile.touchDrag.planetAngle, pinch:results.mobile.pinch, compact:results.mobile.config.compact}, reduced:results.reducedMotion }, null, 2));
cdp.close();
