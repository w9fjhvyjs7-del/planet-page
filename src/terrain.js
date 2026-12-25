/**
 * 微光星球 · 地形与黄河的纯数学层
 * 不依赖 DOM / Three.js，可独立测试，也保证每次加载的地貌与树木位置完全一致。
 */

export const TAU = Math.PI * 2;

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function smoothstep(edge0, edge1, value) {
  const t = clamp((value - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function createRng(seed = 0x51a7e) {
  let state = seed >>> 0;
  return function random() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ------------------------------------------------------------------ */
/* 三维值噪声：低频、无周期重复，只产生大块平缓起伏                       */
/* ------------------------------------------------------------------ */

function hash3(ix, iy, iz, seed) {
  let h =
    Math.imul(ix | 0, 0x27d4eb2d) ^
    Math.imul(iy | 0, 0x165667b1) ^
    Math.imul(iz | 0, 0x9e3779b1) ^
    Math.imul(seed | 0, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967295;
}

export function valueNoise3(x, y, z, seed = 1) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fy = y - iy;
  const fz = z - iz;
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const uy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const uz = fz * fz * fz * (fz * (fz * 6 - 15) + 10);

  const a = hash3(ix, iy, iz, seed);
  const b = hash3(ix + 1, iy, iz, seed);
  const c = hash3(ix, iy + 1, iz, seed);
  const d = hash3(ix + 1, iy + 1, iz, seed);
  const e = hash3(ix, iy, iz + 1, seed);
  const f = hash3(ix + 1, iy, iz + 1, seed);
  const g = hash3(ix, iy + 1, iz + 1, seed);
  const h = hash3(ix + 1, iy + 1, iz + 1, seed);

  const x00 = a + (b - a) * ux;
  const x10 = c + (d - c) * ux;
  const x01 = e + (f - e) * ux;
  const x11 = g + (h - g) * ux;
  const y0 = x00 + (x10 - x00) * uy;
  const y1 = x01 + (x11 - x01) * uy;
  return (y0 + (y1 - y0) * uz) * 2 - 1;
}

export function fbm3(x, y, z, octaves = 3, seed = 1) {
  let total = 0;
  let norm = 0;
  let amplitude = 0.56;
  let frequency = 1;
  for (let i = 0; i < octaves; i++) {
    total +=
      amplitude *
      valueNoise3(
        x * frequency + 13.7 * i,
        y * frequency - 8.1 * i,
        z * frequency + 4.9 * i,
        seed + i * 131,
      );
    norm += amplitude;
    amplitude *= 0.5;
    frequency *= 2.03;
  }
  return total / norm;
}

/* ------------------------------------------------------------------ */
/* 黄河：一条环绕整颗星球、首尾严格相接的蜿蜒闭合曲线                     */
/* 球面参数化 p(t) = U·cos(t) + V·sin(t) + N·q(t)，t ∈ [0, 2π)            */
/* ------------------------------------------------------------------ */

const U_LEN = Math.hypot(1, 0.62);
const Ux = 1 / U_LEN;
const Uy = 0.62 / U_LEN;
const Vz = 1;
const Nx = -Uy;
const Ny = Ux;

export function riverDirection(t, out = { x: 0, y: 0, z: 0 }) {
  const c = Math.cos(t);
  const s = Math.sin(t);
  const meander =
    0.232 * Math.sin(3.3 * c + 0.55) +
    0.065 * Math.sin(6.2 * s + 0.8) +
    0.022 * Math.sin(3 * t + 0.3);
  let x = Ux * c + Nx * meander;
  let y = Uy * c + Ny * meander;
  let z = Vz * s;
  const inv = 1 / Math.hypot(x, y, z);
  out.x = x * inv;
  out.y = y * inv;
  out.z = z * inv;
  return out;
}

export function riverHalfWidth(t) {
  return 0.038 + 0.006 * Math.sin(2 * t - 1.15) + 0.0025 * Math.sin(5 * t + 0.2);
}

export function createRiverField(count = 420) {
  const dirs = new Float32Array(count * 3);
  const halves = new Float32Array(count);
  const p = { x: 0, y: 0, z: 0 };
  for (let i = 0; i < count; i++) {
    const t = (i / count) * TAU;
    riverDirection(t, p);
    dirs[i * 3] = p.x;
    dirs[i * 3 + 1] = p.y;
    dirs[i * 3 + 2] = p.z;
    halves[i] = riverHalfWidth(t);
  }
  return { count, dirs, halves };
}

/** 返回球面上一点到河流中心线的球心夹角（弧度）与当地河宽。 */
export function nearestRiver(field, x, y, z) {
  const count = field.count;
  const dirs = field.dirs;
  let best = -2;
  let bestIndex = 0;
  for (let i = 0; i < count; i++) {
    const k = i * 3;
    const dot = x * dirs[k] + y * dirs[k + 1] + z * dirs[k + 2];
    if (dot > best) {
      best = dot;
      bestIndex = i;
    }
  }
  return {
    angle: Math.acos(clamp(best, -1, 1)),
    halfWidth: field.halves[bestIndex],
    index: bestIndex,
  };
}

/* ------------------------------------------------------------------ */
/* 地表高度：低噪基底 + 圆润山丘 + 绿地山脊 / 草甸丘 + 荒漠沙丘 / 沙海起伏 */
/* 返回单位球半径方向上的高度偏移，实际半径 = R + height                   */
/* desert 为该点的荒漠权重（0 = 绿地，1 = 荒漠），与地形着色共用同一掩膜     */
/* ------------------------------------------------------------------ */

export function terrainSample(x, y, z, river = null, desert = 0) {
  const low = fbm3(x * 1.18 + 3.21, y * 1.18 - 1.83, z * 1.18 + 7.37, 3, 41);
  const zone = fbm3(x * 0.86 - 6.2, y * 0.86 + 2.4, z * 0.86 + 4.1, 2, 97);
  const peakRaw = fbm3(x * 1.72 + 1.3, y * 1.72 + 5.7, z * 1.72 - 2.2, 2, 173);
  const zoneK = smoothstep(0.035, 0.4, zone);
  const peakK = smoothstep(-0.03, 0.48, peakRaw);
  const hill = zoneK * peakK;
  const detail = fbm3(x * 2.85 + 8.1, y * 2.85 - 3.4, z * 2.85 + 1.6, 2, 229);

  const dryness = clamp(desert, 0, 1);
  const green = 1 - dryness;

  // 绿地：两道分叉的山脊加上起伏的草甸丘，让坡面不再是平缓圆包。
  const ridgeRaw = fbm3(x * 2.25 + 5.6, y * 2.25 - 7.1, z * 2.25 + 2.8, 3, 307);
  const ridge = Math.pow(clamp(1 - Math.abs(ridgeRaw) * 2.05, 0, 1), 1.35);
  const greenRoll = smoothstep(
    -0.22,
    0.48,
    fbm3(x * 3.15 - 4.3, y * 3.15 + 6.1, z * 3.15 - 1.8, 2, 331),
  );
  const greenRelief = green * (0.082 * ridge + 0.06 * greenRoll) * (0.55 + 0.45 * zoneK);

  // 荒漠：沿主风向铺开的不对称沙丘脊、次级沙纹与缓慢起伏的沙海。
  const duneWarp = fbm3(x * 1.55 - 3.9, y * 1.55 + 7.2, z * 1.55 - 2.5, 2, 383);
  const dunePhase =
    (x * 0.742 + y * 0.357 + z * 0.569) * 23 + duneWarp * 2.7;
  const duneFraction = dunePhase / TAU - Math.floor(dunePhase / TAU);
  const windward = clamp(duneFraction / 0.72, 0, 1);
  const leeward = clamp((1 - duneFraction) / 0.28, 0, 1);
  const duneShape = (Math.min(windward, leeward) - 0.4) * 1.45;
  const duneStrength =
    0.42 +
    0.58 *
      smoothstep(
        -0.32,
        0.34,
        fbm3(x * 1.65 + 8.3, y * 1.65 - 5.4, z * 1.65 + 2.1, 2, 401),
      );
  const duneRipple = Math.sin(dunePhase * 1.82 + 1.35 + duneWarp * 1.4);
  const dune = clamp(duneShape * duneStrength + duneRipple * 0.11 * duneStrength, -1, 1);
  const duneSea = fbm3(x * 1.42 + 2.4, y * 1.42 - 7.9, z * 1.42 + 4.5, 2, 419);
  const mesaField = fbm3(x * 2.7 - 9.1, y * 2.7 + 3.4, z * 2.7 + 6.8, 3, 431);
  const mesa = smoothstep(0.16, 0.3, mesaField);
  const mesaRelief = dryness * mesa * (0.03 + 0.01 * low);
  const duneRelief =
    dryness * (1 - 0.78 * mesa) * (0.026 + 0.088 * dune + 0.028 * duneSea);

  const baseHeight =
    0.052 +
    0.043 * low +
    0.116 * hill +
    0.012 * detail +
    greenRelief +
    duneRelief +
    mesaRelief;

  let height = baseHeight;
  let carve = 0;
  if (river) {
    const w = river.halfWidth;
    const d = river.angle;
    const edge = w + 0.082;
    if (d < edge) {
      const k = 1 - smoothstep(w * 0.84, edge, d);
      carve = 0.046 * k * k * (3 - 2 * k);
      height -= carve;
    }
  }

  return {
    height,
    baseHeight,
    hill,
    low,
    carve,
    greenRelief,
    duneRelief,
    dune,
    mesa,
    duneRipple,
  };
}

/* ------------------------------------------------------------------ */
/* 荒漠气候：一整片连续的干旱大陆，约占球面 30%，其余 70% 为绿地              */
/* 球冠只提供一个平滑基底，三组低频噪声把边界揉成自然、不规则的单块大陆          */
/* 高分位阈值再次锁定 30% 面积占比                                            */
/* ------------------------------------------------------------------ */

const DESERT_ZONE = {
  x: -0.4817,
  y: 0.5226,
  z: -0.7035,
  radius: 1.1592794807, // 球冠面积占比 30% 对应的角半径
};

export function desertValue(x, y, z) {
  const dot = clamp(
    x * DESERT_ZONE.x + y * DESERT_ZONE.y + z * DESERT_ZONE.z,
    -1,
    1,
  );
  const broad = fbm3(x * 2.0 + 4.3, y * 2.0 - 2.7, z * 2.0 + 6.1, 3, 911);
  const fine = fbm3(x * 4.7 - 1.3, y * 4.7 + 4.1, z * 4.7 - 6.2, 2, 947);
  const warp = fbm3(x * 1.05 - 7.2, y * 1.05 + 3.3, z * 1.05 - 2.4, 2, 929);
  return 1 - Math.acos(dot) / DESERT_ZONE.radius + broad * 0.16 + fine * 0.045 + warp * 0.05;
}

export function createDesertField(coverage = 0.3, sampleCount = 4096) {
  const values = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    const y = 1 - (2 * (i + 0.5)) / sampleCount;
    const ring = Math.sqrt(Math.max(0, 1 - y * y));
    const angle = i * 2.399963229728653;
    values[i] = desertValue(Math.cos(angle) * ring, y, Math.sin(angle) * ring);
  }
  values.sort();
  const pivot = Math.min(
    sampleCount - 1,
    Math.max(0, Math.floor(sampleCount * (1 - coverage))),
  );
  return {
    threshold: values[pivot],
    coverage,
    sampleCount,
  };
}

export function desertMask(field, x, y, z, softness = 0.03) {
  return smoothstep(
    field.threshold - softness,
    field.threshold + softness,
    desertValue(x, y, z),
  );
}
