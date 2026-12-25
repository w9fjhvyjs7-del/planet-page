import * as THREE from '../vendor/three.module.min.js';
import {
  TAU,
  clamp,
  smoothstep,
  createRng,
  fbm3,
  createRiverField,
  nearestRiver,
  riverDirection,
  riverHalfWidth,
  terrainSample,
  createDesertField,
  desertMask,
} from './terrain.js';
import { createCharacterNavigation } from './character.js';
import { createLandmarks, getLandmarkClearZones } from './landmarks.js';
import { createLandmarkDetail } from './landmark-detail.js';
import { createBgm } from './bgm.js';

/* ================================================================== */
/* 基础设置                                                             */
/* ================================================================== */

const canvas = document.getElementById('scene');
const bootScreen = document.getElementById('boot-screen');
const loadProgress = document.getElementById('load-progress');
const loadProgressLabel = document.getElementById('load-progress-label');
const loadProgressFill = document.getElementById('load-progress-fill');
const loadProgressCount = document.getElementById('load-progress-count');
const initialWidth = Math.max(1, window.innerWidth);
const initialHeight = Math.max(1, window.innerHeight);
const compact =
  window.matchMedia('(pointer: coarse)').matches || Math.min(initialWidth, initialHeight) < 640;
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// 背景音乐：默认尝试播放，被浏览器自动播放策略拦截时，首次操作页面会自动开始。
const bgm = createBgm({
  audioEl: document.getElementById('bgm-audio'),
  buttonEl: document.getElementById('bgm-toggle'),
  volume: 0.5,
});

/**
 * 可直接调整的交互与氛围参数。
 * 跟随系数决定拖动时各层相对视角的偏移量（远慢近快）；云朵数量在刷新后生效。
 */
const TUNING = {
  follow: {
    sky: 0.05,
    farCloud: 0.1275, // 0.15 × 0.85，后方云视差减弱 15%
    midCloud: 0.2975, // 0.35 × 0.85
    nearCloud: 0.6,
  },
  cloudSizeScale: { far: 1.1, mid: 1.1, near: 1.1 }, // 后 / 前方云朵整体放大 10%
  cloudDensityScale: { far: 0.95, mid: 0.95, near: 1 }, // 后方云团覆盖面积减少 5%
  cloudCounts: { far: 13, mid: 6, near: 6 }, // 初始视口内的三层背景云
  cloudOutsideCounts: { far: 2, mid: 2, near: 2 }, // 镜头外上方、下方各增加的云数
  cloudSpread: { far: 1.16, mid: 1.0 }, // 云层横向分布范围倍率
  cloudViewTilt: { far: 0.462, mid: 0.748, near: 1.045 }, // 上下观察云朵的俯仰角倍率（上一版 +10%）
  cameraDistanceScale: 1.68, // 首屏星球放大到约 68% 屏高（竖屏再近一点，约占 72% 屏宽），更有主体感
  planetSizeScale: 1.54, // 在上一版 1.1 基础上再放大 40%
  cloudDepthScale: 1.68, // 1.4 × 1.2：同步放大间距，再额外留出防穿模的余量
  nearCloudForward: 0.8, // 近景云再向观察者方向挪远，给放大后的星球留出间隙
  surfaceCloudLift: 0.14, // 贴地云再抬高一些，避免放大后与沙丘 / 山脊穿模
  dragSensitivity: 6.2, // 整条视口长边约对应 6.2 rad，与上一版自由旋转手感一致
  inertiaDecay: 2.6, // 松手后自由旋转的惯性衰减速度
  damping: 11, // 视角 lerp 阻尼（越大越快）
  returnSpeed: 1.4, // 松手后的回弹速度
  maxYawRad: 0.82,
  maxPitchRad: 0.48,
  compactCloudFactor: 0.8,
  surfaceCloudCount: 7,
  cloudDriftScale: 0.35, // 背景云朵横向漂移整体倍率（调低后云朵更安静）
  fogDensity: 0.024,
  fogColor: '#d7ecfa',
  minZoom: 0.55,
  maxZoom: 1.22,
  // 草地：桌面基准实例数在手机端乘 compactGrassFactor；卡顿优先降低 grassBladeCount。
  grassBladeCount: 12800,
  compactGrassFactor: 0.48,
  grassClusterSize: { min: 3, max: 6 },
  grassBaseHeight: 0.105,
  grassBladeWidth: 0.026,
  grassLodNear: 17.0, // 相机距离小于此值时草叶 100% 显示
  grassLodFar: 22.0, // 相机距离大于此值时草叶完全淡出
  // 树木：每棵树的叶簇数与每个叶簇的独立叶片数。
  treeCount: 140,
  compactTreeFactor: 0.84,
  treeClusterCount: { round: 9, pine: 8, slender: 7 },
  leafCardsPerCluster: 4,
  // 风：同时作用于草叶、树冠、叶片及它们对应的阴影。
  windStrength: 1.0, // 整体风力度：同时缩放草叶与树木的摆幅
  windGustPeriod: 4.2, // 草叶低频阵风周期（秒）；整棵树 / 叶簇分别改用 6.2s / 4.9s（×0.68 / ×0.86 频率）
  windFlutterPeriod: 0.52, // 高频颤动周期（秒），草尖细颤与叶片轻抖
  windDirectionSpeed: 0.12, // 风向缓慢旋转角速度（rad/s）
  windDirection: 0.85, // 初始风向角（rad，在球面局部切平面内）
  skyRadius: 92,
  starRadius: 68,
};
window.WEIGUANG_PLANET_PARAMS = TUNING;

function updateLandmarkProgress({ loaded, total }) {
  const percent = total > 0 ? Math.round((loaded / total) * 100) : 0;
  if (loadProgressLabel) loadProgressLabel.textContent = '地标加载中';
  if (loadProgressCount) loadProgressCount.textContent = `${loaded} / ${total}`;
  if (loadProgressFill) loadProgressFill.style.width = `${percent}%`;
}

/* ================================================================== */
/* 四季系统 · 共享 uniform 与「朝上面积雪」材质注入                        */
/* ================================================================== */

const seasonUniforms = {
  uSnowCover: { value: 0 },
  uSeasonSpring: { value: 0 },
  uSeasonSummer: { value: 1 },
  uSeasonAutumn: { value: 0 },
  uSeasonWinter: { value: 0 },
  uLeafPresence: { value: 1 },
  uRiverFreeze: { value: 0 },
};

// 统一用「世界法线 · 世界位置径向」判断朝上程度：草地 / 石砖 / 屋顶朝上的面冬季会先积雪。
const SEASON_TOP_GLSL = [
  'vec3 seasonWN = normal;',
  '#ifdef USE_INSTANCING',
  '  seasonWN = mat3(instanceMatrix) * seasonWN;',
  '#endif',
  'seasonWN = normalize(mat3(modelMatrix) * seasonWN);',
  'vec4 seasonWP = vec4(transformed, 1.0);',
  '#ifdef USE_INSTANCING',
  '  seasonWP = instanceMatrix * seasonWP;',
  '#endif',
  'seasonWP = modelMatrix * seasonWP;',
  'vSeasonTop = dot(seasonWN, normalize(seasonWP.xyz));',
].join('\n');

function seasonSnowFragment(strength = 0.94, topStart = 0.12, topEnd = 0.72) {
  return [
    '{',
    `  float seasonSnowTop = smoothstep(${Number(topStart).toFixed(2)}, ${Number(topEnd).toFixed(2)}, vSeasonTop);`,
    `  float seasonSnow = clamp(uSnowCover * seasonSnowTop * ${Number(strength).toFixed(2)}, 0.0, 0.94);`,
    '  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.93, 0.965, 1.0), seasonSnow);',
    '}',
  ].join('\n');
}

/**
 * 给普通标准 / 兰伯特材质加上冬季朝上积雪（不适用于本身已自定义 onBeforeCompile 的材质）。
 * 石径砖块、路边石、大石块、沙砾与地标模型共用这一入口。
 * `groundTint` 用于建筑地基：按季节跟随草地变色，避免秋冬仍是一块亮绿圆斑。
 */
function installSeasonSnow(
  material,
  strength = 0.94,
  { topStart = 0.12, topEnd = 0.72, groundTint = false } = {},
) {
  if (!material || material.userData?.seasonSnowInstalled) return material;
  material.userData = material.userData || {};
  material.userData.seasonSnowInstalled = true;
  const previousCompile = material.onBeforeCompile;
  const previousKey = material.customProgramCacheKey;
  material.onBeforeCompile = (shader, rendererInstance) => {
    if (typeof previousCompile === 'function') previousCompile(shader, rendererInstance);
    shader.uniforms.uSnowCover = seasonUniforms.uSnowCover;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vSeasonTop;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${SEASON_TOP_GLSL}`);
    let fragmentCommon = 'uniform float uSnowCover;\nvarying float vSeasonTop;';
    let fragmentColor = seasonSnowFragment(strength, topStart, topEnd);
    if (groundTint) {
      shader.uniforms.uSeasonSpring = seasonUniforms.uSeasonSpring;
      shader.uniforms.uSeasonAutumn = seasonUniforms.uSeasonAutumn;
      fragmentCommon += '\nuniform float uSeasonSpring;\nuniform float uSeasonAutumn;';
      fragmentColor =
        [
          '{',
          '  float seasonLum = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));',
          '  vec3 springTint = mix(diffuseColor.rgb, vec3(0.56, 0.76, 0.34) * (0.62 + seasonLum * 1.12), 0.42 * uSeasonSpring);',
          '  diffuseColor.rgb = mix(diffuseColor.rgb, springTint, 0.86);',
          '  vec3 autumnTint = mix(diffuseColor.rgb, vec3(0.80, 0.63, 0.30) * (0.58 + seasonLum * 1.22), 0.64 * uSeasonAutumn);',
          '  diffuseColor.rgb = mix(diffuseColor.rgb, autumnTint, 0.96);',
          '}',
        ].join('\n') +
        '\n' +
        fragmentColor;
    }
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${fragmentCommon}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${fragmentColor}`);
  };
  material.customProgramCacheKey = () =>
    `${typeof previousKey === 'function' ? previousKey.call(material) : ''}-season-snow-v1`;
  material.needsUpdate = true;
  return material;
}

const PLANET_RADIUS = 2;
const CAMERA_FOV = 35;
const TAN_HALF_FOV = Math.tan(THREE.MathUtils.degToRad(CAMERA_FOV * 0.5));
const FIT_Y = 1.35;
const FIT_X = 1.36;
const MIN_ZOOM = TUNING.minZoom;
const MAX_ZOOM = TUNING.maxZoom;
const TREE_SIZE = 0.46;

// 初始镜头基准向量（世界 -> 星球本地），供云层、人物起点与石砖小径选位共用。
const VIEW_FRONT = new THREE.Vector3(-0.9, -0.06, 0.431).normalize();
const VIEW_RIGHT = new THREE.Vector3(0.394, -0.531, 0.75).normalize();
const VIEW_UP = new THREE.Vector3(0.184, 0.845, 0.502).normalize();
const CHARACTER_START_DIRECTION = VIEW_FRONT.clone()
  .addScaledVector(VIEW_RIGHT, -0.26)
  .addScaledVector(VIEW_UP, 0.95)
  .normalize();

const UP = new THREE.Vector3(0, 1, 0);
const X_AXIS = new THREE.Vector3(1, 0, 0);
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const Z_AXIS = new THREE.Vector3(0, 0, 1);
const IDENTITY_Q = new THREE.Quaternion();

const rng = createRng(0x5eed1a7e);

function randRange(min, max) {
  return min + (max - min) * rng();
}

function computeBaseDistance(aspect) {
  // 竖屏（手机）下让星球再靠近约 8%，避免左右留白过多显得主体太小。
  const portraitBoost = aspect < 0.85 ? 0.92 : 1;
  return (
    Math.max(
      (PLANET_RADIUS * FIT_Y) / TAN_HALF_FOV,
      (PLANET_RADIUS * FIT_X) / (TAN_HALF_FOV * aspect),
    ) *
    TUNING.cameraDistanceScale *
    portraitBoost
  );
}

let aspect = initialWidth / initialHeight;
let baseDistance = computeBaseDistance(aspect);
let viewportWidth = initialWidth;
let viewportHeight = initialHeight;
let adaptiveScale = 1;
let qualityReductions = 0;
let perfWarmup = 0;
let perfFrames = 0;
let perfTime = 0;
const view = {
  yaw: 0,
  pitch: 0,
  targetYaw: 0,
  targetPitch: 0,
};

/* ================================================================== */
/* 渲染器、相机、场景                                                    */
/* ================================================================== */

let renderer;
try {
  renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    powerPreference: 'high-performance',
    stencil: false,
  });
} catch (error) {
  console.error('WebGL 初始化失败：', error);
  throw error;
}

renderer.setClearColor(0xd7edf9, 1);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.toneMappingExposure = 1.02;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.shadowMap.autoUpdate = false;

const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(TUNING.fogColor, TUNING.fogDensity);
const camera = new THREE.PerspectiveCamera(CAMERA_FOV, aspect, 0.1, 260);
camera.position.set(0, 0, baseDistance);

const planetRoot = new THREE.Group();
planetRoot.name = 'planet-root';
planetRoot.scale.setScalar(TUNING.planetSizeScale);
scene.add(planetRoot);

/* ================================================================== */
/* 3D 天空球：从内侧观看的大半径几何体，包含渐变、暖色日光、光晕与星空点云     */
/* ================================================================== */

const skyRig = new THREE.Group();
skyRig.name = 'sky-rig';
scene.add(skyRig);

const skyMaterial = new THREE.ShaderMaterial({
  side: THREE.BackSide,
  depthWrite: false,
  depthTest: false,
  transparent: false,
  uniforms: {
    uColorBottom: { value: new THREE.Color('#fffdf8') },
    uColorMid: { value: new THREE.Color('#d6eefb') },
    uColorTop: { value: new THREE.Color('#82c2ef') },
    uWarm: { value: new THREE.Color('#ffe5cf') },
    uGlow: { value: new THREE.Color('#fff8e8') },
    uSunDir: { value: new THREE.Vector3(-0.72, 0.3, -0.63).normalize() },
    uGlowDir: { value: new THREE.Vector3(-0.08, 0.05, -1).normalize() },
  },
  vertexShader: [
    'varying vec3 vDirection;',
    'void main() {',
    '  vDirection = normalize(position);',
    '  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);',
    '}',
  ].join('\n'),
  fragmentShader: [
    'uniform vec3 uColorBottom;',
    'uniform vec3 uColorMid;',
    'uniform vec3 uColorTop;',
    'uniform vec3 uWarm;',
    'uniform vec3 uGlow;',
    'uniform vec3 uSunDir;',
    'uniform vec3 uGlowDir;',
    'varying vec3 vDirection;',
    'void main() {',
    '  vec3 d = normalize(vDirection);',
    '  float lift = smoothstep(-0.32, 0.34, d.y);',
    '  vec3 color = mix(uColorBottom, uColorMid, smoothstep(0.05, 0.55, lift));',
    '  color = mix(color, uColorTop, smoothstep(0.55, 1.0, lift));',
    '  float sun = pow(max(dot(d, normalize(uSunDir)), 0.0), 4.0);',
    '  color = mix(color, uWarm, sun * 0.34);',
    '  float glow = pow(max(dot(d, normalize(uGlowDir)), 0.0), 26.0);',
    '  glow *= 1.0 - smoothstep(0.04, 0.34, d.y);',
    '  color = mix(color, uGlow, glow * 0.34);',
    '  float painted = sin(d.x * 5.0 + d.z * 2.2 + 0.7) * sin(d.y * 4.2 - d.x * 1.4 + 1.2);',
    '  color += painted * vec3(0.012, 0.015, 0.018);',
    '  float haze = smoothstep(0.08, -0.28, d.y);',
    '  color = mix(color, uColorBottom, haze * 0.46);',
    '  gl_FragColor = vec4(color, 1.0);',
    '  #include <colorspace_fragment>',
    '}',
  ].join('\n'),
});

const skyDome = new THREE.Mesh(
  new THREE.SphereGeometry(TUNING.skyRadius, 64, 40),
  skyMaterial,
);
skyDome.name = 'sky-dome';
skyDome.renderOrder = -20;
skyDome.frustumCulled = false;
skyRig.add(skyDome);

function buildStarField() {
  const count = compact ? 210 : 320;
  const rngStars = createRng(0x57a45e11);
  const positions = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const phases = new Float32Array(count);
  const colors = new Float32Array(count * 3);
  const cool = new THREE.Color('#d8ecff');
  const warm = new THREE.Color('#fff2d8');
  const color = new THREE.Color();

  for (let i = 0; i < count; i++) {
    const yShaped = 0.02 + 0.7 * Math.pow(rngStars(), 1.45);
    const ring = Math.sqrt(Math.max(0, 1 - yShaped * yShaped));
    const azimuth = rngStars() * TAU;
    const x = Math.cos(azimuth) * ring;
    const z = Math.sin(azimuth) * ring;
    positions[i * 3] = x * TUNING.starRadius;
    positions[i * 3 + 1] = yShaped * TUNING.starRadius;
    positions[i * 3 + 2] = z * TUNING.starRadius;
    sizes[i] = 0.14 + Math.pow(rngStars(), 2) * 0.38;
    phases[i] = rngStars() * TAU;
    color.copy(cool).lerp(warm, rngStars() < 0.24 ? 0.55 + rngStars() * 0.35 : rngStars() * 0.16);
    colors[i * 3] = color.r;
    colors[i * 3 + 1] = color.g;
    colors[i * 3 + 2] = color.b;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  geometry.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));
  geometry.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));
  return geometry;
}

const starMaterial = new THREE.ShaderMaterial({
  transparent: true,
  depthWrite: false,
  depthTest: true,
  blending: THREE.AdditiveBlending,
  uniforms: {
    uTime: { value: 0 },
    uPointScale: { value: 1200 },
  },
  vertexShader: [
    'attribute float aSize;',
    'attribute float aPhase;',
    'attribute vec3 aColor;',
    'uniform float uTime;',
    'uniform float uPointScale;',
    'varying vec3 vColor;',
    'varying float vTwinkle;',
    'void main() {',
    '  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);',
    '  gl_Position = projectionMatrix * mvPosition;',
    '  gl_PointSize = aSize * uPointScale / max(1.0, -mvPosition.z);',
    '  vTwinkle = 0.64 + 0.36 * sin(uTime * 0.72 + aPhase);',
    '  vColor = aColor;',
    '}',
  ].join('\n'),
  fragmentShader: [
    'varying vec3 vColor;',
    'varying float vTwinkle;',
    'void main() {',
    '  vec2 p = gl_PointCoord - 0.5;',
    '  float d = length(p);',
    '  float core = smoothstep(0.2, 0.0, d);',
    '  float halo = exp(-d * d * 22.0) * 0.55;',
    '  float alpha = clamp(core + halo, 0.0, 1.0) * vTwinkle * 0.86;',
    '  if (alpha < 0.012) discard;',
    '  gl_FragColor = vec4(vColor, alpha);',
    '  #include <colorspace_fragment>',
    '}',
  ].join('\n'),
});

const starField = new THREE.Points(buildStarField(), starMaterial);
starField.name = 'star-points';
starField.frustumCulled = false;
starField.renderOrder = -19;
skyRig.add(starField);

/* ================================================================== */
/* 地表：焊接后的二十面体球，二十面体分布均匀，没有极点或接缝             */
/* ================================================================== */

const riverField = createRiverField(compact ? 300 : 420);
const desertField = createDesertField(0.3, 4096);

function terrainHeightAt(direction) {
  const river = nearestRiver(riverField, direction.x, direction.y, direction.z);
  const dryness = desertMask(desertField, direction.x, direction.y, direction.z, 0.026);
  return terrainSample(direction.x, direction.y, direction.z, river, dryness).height;
}

function makeWeldedIcosphere(detail) {
  const source = new THREE.IcosahedronGeometry(1, detail);
  const sourcePosition = source.getAttribute('position');
  const vertices = [];
  const indices = new Uint32Array(sourcePosition.count);
  const lookup = new Map();

  for (let i = 0; i < sourcePosition.count; i++) {
    const x = sourcePosition.getX(i);
    const y = sourcePosition.getY(i);
    const z = sourcePosition.getZ(i);
    const key = `${Math.round(x * 100000)},${Math.round(y * 100000)},${Math.round(z * 100000)}`;
    let index = lookup.get(key);
    if (index === undefined) {
      index = vertices.length / 3;
      lookup.set(key, index);
      vertices.push(x, y, z);
    }
    indices[i] = index;
  }
  source.dispose();

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  return geometry;
}

const grassStops = [
  { at: 0.0, color: new THREE.Color('#2a8b6b') },
  { at: 0.18, color: new THREE.Color('#389b63') },
  { at: 0.38, color: new THREE.Color('#4aac5d') },
  { at: 0.58, color: new THREE.Color('#5fb758') },
  { at: 0.76, color: new THREE.Color('#77c356') },
  { at: 0.9, color: new THREE.Color('#91cb5c') },
  { at: 1.0, color: new THREE.Color('#add369') },
];
const deepGreen = new THREE.Color('#2e8b68');
const freshLime = new THREE.Color('#8acc5d');
const hillGlow = new THREE.Color('#c1d56f');
const bankTint = new THREE.Color('#d7c97e');
const sandStops = [
  { at: 0.0, color: new THREE.Color('#a6804b') },
  { at: 0.22, color: new THREE.Color('#b99354') },
  { at: 0.45, color: new THREE.Color('#c8a45e') },
  { at: 0.68, color: new THREE.Color('#d7b670') },
  { at: 0.86, color: new THREE.Color('#e3c885') },
  { at: 1.0, color: new THREE.Color('#eed699') },
];
const sandShade = new THREE.Color('#906b3f');
const sandLight = new THREE.Color('#f6e3ab');
const mesaRock = new THREE.Color('#b78655');
const mesaRockLight = new THREE.Color('#d9ad76');
const mesaRockShade = new THREE.Color('#8d633f');
const oasisBankTint = new THREE.Color('#7ea85e');
const scrubTint = new THREE.Color('#a6b15c');
const desertScratch = new THREE.Color();

function gradientColor(stops, t, out) {
  const scaled = clamp(t, 0, 1) * (stops.length - 1);
  const lower = Math.min(Math.floor(scaled), stops.length - 2);
  return out.copy(stops[lower].color).lerp(stops[lower + 1].color, scaled - lower);
}

/**
 * 大块渐变地貌由三个低频场决定：
 * 1) 鲜绿—嫩绿的大陆色带，2) 偏冷或偏深的植被斑块，3) 山丘的暖黄绿高光。
 */
function terrainTint(x, y, z, sample, river, dryness, out) {
  const biome = fbm3(x * 1.32 - 3.2, y * 1.32 + 5.1, z * 1.32 - 1.7, 3, 503);
  const patch = fbm3(x * 2.05 + 7.6, y * 2.05 - 2.3, z * 2.05 + 4.4, 2, 587);
  const micro = fbm3(x * 5.6 + 2.7, y * 5.6 - 4.1, z * 5.6 + 9.4, 2, 641);

  gradientColor(grassStops, clamp(0.56 + biome * 1.4, 0, 1), out);

  if (patch < 0) {
    out.lerp(deepGreen, clamp(-patch * 1.2, 0, 0.34));
  } else {
    out.lerp(freshLime, clamp(patch * 1.25, 0, 0.32));
  }
  out.lerp(micro >= 0 ? freshLime : deepGreen, clamp(Math.abs(micro) * 0.11, 0, 0.05));

  const hillLight = clamp(
    sample.hill * 0.36 +
      smoothstep(0.13, 0.27, sample.baseHeight) * 0.14 +
      sample.greenRelief * 1.9,
    0,
    0.55,
  );
  out.lerp(deepGreen, clamp(-sample.low * 0.42, 0, 0.17));
  out.lerp(hillGlow, hillLight);

  if (river) {
    const bank =
      1 - smoothstep(river.halfWidth + 0.012, river.halfWidth + 0.055, river.angle);
    out.lerp(bankTint, clamp(bank, 0, 1) * 0.36);
  }

  if (dryness > 0.001) {
    const desertColor = desertScratch;
    const sandField = fbm3(x * 1.9 - 5.2, y * 1.9 + 2.2, z * 1.9 + 7.1, 3, 823);
    const sandPatch = fbm3(x * 3.1 + 1.6, y * 3.1 - 6.8, z * 3.1 + 3.5, 2, 859);
    gradientColor(sandStops, clamp(0.54 + sandField * 1.45, 0, 1), desertColor);
    desertColor.lerp(sandLight, clamp(sandPatch * 0.28, 0, 0.25));
    desertColor.lerp(sandShade, clamp(-sandPatch * 0.3, 0, 0.24));
    desertColor.lerp(
      sandLight,
      clamp(sample.hill * 0.32 + smoothstep(0.14, 0.27, sample.baseHeight) * 0.13, 0, 0.34),
    );
    desertColor.lerp(
      micro >= 0 ? sandLight : sandShade,
      clamp(Math.abs(micro) * 0.1, 0, 0.045),
    );
    // 直接使用地形高度中的沙丘剖面给迎风坡 / 背风坡上色，让颜色起伏与几何起伏对齐。
    if (sample.dune >= 0) desertColor.lerp(sandLight, sample.dune * 0.46);
    else desertColor.lerp(sandShade, -sample.dune * 0.4);
    desertColor.lerp(sandLight, smoothstep(0.56, 0.94, sample.dune) * 0.2);
    if (sample.mesa > 0.01) {
      const mesa = clamp(sample.mesa, 0, 1);
      desertColor.lerp(mesaRock, mesa * 0.56);
      desertColor.lerp(mesaRockLight, mesa * smoothstep(0.2, 0.8, sample.hill) * 0.26);
      desertColor.lerp(mesaRockShade, mesa * (1 - mesa) * 4 * 0.2);
      desertColor.lerp(sandLight, sample.duneRipple * mesa * 0.035);
    }
    if (river) {
      const bank =
        1 - smoothstep(river.halfWidth + 0.014, river.halfWidth + 0.064, river.angle);
      desertColor.lerp(oasisBankTint, clamp(bank, 0, 1) * 0.6);
    }
    out.lerp(desertColor, dryness);
    out.lerp(scrubTint, dryness * (1 - dryness) * 4 * 0.18);
  }
  return out;
}

function buildPlanetGeometry() {
  const geometry = makeWeldedIcosphere(compact ? 40 : 54);
  const positions = geometry.getAttribute('position');
  const vertexCount = positions.count;
  const colors = new Float32Array(vertexCount * 3);
  const color = new THREE.Color();

  for (let i = 0; i < vertexCount; i++) {
    const x = positions.getX(i);
    const y = positions.getY(i);
    const z = positions.getZ(i);
    const river = nearestRiver(riverField, x, y, z);
    const dryness = desertMask(desertField, x, y, z, 0.026);
    const sample = terrainSample(x, y, z, river, dryness);
    const radius = PLANET_RADIUS + sample.height;

    positions.setXYZ(i, x * radius, y * radius, z * radius);
    terrainTint(x, y, z, sample, river, dryness, color);
    colors[i * 3] = color.r;
    colors[i * 3 + 1] = color.g;
    colors[i * 3 + 2] = color.b;
  }

  positions.needsUpdate = true;
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

const planetMaterial = new THREE.MeshStandardMaterial({
  color: 0xffffff,
  vertexColors: true,
  roughness: 0.93,
  metalness: 0,
  fog: false,
});
// 在标准材质上叠加程序化细节：沙漠沙纹 / 沙砾颗粒，草地细碎斑驳与三叶草点缀。
planetMaterial.onBeforeCompile = (shader) => {
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nvarying vec3 vPlanetPos;')
    .replace(
      '#include <begin_vertex>',
      '#include <begin_vertex>\nvPlanetPos = position;',
    );
  const noiseChunk = [
    'varying vec3 vPlanetPos;',
    'float planetHash(vec3 p) {',
    '  p = fract(p * 0.1031);',
    '  p += dot(p, p.yzx + 33.33);',
    '  return fract((p.x + p.y) * p.z);',
    '}',
    'float planetNoise(vec3 p) {',
    '  vec3 i = floor(p);',
    '  vec3 f = fract(p);',
    '  f = f * f * (3.0 - 2.0 * f);',
    '  float n000 = planetHash(i);',
    '  float n100 = planetHash(i + vec3(1.0, 0.0, 0.0));',
    '  float n010 = planetHash(i + vec3(0.0, 1.0, 0.0));',
    '  float n110 = planetHash(i + vec3(1.0, 1.0, 0.0));',
    '  float n001 = planetHash(i + vec3(0.0, 0.0, 1.0));',
    '  float n101 = planetHash(i + vec3(1.0, 0.0, 1.0));',
    '  float n011 = planetHash(i + vec3(0.0, 1.0, 1.0));',
    '  float n111 = planetHash(i + vec3(1.0, 1.0, 1.0));',
    '  float nx00 = mix(n000, n100, f.x);',
    '  float nx10 = mix(n010, n110, f.x);',
    '  float nx01 = mix(n001, n101, f.x);',
    '  float nx11 = mix(n011, n111, f.x);',
    '  return mix(mix(nx00, nx10, f.y), mix(nx01, nx11, f.y), f.z);',
    '}',
  ].join('\n');
  const detailChunk = [
    '{',
    '  vec3 p = vPlanetPos;',
    '  float redness = vColor.r - vColor.b;',
    '  float sandMask = smoothstep(0.14, 0.34, redness);',
    '  float grassMask = 1.0 - smoothstep(0.05, 0.18, redness);',
    '  vec3 wind = normalize(vec3(0.742, 0.357, 0.569));',
    '  if (sandMask > 0.001) {',
    '    float warp = planetNoise(p * 5.0 + vec3(3.1, 1.7, 5.3));',
    '    float along = dot(p, wind);',
    '    float ripple = sin(along * 34.0 + warp * 5.0);',
    '    float rippleFine = sin(along * 71.0 + warp * 9.0 + dot(p, vec3(-0.35, 0.82, 0.45)) * 21.0);',
    '    float grain = planetNoise(p * 62.0);',
    '    float fineGrain = planetNoise(p * 138.0 + vec3(7.3, 2.9, 4.1));',
    '    float pebbleGrain = planetHash(floor(p * 96.0));',
    '    vec3 tint = vec3(1.0);',
    '    tint *= 1.0 + ripple * 0.115 + rippleFine * 0.04;',
    '    tint *= mix(0.9, 1.1, grain);',
    '    tint *= mix(0.95, 1.05, fineGrain);',
    '    float darkGrit = smoothstep(0.74, 0.9, pebbleGrain);',
    '    tint = mix(tint, tint * vec3(0.7, 0.6, 0.48), darkGrit * 0.45);',
    '    float lightGrit = smoothstep(0.88, 0.97, planetHash(floor(p * 128.0) + 17.0));',
    '    tint += vec3(0.17, 0.15, 0.1) * lightGrit * 0.75;',
    '    diffuseColor.rgb *= mix(vec3(1.0), tint, sandMask);',
    '  }',
    '  if (grassMask > 0.001) {',
    '    float mottle = planetNoise(p * 24.0 + vec3(1.3, 2.1, 4.7));',
    '    float grassPatch = planetNoise(p * 8.0 - vec3(3.2, 1.4, 2.8));',
    '    float fineMottle = planetNoise(p * 68.0 + vec3(5.6, 1.9, 3.4));',
    '    vec3 tint = mix(vec3(0.88, 0.94, 0.84), vec3(1.12, 1.13, 0.97), mottle);',
    '    tint *= mix(vec3(0.95, 0.98, 0.94), vec3(1.07, 1.06, 0.99), grassPatch);',
    '    tint *= mix(0.96, 1.05, fineMottle);',
    '    float clover = smoothstep(0.8, 0.94, planetHash(floor(p * 66.0)));',
    '    tint += vec3(0.05, 0.09, 0.01) * clover;',
    '    diffuseColor.rgb *= mix(vec3(1.0), tint, grassMask);',
    '  }',
    '}',
  ].join('\n');
  shader.uniforms.uSnowCover = seasonUniforms.uSnowCover;
  shader.uniforms.uSeasonSpring = seasonUniforms.uSeasonSpring;
  shader.uniforms.uSeasonAutumn = seasonUniforms.uSeasonAutumn;
  const seasonTerrainChunk = [
    '{',
    '  vec3 seasonP = vPlanetPos;',
    '  float seasonRedness = vColor.r - vColor.b;',
    '  float seasonGrassMask = 1.0 - smoothstep(0.14, 0.34, seasonRedness);',
    '  float seasonLum = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));',
    '  vec3 springTint = mix(diffuseColor.rgb, vec3(0.56, 0.76, 0.34) * (0.62 + seasonLum * 1.12), 0.42 * uSeasonSpring);',
    '  diffuseColor.rgb = mix(diffuseColor.rgb, springTint, seasonGrassMask * 0.86);',
    '  vec3 autumnTint = mix(diffuseColor.rgb, vec3(0.80, 0.63, 0.30) * (0.58 + seasonLum * 1.22), 0.64 * uSeasonAutumn);',
    '  diffuseColor.rgb = mix(diffuseColor.rgb, autumnTint, seasonGrassMask * 0.96);',
    '  float snowPatch = planetNoise(seasonP * 7.5 + vec3(1.7, 4.2, 2.3));',
    '  float snowFine = planetNoise(seasonP * 27.0 + vec3(5.1, 1.3, 8.2));',
    '  float snowShade = smoothstep(0.28, 0.86, snowPatch * 0.72 + snowFine * 0.28);',
    '  float snowGrass = mix(0.86, 1.0, snowShade);',
    '  float snowSand = mix(0.16, 0.36, snowShade);',
    '  float snowAmount = uSnowCover * mix(snowSand, snowGrass, seasonGrassMask);',
    '  vec3 snowColor = mix(vec3(0.88, 0.93, 0.98), vec3(0.98, 0.99, 1.0), snowFine);',
    '  diffuseColor.rgb = mix(diffuseColor.rgb, snowColor, clamp(snowAmount, 0.0, 0.95));',
    '}',
  ].join('\n');
  shader.fragmentShader = shader.fragmentShader
    .replace(
      '#include <common>',
      '#include <common>\nuniform float uSnowCover;\nuniform float uSeasonSpring;\nuniform float uSeasonAutumn;\n' +
        noiseChunk,
    )
    .replace(
      '#include <color_fragment>',
      `#include <color_fragment>\n${detailChunk}\n${seasonTerrainChunk}`,
    );
};
const planetMesh = new THREE.Mesh(buildPlanetGeometry(), planetMaterial);
planetMesh.name = 'planet-ground';
planetMesh.castShadow = true;
planetMesh.receiveShadow = true;
planetRoot.add(planetMesh);

/* ================================================================== */
/* 黄河：闭合的球面曲线，加宽的渐变水面，程序化法线波与流动的高光           */
/* ================================================================== */

function makeRiverNormalTexture(size = 256) {
  const textureCanvas = document.createElement('canvas');
  textureCanvas.width = size;
  textureCanvas.height = size;
  const context = textureCanvas.getContext('2d');
  const image = context.createImageData(size, size);
  const data = image.data;

  const heightAt = (u, v) => {
    const a = u * TAU;
    const b = v * TAU;
    return (
      0.52 * Math.sin(a * 2 + b * 0.72 + 0.3) +
      0.28 * Math.sin(a * 3 - b * 1.08 + 1.4) +
      0.14 * Math.sin(a * 5 + b * 2.0 + 2.2) +
      0.06 * Math.sin(a * 8 - b * 3.0 + 0.6)
    );
  };

  const epsilon = 1 / size;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const dx = heightAt(u + epsilon, v) - heightAt(u - epsilon, v);
      const dy = heightAt(u, v + epsilon) - heightAt(u, v - epsilon);
      let nx = -dx * 2.6;
      let ny = -dy * 2.6;
      const invLength = 1 / Math.hypot(nx, ny, 1);
      nx *= invLength;
      ny *= invLength;
      const nz = invLength;
      const offset = (y * size + x) * 4;
      data[offset] = Math.round((nx * 0.5 + 0.5) * 255);
      data[offset + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      data[offset + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      data[offset + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);

  const texture = new THREE.CanvasTexture(textureCanvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(5, 1);
  texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  texture.colorSpace = THREE.NoColorSpace;
  texture.needsUpdate = true;
  return texture;
}

const riverNormalMap = makeRiverNormalTexture();

function makeRiverColorTexture(size = 256) {
  const textureCanvas = document.createElement('canvas');
  textureCanvas.width = size;
  textureCanvas.height = size;
  const context = textureCanvas.getContext('2d');
  const image = context.createImageData(size, size);
  const data = image.data;

  const base = new THREE.Color('#ffe270');
  const highlight = new THREE.Color('#fff4c3');
  const deep = new THREE.Color('#f2c24f');
  const color = new THREE.Color();

  for (let y = 0; y < size; y++) {
    const v = y / size;
    const b = v * TAU;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const a = u * TAU;
      const waveA = 0.5 + 0.5 * Math.sin(a * 2 + b * 0.72 + 0.3);
      const waveB = 0.5 + 0.5 * Math.sin(a * 3 - b * 1.08 + 1.4);
      const waveC = 0.5 + 0.5 * Math.sin(a * 5 + b * 2.0 + 2.2);
      const tone = waveA * 0.43 + waveB * 0.37 + waveC * 0.2;
      const glint =
        Math.pow(Math.max(0, Math.sin(a * 3 - b * 1.3 + 0.8)), 6) *
        Math.pow(Math.max(0, Math.sin(a * 2 + b * 0.8 + 0.2)), 3);

      color.copy(base);
      color.lerp(deep, smoothstep(0.48, 0.16, tone) * 0.76);
      color.lerp(highlight, smoothstep(0.53, 0.81, tone) * 0.94);
      color.lerp(highlight, clamp(glint * 1.1, 0, 0.72));

      const offset = (y * size + x) * 4;
      data[offset] = Math.round(clamp(color.r, 0, 1) ** (1 / 2.2) * 255);
      data[offset + 1] = Math.round(clamp(color.g, 0, 1) ** (1 / 2.2) * 255);
      data[offset + 2] = Math.round(clamp(color.b, 0, 1) ** (1 / 2.2) * 255);
      data[offset + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);

  const texture = new THREE.CanvasTexture(textureCanvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(5, 1);
  texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

const riverColorMap = makeRiverColorTexture();

function makeRiverGlintTexture(size = 256) {
  const textureCanvas = document.createElement('canvas');
  textureCanvas.width = size;
  textureCanvas.height = size;
  const context = textureCanvas.getContext('2d');
  const image = context.createImageData(size, size);
  const data = image.data;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    const b = v * TAU;
    const bankFade = smoothstep(0.03, 0.25, v) * smoothstep(0.97, 0.75, v);
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const a = u * TAU;
      const waveA = Math.sin(a * 3 + Math.sin(b * 2.4 + 0.8) * 1.2 + 0.4);
      const waveB = Math.sin(a * 6 - b * 3.0 + 1.2 + Math.sin(a * 2 + b) * 0.5);
      const waveC = Math.sin(a * 10 + b * 4.0 + 0.3);
      const streakField = smoothstep(0.12, 0.62, waveA * 0.55 + waveB * 0.3 + waveC * 0.15);
      const crest = Math.pow(Math.max(0, Math.sin(a * 2 + b * 0.7 + 0.5)), 8) * 0.22;
      const lum = clamp(Math.pow(streakField, 1.3) * bankFade * 0.96 + crest * bankFade, 0, 1);
      const value = Math.round(lum ** (1 / 2.2) * 255);
      const offset = (y * size + x) * 4;
      data[offset] = value;
      data[offset + 1] = value;
      data[offset + 2] = value;
      data[offset + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);

  const texture = new THREE.CanvasTexture(textureCanvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(6, 1.25);
  texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

const riverGlintMap = makeRiverGlintTexture();

function buildRiverGeometry(field) {
  const samples = field.count;
  const cross = 6;
  const columns = samples + 1;
  const positions = new Float32Array(columns * cross * 3);
  const colors = new Float32Array(columns * cross * 3);
  const uvs = new Float32Array(columns * cross * 2);
  const indices = new Uint32Array(samples * (cross - 1) * 6);

  const centerColor = new THREE.Color('#fffbe8');
  const middleColor = new THREE.Color('#fff2cd');
  const edgeColor = new THREE.Color('#f8dca0');
  const color = new THREE.Color();

  const centerDir = new THREE.Vector3();
  const edgeDir = new THREE.Vector3();
  const tangent = new THREE.Vector3();
  const side = new THREE.Vector3();
  const p0 = { x: 0, y: 0, z: 0 };
  const p1 = { x: 0, y: 0, z: 0 };
  const p2 = { x: 0, y: 0, z: 0 };
  const tangentDelta = 0.002;

  let vertexCursor = 0;
  let uvCursor = 0;
  let colorCursor = 0;

  for (let i = 0; i < columns; i++) {
    const ringIndex = i % samples;
    const t = (i / samples) * TAU;

    riverDirection(t, p0);
    centerDir.set(p0.x, p0.y, p0.z);
    riverDirection(t + tangentDelta, p1);
    riverDirection(t - tangentDelta, p2);
    tangent.set(p1.x - p2.x, p1.y - p2.y, p1.z - p2.z).normalize();
    side.crossVectors(tangent, centerDir).normalize();

    const width = field.halves[ringIndex];
    const centerSample = terrainSample(
      centerDir.x,
      centerDir.y,
      centerDir.z,
      { angle: 0, halfWidth: width },
      desertMask(desertField, centerDir.x, centerDir.y, centerDir.z, 0.026),
    );
    const waterRadius = PLANET_RADIUS + centerSample.height + 0.02;

    for (let j = 0; j < cross; j++) {
      const q = j / (cross - 1);
      const across = q * 2 - 1;
      const angle = across * width;
      const ca = Math.cos(angle);
      const sa = Math.sin(angle);
      edgeDir
        .set(
          centerDir.x * ca + side.x * sa,
          centerDir.y * ca + side.y * sa,
          centerDir.z * ca + side.z * sa,
        )
        .normalize();

      const crown = (1 - across * across) * 0.006 - 0.003;
      const radius = waterRadius + crown;

      positions[vertexCursor++] = edgeDir.x * radius;
      positions[vertexCursor++] = edgeDir.y * radius;
      positions[vertexCursor++] = edgeDir.z * radius;

      uvs[uvCursor++] = i / samples;
      uvs[uvCursor++] = q;

      const a = Math.abs(across);
      if (a < 0.5) {
        color.copy(centerColor).lerp(middleColor, smoothstep(0, 0.5, a));
      } else {
        color.copy(middleColor).lerp(edgeColor, smoothstep(0.5, 1, a));
      }
      colors[colorCursor++] = color.r;
      colors[colorCursor++] = color.g;
      colors[colorCursor++] = color.b;
    }
  }

  let indexCursor = 0;
  for (let i = 0; i < samples; i++) {
    for (let j = 0; j < cross - 1; j++) {
      const a = i * cross + j;
      const b = (i + 1) * cross + j;
      const c = i * cross + j + 1;
      const d = (i + 1) * cross + j + 1;
      // 朝外的绕序：让星球旋转到任何角度时水面都可见。
      indices[indexCursor++] = a;
      indices[indexCursor++] = c;
      indices[indexCursor++] = b;
      indices[indexCursor++] = c;
      indices[indexCursor++] = d;
      indices[indexCursor++] = b;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

const riverMaterial = new THREE.MeshPhysicalMaterial({
  color: 0xffffff,
  fog: false,
  vertexColors: true,
  map: riverColorMap,
  roughness: 0.2,
  metalness: 0.02,
  normalMap: riverNormalMap,
  normalScale: new THREE.Vector2(1.5, 1.5),
  clearcoat: 1,
  clearcoatRoughness: 0.1,
  clearcoatNormalMap: riverNormalMap,
  clearcoatNormalScale: new THREE.Vector2(0.7, 0.7),
  reflectivity: 0.75,
  emissive: new THREE.Color('#ffe5a0'),
  emissiveIntensity: 0.54,
  emissiveMap: riverGlintMap,
});
// 冬季结冰：河水色相转为淡蓝白冰面，同时降低法线波动、提高粗糙度（参数在四季系统里过渡）。
riverMaterial.onBeforeCompile = (shader) => {
  shader.uniforms.uRiverFreeze = seasonUniforms.uRiverFreeze;
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', '#include <common>\nuniform float uRiverFreeze;')
    .replace(
      '#include <color_fragment>',
      [
        '#include <color_fragment>',
        '{',
        '  float seasonRiverLum = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));',
        '  vec3 iceColor = mix(vec3(0.66, 0.82, 0.94), vec3(0.95, 0.985, 1.0), smoothstep(0.22, 0.86, seasonRiverLum));',
        '  diffuseColor.rgb = mix(diffuseColor.rgb, iceColor, uRiverFreeze * 0.9);',
        '}',
      ].join('\n'),
    );
};
riverMaterial.customProgramCacheKey = () => 'yellow-river-freeze-v1';
const riverGeometry = buildRiverGeometry(riverField);
const riverMesh = new THREE.Mesh(riverGeometry, riverMaterial);
riverMesh.name = 'yellow-river';
riverMesh.receiveShadow = true;
planetRoot.add(riverMesh);

/* 河面碎光与水花：沿水面快速移动的细小高光粒子，随河水一起绕行。 */
const RIVER_CROSS = 6;
const splashCount = compact ? 142 : 224;
const splashRng = createRng(0x5a1a5a11);
const splashPositions = new Float32Array(splashCount * 3);
const splashSizes = new Float32Array(splashCount);
const splashStrengths = new Float32Array(splashCount);
const splashSeeds = [];
const riverPositionAttribute = riverGeometry.getAttribute('position');

for (let i = 0; i < splashCount; i++) {
  const edgeBiased = Math.pow(splashRng(), 0.72);
  const across = (splashRng() < 0.5 ? -1 : 1) * (0.2 + edgeBiased * 0.68);
  splashSeeds.push({
    column: splashRng() * riverField.count,
    across,
    speed: riverField.count / (compact ? 56 : 40) * (0.62 + splashRng() * 0.8),
    phase: splashRng() * TAU,
    frequency: 1.25 + splashRng() * 2.4,
    size: 0.015 + Math.pow(splashRng(), 2.2) * 0.037,
    drift: (splashRng() - 0.5) * 0.24,
    lift: 0.007 + splashRng() * 0.016,
  });
}

const splashGeometry = new THREE.BufferGeometry();
splashGeometry.setAttribute('position', new THREE.BufferAttribute(splashPositions, 3));
splashGeometry.setAttribute('aSize', new THREE.BufferAttribute(splashSizes, 1));
splashGeometry.setAttribute('aStrength', new THREE.BufferAttribute(splashStrengths, 1));

const splashMaterial = new THREE.ShaderMaterial({
  transparent: true,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
  uniforms: {
    uPointScale: { value: 1000 },
    uColor: { value: new THREE.Color('#fff3ca') },
  },
  vertexShader: [
    'attribute float aSize;',
    'attribute float aStrength;',
    'varying float vStrength;',
    'uniform float uPointScale;',
    'void main() {',
    '  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);',
    '  gl_Position = projectionMatrix * mvPosition;',
    '  gl_PointSize = aSize * uPointScale / max(0.2, -mvPosition.z);',
    '  vStrength = aStrength;',
    '}',
  ].join('\n'),
  fragmentShader: [
    'uniform vec3 uColor;',
    'varying float vStrength;',
    'void main() {',
    '  vec2 p = gl_PointCoord - 0.5;',
    '  float d = length(p);',
    '  float core = exp(-d * d * 40.0);',
    '  float halo = smoothstep(0.5, 0.14, d) * 0.28;',
    '  float streak = (smoothstep(0.05, 0.0, abs(p.x)) * smoothstep(0.49, 0.12, abs(p.y)) + smoothstep(0.05, 0.0, abs(p.y)) * smoothstep(0.49, 0.12, abs(p.x))) * 0.3;',
    '  float alpha = clamp(core + halo + streak, 0.0, 1.0) * vStrength;',
    '  if (alpha < 0.008) discard;',
    '  gl_FragColor = vec4(uColor, alpha);',
    '  #include <colorspace_fragment>',
    '}',
  ].join('\n'),
});

const splashMesh = new THREE.Points(splashGeometry, splashMaterial);
splashMesh.name = 'river-splashes';
splashMesh.frustumCulled = false;
splashMesh.renderOrder = 1;
planetRoot.add(splashMesh);

function updateRiverSplashes(time) {
  const count = riverField.count;
  const columns = count + 1;
  for (let i = 0; i < splashCount; i++) {
    const seed = splashSeeds[i];
    let column = (seed.column + time * seed.speed) % count;
    if (column < 0) column += count;
    const c0 = Math.floor(column);
    const cf = column - c0;
    const c1 = Math.min(c0 + 1, columns - 1);

    const across = clamp(
      seed.across + seed.drift * Math.sin(time * 0.34 + seed.phase * 0.6),
      -0.86,
      0.86,
    );
    const q = clamp(across * 0.5 + 0.5, 0.02, 0.98) * (RIVER_CROSS - 1);
    const j0 = Math.min(Math.floor(q), RIVER_CROSS - 2);
    const j1 = j0 + 1;
    const jf = q - j0;

    const i00 = (c0 * RIVER_CROSS + j0) * 3;
    const i01 = (c0 * RIVER_CROSS + j1) * 3;
    const i10 = (c1 * RIVER_CROSS + j0) * 3;
    const i11 = (c1 * RIVER_CROSS + j1) * 3;
    const p = riverPositionAttribute.array;

    const w00 = (1 - cf) * (1 - jf);
    const w01 = (1 - cf) * jf;
    const w10 = cf * (1 - jf);
    const w11 = cf * jf;
    const x0 = p[i00] * w00 + p[i01] * w01 + p[i10] * w10 + p[i11] * w11;
    const y0 = (p[i00 + 1] * w00 + p[i01 + 1] * w01 + p[i10 + 1] * w10 + p[i11 + 1] * w11);
    const z0 = (p[i00 + 2] * w00 + p[i01 + 2] * w01 + p[i10 + 2] * w10 + p[i11 + 2] * w11);

    const pulse = 0.5 + 0.5 * Math.sin(time * seed.frequency + seed.phase);
    const flare = Math.pow(pulse, 2.4);
    const lift = seed.lift + flare * 0.018;
    const invLength = 1 / Math.max(0.0001, Math.hypot(x0, y0, z0));
    const lifted = 1 + lift * invLength;

    splashPositions[i * 3] = x0 * lifted;
    splashPositions[i * 3 + 1] = y0 * lifted;
    splashPositions[i * 3 + 2] = z0 * lifted;
    splashSizes[i] = seed.size * (0.6 + flare * 0.62);
    splashStrengths[i] = 0.18 + flare * 0.82;
  }
  splashGeometry.attributes.position.needsUpdate = true;
  splashGeometry.attributes.aSize.needsUpdate = true;
  splashGeometry.attributes.aStrength.needsUpdate = true;
}

updateRiverSplashes(0);

/* ================================================================== */
/* 树木：低面数树干 + 多个圆润叶簇 + 独立叶片薄片，实例化渲染并随风摆动        */
/* ================================================================== */

const crownGeometry = new THREE.IcosahedronGeometry(1, 1);
const trunkGeometry = new THREE.CylinderGeometry(0.58, 1, 1, 7, 3);
const leafGeometry = new THREE.CircleGeometry(1, 5);
leafGeometry.rotateX(-Math.PI / 2);

const trunkMaterial = new THREE.MeshStandardMaterial({
  color: 0xffffff,
  roughness: 0.94,
  metalness: 0,
  fog: false,
});
const crownMaterial = new THREE.MeshStandardMaterial({
  color: 0xffffff,
  roughness: 0.88,
  metalness: 0,
  fog: false,
  flatShading: true,
});
const leafMaterial = new THREE.MeshStandardMaterial({
  color: 0xffffff,
  roughness: 0.84,
  metalness: 0,
  fog: false,
  side: THREE.DoubleSide,
});

/* 风的全套 uniform 共用同一份对象引用，草、树、叶和深度阴影保持完全同步。 */
const windUniforms = {
  uWindTime: { value: 0 },
  uWindDir: {
    value: new THREE.Vector3(
      Math.cos(TUNING.windDirection),
      0,
      Math.sin(TUNING.windDirection),
    ),
  },
  uWindStrength: { value: TUNING.windStrength * (reduceMotion ? 0.35 : 1) },
  uWindGustFreq: { value: TAU / TUNING.windGustPeriod },
  uWindFlutterFreq: { value: TAU / TUNING.windFlutterPeriod },
  uGrassLodNear: { value: TUNING.grassLodNear },
  uGrassLodFar: { value: TUNING.grassLodFar },
};

const WIND_UNIFORMS_GLSL = [
  'uniform float uWindTime;',
  'uniform vec3 uWindDir;',
  'uniform float uWindStrength;',
  'uniform float uWindGustFreq;',
  'uniform float uWindFlutterFreq;',
].join('\n');

const WIND_AXES_GLSL = [
  '#ifdef USE_INSTANCING',
  '  vec3 wWind = normalize(uWindDir);',
  '  vec3 wNormal = normalize(instanceMatrix[1].xyz);',
  '  vec3 wAxisX = normalize(instanceMatrix[0].xyz);',
  '  vec3 wAxisZ = normalize(instanceMatrix[2].xyz);',
  '  float wSpatial = dot(instanceMatrix[3].xyz, wWind) * 1.8;',
  '  float wScaleX = max(0.00001, length(instanceMatrix[0].xyz));',
  '  float wScaleZ = max(0.00001, length(instanceMatrix[2].xyz));',
].join('\n');

const WIND_APPLY_GLSL = [
  '  transformed.x += dot(wDir, wAxisX) * wAmount / wScaleX;',
  '  transformed.z += dot(wDir, wAxisZ) * wAmount / wScaleZ;',
  '#endif',
].join('\n');

function installWind(material, kind, isDepth = false) {
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, windUniforms);
    let decls = WIND_UNIFORMS_GLSL;
    let body = WIND_AXES_GLSL;

    if (kind === 'grass') {
      decls += [
        '\nuniform float uGrassLodNear;',
        'uniform float uGrassLodFar;',
        'attribute float aWindPhase;',
        'attribute float aLodRank;',
      ].join('\n');
      body += [
        '\n  vec3 wDir = wWind - wNormal * dot(wWind, wNormal);',
        '  float wDirLen = length(wDir);',
        '  wDir = wDirLen > 0.00001 ? wDir / wDirLen : vec3(0.0);',
        '  float wGust = sin(uWindTime * uWindGustFreq - wSpatial + aWindPhase);',
        '  float wFlutter = sin(uWindTime * uWindFlutterFreq + wSpatial * 2.7 + aWindPhase * 1.7);',
        '  float wTip = pow(clamp(position.y, 0.0, 1.0), 1.45);',
        '  float wHeight = length(instanceMatrix[1].xyz);',
        '  float wAmount = uWindStrength * wHeight * wTip * (wGust * 0.22 + wFlutter * 0.055);',
        '  vec3 wWorldCenter = (modelMatrix * vec4(instanceMatrix[3].xyz, 1.0)).xyz;',
        '  float wDistance = distance(wWorldCenter, cameraPosition);',
        '  float wLod = 1.0 - smoothstep(uGrassLodNear, uGrassLodFar, wDistance);',
        '  float wPresence = smoothstep(aLodRank - 0.11, aLodRank + 0.11, wLod);',
        '  transformed *= wPresence;',
        '  wAmount *= wPresence;',
        WIND_APPLY_GLSL,
      ].join('\n');
    } else if (kind === 'trunk') {
      decls += '\nattribute float aTreePhase;\nattribute float aWindTreeAmp;';
      body += [
        '\n  vec3 wDir = wWind - wNormal * dot(wWind, wNormal);',
        '  float wDirLen = length(wDir);',
        '  wDir = wDirLen > 0.00001 ? wDir / wDirLen : vec3(0.0);',
        '  float wGust = sin(uWindTime * (uWindGustFreq * 0.68) - wSpatial * 0.6 + aTreePhase);',
        '  float wHeight = pow(clamp(position.y + 0.5, 0.0, 1.0), 1.6);',
        '  float wAmount = uWindStrength * aWindTreeAmp * wHeight * wGust;',
        WIND_APPLY_GLSL,
      ].join('\n');
    } else if (kind === 'crown') {
      decls += [
        '\nattribute float aTreePhase;',
        'attribute float aClusterPhase;',
        'attribute float aWindTreeAmp;',
        'attribute float aWindClusterAmp;',
      ].join('\n');
      body += [
        '\n  vec3 wDir = wWind;',
        '  float wTreeGust = sin(uWindTime * (uWindGustFreq * 0.68) - wSpatial * 0.6 + aTreePhase);',
        '  float wClusterGust = sin(uWindTime * (uWindGustFreq * 0.86) - wSpatial * 1.5 + aClusterPhase);',
        '  float wAmount = uWindStrength * (aWindTreeAmp * wTreeGust + aWindClusterAmp * wClusterGust);',
        WIND_APPLY_GLSL,
      ].join('\n');
    } else if (kind === 'leaf') {
      decls += [
        '\nattribute float aTreePhase;',
        'attribute float aClusterPhase;',
        'attribute float aWindPhase;',
        'attribute float aWindTreeAmp;',
        'attribute float aWindClusterAmp;',
        'attribute float aWindFlutterAmp;',
      ].join('\n');
      body += [
        '\n  vec3 wDir = wWind;',
        '  float wTreeGust = sin(uWindTime * (uWindGustFreq * 0.68) - wSpatial * 0.6 + aTreePhase);',
        '  float wClusterGust = sin(uWindTime * (uWindGustFreq * 0.86) - wSpatial * 1.5 + aClusterPhase);',
        '  float wFlutter = sin(uWindTime * uWindFlutterFreq + wSpatial * 3.2 + aWindPhase * 1.6);',
        '  float wAmount = uWindStrength * (aWindTreeAmp * wTreeGust + aWindClusterAmp * wClusterGust + aWindFlutterAmp * wFlutter);',
        '  float wTwist = sin(uWindTime * uWindFlutterFreq * 1.08 + aWindPhase * 2.1 + wSpatial * 1.7) * 0.28 * uWindStrength;',
        '  float wTwistC = cos(wTwist);',
        '  float wTwistS = sin(wTwist);',
        '  transformed.xz = mat2(wTwistC, wTwistS, -wTwistS, wTwistC) * transformed.xz;',
        WIND_APPLY_GLSL,
        '  float wLeafKeep = smoothstep(0.0, 0.06, uLeafPresence - fract(aWindPhase / 6.2831853));',
        '  transformed *= wLeafKeep;',
      ].join('\n');
    }

    const hasSeasonSnow =
      !isDepth && (kind === 'trunk' || kind === 'crown' || kind === 'leaf');
    if (kind === 'leaf') {
      decls += '\nuniform float uLeafPresence;';
    }
    if (hasSeasonSnow) {
      decls += '\nvarying float vSeasonTop;';
      body += `\n${SEASON_TOP_GLSL}`;
    }

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${decls}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${body}`);
    if (kind === 'leaf') shader.uniforms.uLeafPresence = seasonUniforms.uLeafPresence;
    if (hasSeasonSnow) {
      const snowStrength = kind === 'crown' ? 0.95 : kind === 'leaf' ? 0.86 : 0.22;
      shader.uniforms.uSnowCover = seasonUniforms.uSnowCover;
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\nuniform float uSnowCover;\nvarying float vSeasonTop;',
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>\n${seasonSnowFragment(snowStrength)}`,
        );
    }
  };
  material.customProgramCacheKey = () =>
    `planet-wind-${kind}-${isDepth ? 'depth' : 'surface'}-v2`;
  material.needsUpdate = true;
  return material;
}

function makeWindDepthMaterial(kind, side = THREE.FrontSide) {
  return installWind(
    new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side }),
    kind,
    true,
  );
}

const ROUND_GREENS = ['#4f9e59', '#5ba75b', '#69b25d', '#78bd61', '#84c566', '#549f64'];
const ROUND_SUN = ['#a9c964', '#b8cf69', '#c5d36e', '#9fc35d'];
const ROUND_GOLD = ['#e3a94e', '#e8b65b', '#db9d48', '#efc26c'];
const ROUND_BLUSH = ['#e6a39e', '#efb2a9', '#e99490', '#efbfb2'];
const PINE_GREENS = ['#2f7f67', '#388a70', '#419676', '#2e7670', '#469378'];
const SLENDER_GREENS = ['#5ba866', '#68b26c', '#77bc72', '#5ea882', '#86c57b'];
const TRUNK_BROWNS = ['#815736', '#8d603d', '#966943', '#785035', '#a07149'];

function pickPalette(list) {
  return new THREE.Color(list[Math.floor(rng() * list.length)]);
}

function tintVariation(color) {
  color.lerp(pickPalette(TRUNK_BROWNS), 0.15 + 0.3 * rng());
  color.multiplyScalar(0.94 + 0.12 * rng());
  return color;
}

function pickCrownColor(type, dryness = 0) {
  let list;
  if (type === 'pine') {
    if (dryness > 0.42) list = rng() < 0.55 ? ROUND_SUN : PINE_GREENS;
    else list = rng() < 0.1 ? ROUND_SUN : PINE_GREENS;
  } else if (type === 'slender') {
    if (dryness > 0.42) {
      const roll = rng();
      list = roll < 0.48 ? ROUND_GOLD : roll < 0.86 ? ROUND_SUN : ROUND_GREENS;
    } else {
      list = rng() < 0.2 ? ROUND_SUN : SLENDER_GREENS;
    }
  } else {
    const roll = rng();
    if (dryness > 0.42) {
      if (roll < 0.34) list = ROUND_GREENS;
      else if (roll < 0.68) list = ROUND_SUN;
      else if (roll < 0.92) list = ROUND_GOLD;
      else list = ROUND_BLUSH;
    } else {
      if (roll < 0.61) list = ROUND_GREENS;
      else if (roll < 0.77) list = ROUND_SUN;
      else if (roll < 0.89) list = ROUND_GOLD;
      else list = ROUND_BLUSH;
    }
  }
  const color = pickPalette(list);
  color.lerp(pickPalette(list), 0.2 + 0.5 * rng());
  color.multiplyScalar(0.94 + 0.12 * rng());
  return color;
}

const treeBatches = {
  trunks: [],
  clusters: [],
  leaves: [],
};
const treeInfo = { round: 0, pine: 0, slender: 0, total: 0 };
const treeSamples = [];
// 每棵树在三个 InstancedMesh 里的实例下标区间，用于聚焦时临时隐藏遮挡视线的树。
const treeRanges = [];

function randomUnitDirection(source = rng) {
  const y = 1 - 2 * source();
  const phi = source() * TAU;
  const ring = Math.sqrt(Math.max(0, 1 - y * y));
  return new THREE.Vector3(ring * Math.cos(phi), y, ring * Math.sin(phi));
}

/**
 * 一簇球状叶冠：自身是全树摆动的跟随者 + 带独立相位的叶簇摆动。
 * 附近另外散布 3 个左右的独立小叶片，叶片只做小幅高频颤动和扭转。
 */
function addCrownCluster(
  anchor,
  orientation,
  localCenter,
  radius,
  color,
  treePhase,
  treeSwayTip,
  treeTop,
) {
  const center = localCenter.clone().applyQuaternion(orientation).add(anchor);
  const rotation = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(rng() * TAU, rng() * TAU, rng() * TAU),
  );
  const scale = new THREE.Vector3(
    radius * randRange(0.84, 1.13),
    radius * randRange(0.86, 1.15),
    radius * randRange(0.84, 1.13),
  );
  const heightFraction = clamp(localCenter.y / Math.max(0.001, treeTop), 0, 1);
  const treeAmp =
    treeSwayTip * Math.pow(heightFraction, 1.5) * randRange(0.88, 1.1);
  const clusterAmp = 0.0061 * (treeSwayTip / 0.012) * randRange(0.72, 1.2);
  const clusterPhase = rng() * TAU;
  const clusterColor = color.clone().multiplyScalar(randRange(0.86, 1.08));
  treeBatches.clusters.push({
    matrix: new THREE.Matrix4().compose(center, rotation, scale),
    color: clusterColor,
    treePhase,
    clusterPhase,
    treeAmp,
    clusterAmp,
  });

  const leafCount = Math.max(0, Math.floor(TUNING.leafCardsPerCluster));
  for (let i = 0; i < leafCount; i++) {
    const dir = randomUnitDirection();
    const localOffset = new THREE.Vector3(
      dir.x * scale.x,
      dir.y * scale.y,
      dir.z * scale.z,
    ).applyQuaternion(rotation);
    const leafPosition = center
      .clone()
      .addScaledVector(localOffset, randRange(0.97, 1.08));
    const leafNormal = dir.clone().applyQuaternion(rotation).normalize();
    const leafQuat = new THREE.Quaternion()
      .setFromUnitVectors(UP, leafNormal)
      .multiply(new THREE.Quaternion().setFromAxisAngle(UP, rng() * TAU));
    leafQuat.multiply(
      new THREE.Quaternion().setFromAxisAngle(X_AXIS, (rng() - 0.5) * 0.55),
    );
    const leafSize = radius * randRange(0.48, 0.72);
    const leafScale = new THREE.Vector3(
      leafSize * randRange(0.72, 0.98),
      1,
      leafSize * randRange(0.92, 1.25),
    );
    treeBatches.leaves.push({
      matrix: new THREE.Matrix4().compose(leafPosition, leafQuat, leafScale),
      color: clusterColor.clone().multiplyScalar(randRange(0.86, 1.08)),
      treePhase,
      clusterPhase,
      windPhase: rng() * TAU,
      treeAmp,
      clusterAmp,
      flutterAmp: radius * randRange(0.055, 0.085),
    });
  }
}

// 建筑底座 / 地基裙边范围内不长草也不长树，保证底部干净。
const landmarkClearZones = getLandmarkClearZones(0.18);
function inLandmarkClearZone(x, y, z) {
  for (let i = 0; i < landmarkClearZones.length; i += 1) {
    const zone = landmarkClearZones[i];
    if (x * zone.direction.x + y * zone.direction.y + z * zone.direction.z > zone.cos) {
      return true;
    }
  }
  return false;
}

// 地基裙边比清草区更宽，花和砾石要避开更大一圈，避免长在/浮在裙边上。
const landmarkDecorZones = getLandmarkClearZones(0.3);
function inLandmarkDecorZone(x, y, z) {
  for (let i = 0; i < landmarkDecorZones.length; i += 1) {
    const zone = landmarkDecorZones[i];
    if (x * zone.direction.x + y * zone.direction.y + z * zone.direction.z > zone.cos) {
      return true;
    }
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* 草地石砖小径：少量点缀，不铺满星球                                    */
/* ------------------------------------------------------------------ */

const stonePathRng = createRng(0x570ae12);
const STONE_PATH_ROW_DEPTH = 0.052; // 每排砖沿路径占用的长度（星球本地单位）
const STONE_PATH_GAP = 0.0055; // 砖缝宽度，透出下面深色垫层
const STONE_PATH_BRICK_HEIGHT = 0.0085;
const STONE_PATH_BASE_LIFT = 0.0022;

const _pathTmpA = new THREE.Vector3();
const _pathTmpB = new THREE.Vector3();
const _pathTmpC = new THREE.Vector3();
const _pathTmpD = new THREE.Vector3();

function terrainNormalAtDirection(dir, out = new THREE.Vector3()) {
  const helper = Math.abs(dir.y) < 0.92 ? UP : X_AXIS;
  _pathTmpA.crossVectors(dir, helper).normalize();
  _pathTmpB.crossVectors(dir, _pathTmpA).normalize();
  const eps = 0.006;
  const h0 = terrainHeightAt(dir);
  const h1 = terrainHeightAt(_pathTmpC.copy(dir).addScaledVector(_pathTmpA, eps).normalize());
  const h2 = terrainHeightAt(_pathTmpD.copy(dir).addScaledVector(_pathTmpB, eps).normalize());
  const scale = 1 / (eps * (PLANET_RADIUS + h0));
  out.copy(dir)
    .addScaledVector(_pathTmpA, -(h1 - h0) * scale)
    .addScaledVector(_pathTmpB, -(h2 - h0) * scale)
    .normalize();
  return out;
}

function makeStonePathEdge(startDir, endDir, bend, phase) {
  // 连接两个球面节点的石径：沿大圆走，再叠加一层缓慢的 S 形侧向弯曲，
  // 首尾严格落在节点上，因此多段石径可以真正接成一张连续路网。
  const a = startDir.clone().normalize();
  const b = endDir.clone().normalize();
  const omega = Math.acos(clamp(a.dot(b), -1, 1));
  const axis = new THREE.Vector3().crossVectors(a, b);
  if (axis.lengthSq() < 1e-10) axis.set(0, 1, 0);
  else axis.normalize();
  // 沿大圆前进的切向量：axis × a（不是 axis 本身），保证 t=1 时精确落到 b。
  const along = new THREE.Vector3().crossVectors(axis, a).normalize();
  const length = Math.max(0.14, omega * PLANET_RADIUS);
  const count = Math.max(6, Math.ceil(length / 0.014));
  const dirs = [];
  for (let i = 0; i <= count; i += 1) {
    const t = i / count;
    const base = a
      .clone()
      .multiplyScalar(Math.cos(omega * t))
      .addScaledVector(along, Math.sin(omega * t))
      .normalize();
    const envelope = Math.sin(Math.PI * t);
    const lateral =
      bend * envelope +
      bend * 0.42 * envelope * Math.sin(2 * Math.PI * t + phase);
    const dir = base
      .multiplyScalar(Math.cos(lateral))
      .addScaledVector(axis, Math.sin(lateral))
      .normalize();
    dirs.push(dir);
  }
  const points = [];
  for (let i = 0; i <= count; i += 1) {
    const prev = dirs[Math.max(0, i - 1)];
    const next = dirs[Math.min(count, i + 1)];
    const forward = next.clone().sub(prev);
    forward.addScaledVector(dirs[i], -forward.dot(dirs[i]));
    if (forward.lengthSq() < 1e-10) forward.copy(b).addScaledVector(dirs[i], -b.dot(dirs[i]));
    forward.normalize();
    points.push({ dir: dirs[i].clone(), forward });
  }
  return { points, step: length / count, length };
}

function stonePathPoseAt(centerline, s) {
  const raw = clamp(s / centerline.step, 0, centerline.points.length - 1);
  const i0 = Math.floor(raw);
  const i1 = Math.min(centerline.points.length - 1, i0 + 1);
  const k = raw - i0;
  const a = centerline.points[i0];
  const b = centerline.points[i1];
  const dir = a.dir.clone().lerp(b.dir, k).normalize();
  const forward = a.forward.clone().lerp(b.forward, k);
  forward.addScaledVector(dir, -forward.dot(dir)).normalize();
  return { dir, forward };
}

function isStonePathGrassSpot(dir, width) {
  const halfAngle = (width * 0.5) / PLANET_RADIUS;
  const river = nearestRiver(riverField, dir.x, dir.y, dir.z);
  if (river.angle < river.halfWidth + halfAngle + 0.05) return false;
  if (inLandmarkDecorZone(dir.x, dir.y, dir.z)) return false;
  // 不压到人物出生点。
  if (dir.dot(CHARACTER_START_DIRECTION) > Math.cos(0.155)) return false;
  const dryness = desertMask(desertField, dir.x, dir.y, dir.z, 0.05);
  if (dryness > 0.14) return false;
  return true;
}

// 一条连贯的草地石径网络：主干绕着博物馆与扎尕那之间的空地一路蜿蜒，
// 在 D、E 两个节点分出两条短支路，所有石径共享节点，视觉上连成一片。
const STONE_PATH_JUNCTION_TRIM = 0.05;
const STONE_PATH_NODE_SPECS = {
  A: [-0.55, -0.73, 0.41],
  B: [-0.39, -0.92, 0.03],
  C: [0.0, -0.88, 0.47],
  D: [0.27, -0.78, 0.56],
  E: [0.55, -0.55, 0.63],
  F: [0.62, -0.20, 0.76],
  G: [0.68, 0.23, 0.70],
  H: [0.44, 0.22, 0.87],
  S: [0.05, -0.60, 0.80],
  I: [0.82, -0.40, 0.41],
};
const STONE_PATH_EDGE_SPECS = [
  { from: 'A', to: 'B', width: 0.175, bend: 0.034, phase: 0.3 },
  { from: 'B', to: 'C', width: 0.18, bend: -0.042, phase: 1.4 },
  { from: 'C', to: 'D', width: 0.175, bend: 0.032, phase: 2.7 },
  { from: 'D', to: 'E', width: 0.18, bend: -0.036, phase: 0.8 },
  { from: 'E', to: 'F', width: 0.175, bend: 0.04, phase: 3.2 },
  { from: 'F', to: 'G', width: 0.18, bend: -0.034, phase: 1.9 },
  { from: 'G', to: 'H', width: 0.17, bend: 0.03, phase: 4.4 },
  { from: 'D', to: 'S', width: 0.165, bend: -0.035, phase: 2.1 },
  { from: 'E', to: 'I', width: 0.165, bend: 0.038, phase: 5.0 },
];

function stonePathEdgeIsValid(centerline, width) {
  // isStonePathGrassSpot 已经按整条路宽 + 两侧留白做过判定，这里沿中心线加密复核即可。
  for (let k = 0; k <= 16; k += 1) {
    const pose = stonePathPoseAt(centerline, (centerline.length * k) / 16);
    if (!isStonePathGrassSpot(pose.dir, width)) return false;
  }
  return true;
}

function planStonePaths() {
  const nodeDirs = {};
  const degree = {};
  for (const [name, coords] of Object.entries(STONE_PATH_NODE_SPECS)) {
    nodeDirs[name] = new THREE.Vector3(...coords).normalize();
    degree[name] = 0;
  }
  for (const spec of STONE_PATH_EDGE_SPECS) {
    degree[spec.from] += 1;
    degree[spec.to] += 1;
  }
  const paths = [];
  for (const spec of STONE_PATH_EDGE_SPECS) {
    let chosen = null;
    for (const bend of [spec.bend, -spec.bend * 0.65, spec.bend * 0.35, 0]) {
      const centerline = makeStonePathEdge(
        nodeDirs[spec.from],
        nodeDirs[spec.to],
        bend,
        spec.phase,
      );
      if (stonePathEdgeIsValid(centerline, spec.width)) {
        chosen = { centerline, bend };
        break;
      }
    }
    if (!chosen) {
      console.warn(`石砖小径连接段 ${spec.from}-${spec.to} 选位失败，已跳过`);
      continue;
    }
    const { centerline, bend } = chosen;
    const trimStart = degree[spec.from] > 1 ? STONE_PATH_JUNCTION_TRIM : 0;
    const trimEnd = degree[spec.to] > 1 ? STONE_PATH_JUNCTION_TRIM : 0;
    const corridor = [];
    const corridorStep = 0.024;
    for (let sd = 0; sd <= centerline.length + 1e-4; sd += corridorStep) {
      corridor.push(stonePathPoseAt(centerline, Math.min(centerline.length, sd)).dir.clone());
    }
    paths.push({
      index: paths.length,
      length: centerline.length,
      width: spec.width,
      halfAngle: (spec.width * 0.5) / PLANET_RADIUS,
      bend,
      phase: spec.phase,
      centerline,
      corridor,
      startDir: nodeDirs[spec.from].clone(),
      midDir: stonePathPoseAt(centerline, centerline.length * 0.5).dir,
      endDir: nodeDirs[spec.to].clone(),
      trimStart,
      trimEnd,
    });
  }

  const junctions = [];
  for (const [name, dir] of Object.entries(nodeDirs)) {
    if (degree[name] < 2) continue;
    let maxWidth = 0;
    for (const path of paths) {
      if (path.startDir.distanceTo(dir) < 1e-4 || path.endDir.distanceTo(dir) < 1e-4) {
        maxWidth = Math.max(maxWidth, path.width);
      }
    }
    if (maxWidth > 0) junctions.push({ name, dir: dir.clone(), width: maxWidth });
  }
  return { paths, junctions };
}

const { paths: stonePaths, junctions: stonePathJunctions } = planStonePaths();


function inStonePathCorridor(x, y, z, extraAngle = 0) {
  for (let p = 0; p < stonePaths.length; p += 1) {
    const path = stonePaths[p];
    const cosLimit = Math.cos(path.halfAngle + extraAngle);
    for (let i = 0; i < path.corridor.length; i += 1) {
      const dir = path.corridor[i];
      if (dir.x * x + dir.y * y + dir.z * z > cosLimit) return true;
    }
  }
  return false;
}

// 大石块占地范围：树和花要避开，避免树干/花茎从石头里穿出来。
function inStoneBoulderZone(x, y, z, extraAngle = 0) {
  for (let i = 0; i < STONE_PATH_BOULDERS.length; i += 1) {
    const boulder = STONE_PATH_BOULDERS[i];
    const cosLimit = Math.cos(boulder.radiusAngle + extraAngle);
    if (
      boulder.dir.x * x + boulder.dir.y * y + boulder.dir.z * z >
      cosLimit
    ) {
      return true;
    }
  }
  return false;
}

/* ---- 石砖、垫层、路边碎石与落叶 ---- */

const stonePathBrickItems = [];
const stonePathEdgeItems = [];
const stonePathLeafItems = [];
const stonePathBoulderItems = [];
const STONE_PATH_BRICKS = [];
const STONE_PATH_BOULDERS = [];
const STONE_PATH_ROW_COUNTS = new Map();

function createStoneBrickGeometry() {
  // 低面数倒角砖：底部略宽、顶部收窄，像参考图里手工铺的浅色石砖。
  const positions = [];
  const pushQuad = (a, b, c, d) => {
    positions.push(...a, ...b, ...c, ...a, ...c, ...d);
  };
  const bottom = 0.5;
  const shoulder = 0.5;
  const top = 0.43;
  const yShoulder = 0.72;
  // 侧面（底 -> 肩 -> 顶斜边）
  const corners = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ];
  for (let i = 0; i < 4; i += 1) {
    const [ax, az] = corners[i];
    const [bx, bz] = corners[(i + 1) % 4];
    const p0a = [ax * bottom, 0, az * bottom];
    const p0b = [bx * bottom, 0, bz * bottom];
    const p1a = [ax * shoulder, yShoulder, az * shoulder];
    const p1b = [bx * shoulder, yShoulder, bz * shoulder];
    const p2a = [ax * top, 1, az * top];
    const p2b = [bx * top, 1, bz * top];
    // 绕序保证外法线朝外（XZ 平面逆时针顺序在俯视下朝上，侧面需反向）
    pushQuad(p0b, p0a, p1a, p1b);
    pushQuad(p1b, p1a, p2a, p2b);
  }
  // 顶面
  pushQuad(
    [-top, 1, top],
    [top, 1, top],
    [top, 1, -top],
    [-top, 1, -top],
  );
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  return geometry;
}

function createFallenLeafGeometry() {
  const positions = new Float32Array([
    0, 0.03, 1.0,
    0.62, 0.08, 0,
    0, 0.01, -0.95,
    0, 0.03, 1.0,
    0, 0.01, -0.95,
    -0.62, 0.08, 0,
  ]);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  return geometry;
}

const stonePathBrickPalette = [
  '#f5e6c8',
  '#efdcb8',
  '#e9d4ae',
  '#f7ead0',
  '#ecd8b3',
  '#e5cda4',
  '#f2e0bd',
].map((hex) => new THREE.Color(hex));
const stonePathBaseColor = new THREE.Color('#b8956a');
const stonePathEdgePalette = ['#ece7e9', '#e2dde3', '#d7d1da', '#f3eff0', '#d0cad4'].map(
  (hex) => new THREE.Color(hex),
);
const stonePathBoulderPalette = ['#dfd9e4', '#d4cedb', '#e8e3eb', '#cbc5d6', '#d9d2dd'].map(
  (hex) => new THREE.Color(hex),
);
const stonePathLeafPalette = ['#c65a37', '#d68633', '#b9472c', '#e0a23e'].map((hex) =>
  new THREE.Color(hex),
);

function buildStonePathMeshes() {
  if (!stonePaths.length) return;
  // 1) 垫层：一条贴合地形的深色土/砖缝带，砖块之间与缺砖处露出暖棕色。
  const basePositions = [];
  const baseColors = [];
  const baseIndices = [];
  for (const path of stonePaths) {
    const stepLen = path.centerline.step;
    const firstIndex = Math.ceil((path.trimStart || 0) / stepLen);
    const lastIndex = Math.min(
      path.centerline.points.length - 1,
      Math.floor((path.length - (path.trimEnd || 0)) / stepLen),
    );
    const rows = lastIndex - firstIndex + 1;
    if (rows < 2) continue;
    const baseHalf = path.width * 0.41;
    const startVertex = basePositions.length / 3;
    for (let i = 0; i < rows; i += 1) {
      const point = path.centerline.points[firstIndex + i];
      const along = stepLen * (firstIndex + i);
      const wobble = 1 + 0.04 * Math.sin(along * 7.4 + path.phase * 2.1);
      const halfWidth = baseHalf * wobble;
      for (let col = 0; col < 3; col += 1) {
        const lateral = (col / 2 - 0.5) * 2 * halfWidth;
        const angle = lateral / PLANET_RADIUS;
        // 沿横向基向量（normal × forward）在球面上偏移。
        const side = _pathTmpA.crossVectors(point.dir, point.forward).normalize();
        const dir = point.dir
          .clone()
          .multiplyScalar(Math.cos(Math.abs(angle)))
          .addScaledVector(side, Math.sign(angle) * Math.sin(Math.abs(angle)))
          .normalize();
        const height = terrainHeightAt(dir);
        basePositions.push(
          dir.x * (PLANET_RADIUS + height + STONE_PATH_BASE_LIFT),
          dir.y * (PLANET_RADIUS + height + STONE_PATH_BASE_LIFT),
          dir.z * (PLANET_RADIUS + height + STONE_PATH_BASE_LIFT),
        );
        const shade = 0.9 + 0.16 * stonePathRng() + 0.04 * Math.sin(along * 9.3 + col);
        baseColors.push(
          stonePathBaseColor.r * shade,
          stonePathBaseColor.g * shade,
          stonePathBaseColor.b * shade,
        );
      }
    }
    for (let i = 0; i < rows - 1; i += 1) {
      for (let col = 0; col < 2; col += 1) {
        const a = startVertex + i * 3 + col;
        const b = a + 1;
        const c = a + 3;
        const d = c + 1;
        baseIndices.push(a, c, b, b, c, d);
      }
    }
  }
  const baseGeometry = new THREE.BufferGeometry();
  baseGeometry.setAttribute('position', new THREE.Float32BufferAttribute(basePositions, 3));
  baseGeometry.setAttribute('color', new THREE.Float32BufferAttribute(baseColors, 3));
  baseGeometry.setIndex(baseIndices);
  baseGeometry.computeVertexNormals();
  const baseMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.96,
    metalness: 0,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  installSeasonSnow(baseMaterial, 0.9);
  const baseMesh = new THREE.Mesh(baseGeometry, baseMaterial);
  baseMesh.name = 'stone-path-base';
  baseMesh.receiveShadow = true;
  baseMesh.castShadow = false;
  baseMesh.frustumCulled = false;
  planetRoot.add(baseMesh);

  // 2) 石砖：按排错缝铺设（偶排 2 块、奇排 3 块），边缘随机缺砖/收窄。
  for (const path of stonePaths) {
    const trimStart = path.trimStart || 0;
    const trimEnd = path.trimEnd || 0;
    const buildLength = Math.max(0.1, path.length - trimStart - trimEnd);
    const rows = Math.max(2, Math.floor((buildLength - 0.028) / STONE_PATH_ROW_DEPTH));
    STONE_PATH_ROW_COUNTS.set(path.index, rows);
    const spacing = (buildLength - 0.028) / rows;
    const brickDepthBase = spacing - STONE_PATH_GAP;
    for (let r = 0; r < rows; r += 1) {
      const s = trimStart + 0.014 + (r + 0.5) * spacing;
      const pose = stonePathPoseAt(path.centerline, s);
      const normal = terrainNormalAtDirection(pose.dir, new THREE.Vector3());
      const forward = pose.forward
        .clone()
        .addScaledVector(normal, -pose.forward.dot(normal))
        .normalize();
      const across = new THREE.Vector3().crossVectors(normal, forward).normalize();
      const edgeDist = Math.min(r, rows - 1 - r);
      const taper = edgeDist === 0 ? 0.62 : edgeDist === 1 ? 0.86 : 0.94 + stonePathRng() * 0.08;
      const rowWidth = path.width * taper * (0.92 + stonePathRng() * 0.1);
      const rowShift =
        Math.sin(r * 1.31 + path.phase * 3.1) * 0.011 + (stonePathRng() - 0.5) * 0.007;
      const odd = r % 2 === 1;
      const fractions = odd ? [0.27, 0.46, 0.27] : [0.5, 0.5];
      const gapTotal = STONE_PATH_GAP * (fractions.length - 1);
      const usable = Math.max(0.04, rowWidth - gapTotal);
      let cursor = -rowWidth / 2;
      for (let c = 0; c < fractions.length; c += 1) {
        const slot = usable * fractions[c];
        const centerOffset = cursor + slot * 0.5 + rowShift + (stonePathRng() - 0.5) * 0.005;
        cursor += slot + STONE_PATH_GAP;
        const outer = c === 0 || c === fractions.length - 1;
        const missingChance = edgeDist === 0 ? 0.36 : edgeDist === 1 ? 0.16 : 0.06;
        if (outer && rows > 4 && r > 0 && r < rows - 1 && stonePathRng() < missingChance) {
          continue;
        }
        const angle = centerOffset / PLANET_RADIUS;
        const brickDir = pose.dir
          .clone()
          .multiplyScalar(Math.cos(angle))
          .addScaledVector(across, Math.sin(angle))
          .normalize();
        const brickNormal = terrainNormalAtDirection(brickDir, new THREE.Vector3());
        const brickForward = forward
          .clone()
          .addScaledVector(brickNormal, -forward.dot(brickNormal))
          .normalize();
        brickForward.applyAxisAngle(brickNormal, (stonePathRng() - 0.5) * 0.09).normalize();
        const brickAcross = new THREE.Vector3()
          .crossVectors(brickNormal, brickForward)
          .normalize();
        const quat = new THREE.Quaternion().setFromRotationMatrix(
          new THREE.Matrix4().makeBasis(brickAcross, brickNormal, brickForward),
        );
        const width = slot * (0.94 + stonePathRng() * 0.09);
        const depth = brickDepthBase * (0.93 + stonePathRng() * 0.11);
        const height = STONE_PATH_BRICK_HEIGHT * (0.85 + stonePathRng() * 0.28);
        const ground = terrainHeightAt(brickDir);
        const lift = STONE_PATH_BASE_LIFT + 0.002;
        const pos = brickDir
          .clone()
          .multiplyScalar(PLANET_RADIUS + ground + lift + height * 0.5);
        const matrix = new THREE.Matrix4().compose(
          pos,
          quat,
          new THREE.Vector3(width, height, depth),
        );
        const baseColor =
          stonePathBrickPalette[Math.floor(stonePathRng() * stonePathBrickPalette.length)];
        const tint = baseColor.clone().multiplyScalar(0.92 + stonePathRng() * 0.14);
        stonePathBrickItems.push({ matrix, color: tint });
        STONE_PATH_BRICKS.push({ pathIndex: path.index, dir: brickDir, ground, height });
      }
    }

    // 3) 路边浅色小石块：成簇或单颗散在石路两侧，参考图里草坡上的白灰色碎石。
    let sd = (path.trimStart || 0) + 0.045 + stonePathRng() * 0.04;
    let sideToggle = stonePathRng() < 0.5 ? -1 : 1;
    const edgeEnd = path.length - (path.trimEnd || 0) - 0.03;
    while (sd < edgeEnd) {
      const pose = stonePathPoseAt(path.centerline, sd);
      const normal = terrainNormalAtDirection(pose.dir, _pathTmpA);
      const forward = pose.forward
        .clone()
        .addScaledVector(normal, -pose.forward.dot(normal))
        .normalize();
      const across = new THREE.Vector3().crossVectors(normal, forward).normalize();
      const side = sideToggle;
      sideToggle *= -1;
      if (stonePathRng() < 0.1) {
        sd += 0.075 + stonePathRng() * 0.08;
        continue;
      }
      const cluster = stonePathRng() < 0.48 ? 2 : 1;
      for (let c = 0; c < cluster; c += 1) {
        const offset = path.width * 0.5 + 0.009 + stonePathRng() * 0.024 + c * 0.016;
        const angle = (side * offset) / PLANET_RADIUS;
        let edgeDir = pose.dir
          .clone()
          .multiplyScalar(Math.cos(Math.abs(angle)))
          .addScaledVector(across, Math.sign(angle) * Math.sin(Math.abs(angle)))
          .normalize();
        // 每簇里的小石头略带前后错位，避免排成一条直线。
        edgeDir
          .applyAxisAngle(across, ((stonePathRng() - 0.5) * 0.02) / PLANET_RADIUS)
          .applyAxisAngle(forward, ((stonePathRng() - 0.5) * 0.016) / PLANET_RADIUS)
          .normalize();
        if (!isStonePathGrassSpot(edgeDir, 0.06)) continue;
        const big = c === 0 && stonePathRng() < 0.15;
        const size = big
          ? 0.018 + stonePathRng() * 0.008
          : 0.0085 + stonePathRng() * (c === 0 ? 0.01 : 0.007);
        const edgeNormal = terrainNormalAtDirection(edgeDir, new THREE.Vector3());
        const quat = new THREE.Quaternion().setFromRotationMatrix(
          new THREE.Matrix4().makeBasis(
            new THREE.Vector3().crossVectors(edgeNormal, forward).normalize(),
            edgeNormal,
            forward,
          ),
        );
        quat.multiply(new THREE.Quaternion().setFromAxisAngle(UP, stonePathRng() * TAU));
        quat.multiply(
          new THREE.Quaternion().setFromAxisAngle(X_AXIS, (stonePathRng() - 0.5) * 0.5),
        );
        const ground = terrainHeightAt(edgeDir);
        const pos = edgeDir
          .clone()
          .multiplyScalar(PLANET_RADIUS + ground + size * (0.22 + stonePathRng() * 0.24));
        const matrix = new THREE.Matrix4().compose(
          pos,
          quat,
          new THREE.Vector3(
            size * (0.95 + stonePathRng() * 0.5),
            size * (0.55 + stonePathRng() * 0.38),
            size * (0.82 + stonePathRng() * 0.42),
          ),
        );
        const color =
          stonePathEdgePalette[Math.floor(stonePathRng() * stonePathEdgePalette.length)]
            .clone()
            .multiplyScalar(0.92 + stonePathRng() * 0.12);
        stonePathEdgeItems.push({ matrix, color });
      }
      sd += 0.075 + stonePathRng() * 0.075;
    }
  }

  // 2b) 路网节点：铺一块略宽的圆形石板小广场，把交汇的石径自然接在一起。
  const padPositions = [];
  const padColors = [];
  const padIndices = [];
  const PAD_SEGMENTS = 16;
  for (const junction of stonePathJunctions) {
    const centerDir = junction.dir;
    const padRadius = junction.width * 0.53;
    const helper = Math.abs(centerDir.y) < 0.92 ? UP : X_AXIS;
    const tA = new THREE.Vector3().crossVectors(centerDir, helper).normalize();
    const tB = new THREE.Vector3().crossVectors(centerDir, tA).normalize();
    const startVertex = padPositions.length / 3;
    const lift = STONE_PATH_BASE_LIFT + 0.0009;
    const centerH = terrainHeightAt(centerDir);
    padPositions.push(
      centerDir.x * (PLANET_RADIUS + centerH + lift),
      centerDir.y * (PLANET_RADIUS + centerH + lift),
      centerDir.z * (PLANET_RADIUS + centerH + lift),
    );
    padColors.push(
      stonePathBaseColor.r * 0.96,
      stonePathBaseColor.g * 0.96,
      stonePathBaseColor.b * 0.96,
    );
    for (let k = 0; k < PAD_SEGMENTS; k += 1) {
      const a = (k / PAD_SEGMENTS) * TAU;
      const radial = new THREE.Vector3()
        .addScaledVector(tA, Math.cos(a))
        .addScaledVector(tB, Math.sin(a))
        .normalize();
      const ang = padRadius / PLANET_RADIUS;
      const dir = centerDir
        .clone()
        .multiplyScalar(Math.cos(ang))
        .addScaledVector(radial, Math.sin(ang))
        .normalize();
      const h = terrainHeightAt(dir);
      padPositions.push(
        dir.x * (PLANET_RADIUS + h + lift),
        dir.y * (PLANET_RADIUS + h + lift),
        dir.z * (PLANET_RADIUS + h + lift),
      );
      const shade = 0.9 + stonePathRng() * 0.14;
      padColors.push(
        stonePathBaseColor.r * shade,
        stonePathBaseColor.g * shade,
        stonePathBaseColor.b * shade,
      );
    }
    for (let k = 0; k < PAD_SEGMENTS; k += 1) {
      const a = startVertex + 1 + k;
      const b = startVertex + 1 + ((k + 1) % PAD_SEGMENTS);
      padIndices.push(startVertex, a, b);
    }

    // 节点上的小石砖：中心一块 + 周围 6 块放射排列。
    const centerNormal = terrainNormalAtDirection(centerDir, new THREE.Vector3());
    const addPadBrick = (radial, radOffset, width, depth, yawJitter) => {
      const ang = radOffset / PLANET_RADIUS;
      const dir = centerDir
        .clone()
        .multiplyScalar(Math.cos(ang))
        .addScaledVector(radial, Math.sin(ang))
        .normalize();
      const normal = terrainNormalAtDirection(dir, new THREE.Vector3());
      const forward = radial
        .clone()
        .addScaledVector(normal, -radial.dot(normal))
        .normalize();
      const across = new THREE.Vector3().crossVectors(normal, forward).normalize();
      const quat = new THREE.Quaternion().setFromRotationMatrix(
        new THREE.Matrix4().makeBasis(across, normal, forward),
      );
      quat.multiply(new THREE.Quaternion().setFromAxisAngle(normal, yawJitter));
      const height = STONE_PATH_BRICK_HEIGHT * (0.9 + stonePathRng() * 0.22);
      const ground = terrainHeightAt(dir);
      const pos = dir
        .clone()
        .multiplyScalar(
          PLANET_RADIUS + ground + STONE_PATH_BASE_LIFT + 0.0016 + height * 0.5,
        );
      const matrix = new THREE.Matrix4().compose(
        pos,
        quat,
        new THREE.Vector3(width, height, depth),
      );
      const baseColor =
        stonePathBrickPalette[Math.floor(stonePathRng() * stonePathBrickPalette.length)];
      const tint = baseColor.clone().multiplyScalar(0.93 + stonePathRng() * 0.12);
      stonePathBrickItems.push({ matrix, color: tint });
    };
    addPadBrick(tA, 0, 0.05, 0.05, stonePathRng() * TAU);
    for (let k = 0; k < 6; k += 1) {
      const a = (k / 6) * TAU + 0.28;
      const radial = new THREE.Vector3()
        .addScaledVector(tA, Math.cos(a))
        .addScaledVector(tB, Math.sin(a))
        .normalize();
      addPadBrick(radial, 0.036, 0.044, 0.044, (stonePathRng() - 0.5) * 0.16);
    }
    void centerNormal;
  }
  if (padPositions.length) {
    const padGeometry = new THREE.BufferGeometry();
    padGeometry.setAttribute('position', new THREE.Float32BufferAttribute(padPositions, 3));
    padGeometry.setAttribute('color', new THREE.Float32BufferAttribute(padColors, 3));
    padGeometry.setIndex(padIndices);
    padGeometry.computeVertexNormals();
    const padMesh = new THREE.Mesh(padGeometry, baseMaterial);
    padMesh.name = 'stone-path-pads';
    padMesh.receiveShadow = true;
    padMesh.castShadow = false;
    padMesh.frustumCulled = false;
    planetRoot.add(padMesh);
  }

  // 4) 砖面上零星几片暖色落叶，增加一点生活气息。
  const leavesPerPath = 2;
  for (const path of stonePaths) {
    const candidates = STONE_PATH_BRICKS.filter((b) => b.pathIndex === path.index);
    if (!candidates.length) continue;
    for (let i = 0; i < leavesPerPath; i += 1) {
      const brick = candidates[Math.floor(stonePathRng() * candidates.length)];
      const helper = Math.abs(brick.dir.y) < 0.92 ? UP : X_AXIS;
      const tA = new THREE.Vector3().crossVectors(brick.dir, helper).normalize();
      const tB = new THREE.Vector3().crossVectors(brick.dir, tA).normalize();
      const jitterA = (stonePathRng() - 0.5) * 0.022;
      const jitterB = (stonePathRng() - 0.5) * 0.022;
      const leafDir = brick.dir
        .clone()
        .addScaledVector(tA, jitterA)
        .addScaledVector(tB, jitterB)
        .normalize();
      const leafNormal = terrainNormalAtDirection(leafDir, new THREE.Vector3());
      const yaw = stonePathRng() * TAU;
      const quat = new THREE.Quaternion().setFromUnitVectors(UP, leafNormal).multiply(
        new THREE.Quaternion().setFromAxisAngle(UP, yaw),
      );
      const height = STONE_PATH_BASE_LIFT + 0.001 + brick.height + 0.0012;
      const pos = leafDir
        .clone()
        .multiplyScalar(PLANET_RADIUS + terrainHeightAt(leafDir) + height);
      const size = 0.019 + stonePathRng() * 0.01;
      const matrix = new THREE.Matrix4().compose(
        pos,
        quat,
        new THREE.Vector3(size, size, size),
      );
      const color =
        stonePathLeafPalette[Math.floor(stonePathRng() * stonePathLeafPalette.length)]
          .clone()
          .multiplyScalar(0.9 + stonePathRng() * 0.16);
      stonePathLeafItems.push({ matrix, color });
    }
  }

  // 5) 草地浅紫灰色大石块：像参考图二那样散在石路旁和空旷草坡上，底部半埋在草里。
  const BOULDER_VIEW_FRONT = new THREE.Vector3(0.4, -0.55, 0.73).normalize();
  const tryAddBoulder = (dir, size) => {
    const radiusAngle = (size * 0.95) / PLANET_RADIUS;
    if (!isStonePathGrassSpot(dir, 0.1)) return false;
    if (inStonePathCorridor(dir.x, dir.y, dir.z, radiusAngle + 0.004)) return false;
    for (let i = 0; i < STONE_PATH_BOULDERS.length; i += 1) {
      const other = STONE_PATH_BOULDERS[i];
      if (dir.dot(other.dir) > Math.cos(radiusAngle + other.radiusAngle + 0.014)) return false;
    }
    const normal = terrainNormalAtDirection(dir, new THREE.Vector3());
    const helper = Math.abs(dir.y) < 0.92 ? UP : X_AXIS;
    const tA = new THREE.Vector3().crossVectors(dir, helper).normalize();
    const tB = new THREE.Vector3().crossVectors(dir, tA).normalize();
    const quat = new THREE.Quaternion().setFromRotationMatrix(
      new THREE.Matrix4().makeBasis(tA, normal, tB),
    );
    quat.multiply(new THREE.Quaternion().setFromAxisAngle(UP, stonePathRng() * TAU));
    quat.multiply(
      new THREE.Quaternion().setFromAxisAngle(X_AXIS, (stonePathRng() - 0.5) * 0.38),
    );
    const sx = size * (0.92 + stonePathRng() * 0.42);
    const sy = size * (0.62 + stonePathRng() * 0.3);
    const sz = size * (0.82 + stonePathRng() * 0.36);
    const ground = terrainHeightAt(dir);
    // 底部约 1/3 埋进地面，草叶会自然盖住石头根脚。
    const pos = dir
      .clone()
      .multiplyScalar(PLANET_RADIUS + ground + sy * 0.62);
    const matrix = new THREE.Matrix4().compose(pos, quat, new THREE.Vector3(sx, sy, sz));
    const color =
      stonePathBoulderPalette[Math.floor(stonePathRng() * stonePathBoulderPalette.length)]
        .clone()
        .multiplyScalar(0.94 + stonePathRng() * 0.1);
    stonePathBoulderItems.push({ matrix, color });
    STONE_PATH_BOULDERS.push({ dir: dir.clone(), radiusAngle, size });
    return true;
  };

  // 5a) 沿石径两侧：一至两颗一组，隔一段出现一簇。
  for (const path of stonePaths) {
    const s0 = (path.trimStart || 0) + 0.06;
    const s1 = path.length - (path.trimEnd || 0) - 0.06;
    let sd = s0 + stonePathRng() * 0.1;
    let side = stonePathRng() < 0.5 ? -1 : 1;
    while (sd < s1) {
      if (stonePathRng() < 0.58) {
        const pose = stonePathPoseAt(path.centerline, sd);
        const normal = terrainNormalAtDirection(pose.dir, new THREE.Vector3());
        const forward = pose.forward
          .clone()
          .addScaledVector(normal, -pose.forward.dot(normal))
          .normalize();
        const across = new THREE.Vector3().crossVectors(normal, forward).normalize();
        const size = 0.044 + stonePathRng() * 0.054;
        const offset = path.width * 0.5 + size * 1.12 + 0.014 + stonePathRng() * 0.03;
        const angle = (side * offset) / PLANET_RADIUS;
        const bdir = pose.dir
          .clone()
          .multiplyScalar(Math.cos(Math.abs(angle)))
          .addScaledVector(across, Math.sign(angle) * Math.sin(Math.abs(angle)))
          .normalize();
        tryAddBoulder(bdir, size);
        if (stonePathRng() < 0.42) {
          const small = 0.025 + stonePathRng() * 0.028;
          const jitter = (stonePathRng() - 0.5) * 0.045;
          const bdir2 = bdir
            .clone()
            .applyAxisAngle(normal, jitter / PLANET_RADIUS)
            .applyAxisAngle(across, ((stonePathRng() - 0.5) * 0.04) / PLANET_RADIUS)
            .normalize();
          tryAddBoulder(bdir2, small);
        }
      }
      sd += 0.2 + stonePathRng() * 0.2;
      side *= -1;
    }
  }

  // 5b) 空旷草坡：在镜面可见的绿地里均匀散一些独立大石块，填补空地。
  let scatteredBoulders = 0;
  for (let attempt = 0; attempt < 1600 && scatteredBoulders < 22; attempt += 1) {
    const dir = randomUnitDirection(stonePathRng);
    if (dir.dot(BOULDER_VIEW_FRONT) < 0.2) continue;
    const big = stonePathRng() < 0.28;
    const size = big ? 0.1 + stonePathRng() * 0.04 : 0.048 + stonePathRng() * 0.06;
    if (tryAddBoulder(dir, size)) scatteredBoulders += 1;
  }

  const brickMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.9,
    metalness: 0,
    flatShading: true,
  });
  installSeasonSnow(brickMaterial, 0.92);
  const brickMesh = makeInstancedMesh(
    createStoneBrickGeometry(),
    brickMaterial,
    stonePathBrickItems,
    'stone-path-bricks',
  );
  brickMesh.castShadow = true;
  brickMesh.receiveShadow = true;

  const edgeMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.97,
    metalness: 0,
    flatShading: true,
  });
  installSeasonSnow(edgeMaterial, 0.88);
  const edgeMesh = makeInstancedMesh(
    new THREE.DodecahedronGeometry(1, 0),
    edgeMaterial,
    stonePathEdgeItems,
    'stone-path-edge-stones',
  );
  edgeMesh.castShadow = false;
  edgeMesh.receiveShadow = true;

  const boulderMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.94,
    metalness: 0,
    flatShading: true,
  });
  installSeasonSnow(boulderMaterial, 0.95);
  const boulderMesh = makeInstancedMesh(
    new THREE.DodecahedronGeometry(1, 0),
    boulderMaterial,
    stonePathBoulderItems,
    'stone-path-boulders',
  );
  boulderMesh.castShadow = true;
  boulderMesh.receiveShadow = true;

  const leafMaterial = new THREE.MeshLambertMaterial({
    color: 0xffffff,
    side: THREE.DoubleSide,
    fog: false,
  });
  const leafMesh = makeInstancedMesh(
    createFallenLeafGeometry(),
    leafMaterial,
    stonePathLeafItems,
    'stone-path-leaves',
  );
  leafMesh.castShadow = false;
  leafMesh.receiveShadow = false;
}

buildStonePathMeshes();

function buildTrees() {
  const targetCount = Math.round(
    TUNING.treeCount * (compact ? TUNING.compactTreeFactor : 1),
  );
  const candidates = 1800;
  const minimumAngle = 0.088;
  const minimumDot = Math.cos(minimumAngle);
  const acceptedDirs = [];

  // 打乱斐波那契采样点的访问顺序，避免在数量达到目标时只覆盖球面的一小段。
  const candidateOrder = new Uint16Array(candidates);
  for (let i = 0; i < candidates; i++) candidateOrder[i] = i;
  for (let i = candidates - 1; i > 0; i--) {
    const swap = Math.floor(rng() * (i + 1));
    const temp = candidateOrder[i];
    candidateOrder[i] = candidateOrder[swap];
    candidateOrder[swap] = temp;
  }

  for (let c = 0; c < candidates && acceptedDirs.length < targetCount; c++) {
    const i = candidateOrder[c];
    const y = 1 - (2 * (i + 0.5)) / candidates;
    const ringRadius = Math.sqrt(Math.max(0, 1 - y * y));
    const phi = i * 2.399963229728653 + (rng() - 0.5) * 0.14;
    const dir = new THREE.Vector3(
      Math.cos(phi) * ringRadius,
      y,
      Math.sin(phi) * ringRadius,
    ).normalize();

    const river = nearestRiver(riverField, dir.x, dir.y, dir.z);
    if (river.angle < river.halfWidth + 0.09) continue;
    const dryness = desertMask(desertField, dir.x, dir.y, dir.z, 0.095);
    if (inLandmarkClearZone(dir.x, dir.y, dir.z)) continue;
    if (inStonePathCorridor(dir.x, dir.y, dir.z, 0.04)) continue;
    if (inStoneBoulderZone(dir.x, dir.y, dir.z, 0.04)) continue;

    const cluster = fbm3(
      dir.x * 1.65 + 4.8,
      dir.y * 1.65 - 2.1,
      dir.z * 1.65 + 6.7,
      2,
      761,
    );
    const acceptance =
      (0.64 + 0.38 * smoothstep(-0.18, 0.34, cluster)) * (1 - 0.91 * dryness);
    if (rng() > acceptance) continue;

    let tooClose = false;
    for (let j = 0; j < acceptedDirs.length; j++) {
      if (dir.dot(acceptedDirs[j]) > minimumDot) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;

    acceptedDirs.push(dir.clone());

    const terrainDryness = desertMask(desertField, dir.x, dir.y, dir.z, 0.026);
    const sample = terrainSample(dir.x, dir.y, dir.z, river, terrainDryness);
    const typeRoll = rng() + (sample.hill > 0.36 ? 0.08 : 0);
    const type = typeRoll < 0.47 ? 'round' : typeRoll < 0.74 ? 'pine' : 'slender';

    const align = new THREE.Quaternion().setFromUnitVectors(UP, dir);
    const yaw = new THREE.Quaternion().setFromAxisAngle(UP, rng() * TAU);
    const orientation = align.clone().multiply(yaw);
    const anchor = dir.clone().multiplyScalar(PLANET_RADIUS + sample.height);
    const treePhase = rng() * TAU;

    const trunkColor = tintVariation(pickPalette(TRUNK_BROWNS));
    const crownColor = pickCrownColor(type, dryness);
    treeInfo[type] += 1;
    treeInfo.total += 1;

    let trunkHeight;
    let trunkRadius;
    let treeSwayTip;
    let rangeTop = 0.4;
    let rangeRadius = 0.2;

    const trunkIndex = treeBatches.trunks.length;
    const clusterStart = treeBatches.clusters.length;
    const leafStart = treeBatches.leaves.length;

    if (type === 'round') {
      const scale = randRange(0.82, 1.15) * TREE_SIZE;
      trunkHeight = randRange(0.25, 0.32) * scale;
      trunkRadius = randRange(0.033, 0.043) * scale;
      const crownRadius = randRange(0.17, 0.214) * scale;
      const lift = randRange(0.025, 0.06) * scale;
      treeSwayTip = 0.012 * (scale / TREE_SIZE);
      const treeTop = trunkHeight + crownRadius * 2.1 + lift;
      const clusterCount = clamp(Math.round(TUNING.treeClusterCount.round), 6, 12);
      for (let i = 0; i < clusterCount; i++) {
        const t = clusterCount > 1 ? i / (clusterCount - 1) : 0;
        const dirY = 1 - 2 * t;
        const ring = Math.sqrt(Math.max(0, 1 - dirY * dirY));
        const phi = i * 2.399963229728653 + rng() * 1.25;
        const distance = crownRadius * (i === 0 ? 0.08 : randRange(0.34, 0.61));
        const localCenter = new THREE.Vector3(
          Math.cos(phi) * ring * distance + (rng() - 0.5) * crownRadius * 0.1,
          trunkHeight + crownRadius * 0.82 + lift + dirY * distance * 0.86,
          Math.sin(phi) * ring * distance + (rng() - 0.5) * crownRadius * 0.1,
        );
        const radius = crownRadius * (i === 0 ? 0.66 : randRange(0.38, 0.54));
        const tint = randRange(0.9, 1.06) * (1 + (dirY + 1) * 0.025);
        addCrownCluster(
          anchor,
          orientation,
          localCenter,
          radius,
          crownColor.clone().multiplyScalar(tint),
          treePhase,
          treeSwayTip,
          treeTop,
        );
      }
      rangeTop = treeTop;
      rangeRadius = crownRadius * 1.15;
    } else if (type === 'pine') {
      const scale = randRange(0.8, 1.04) * TREE_SIZE;
      trunkHeight = randRange(0.21, 0.27) * scale;
      trunkRadius = randRange(0.03, 0.038) * scale;
      const crownHeight = randRange(0.3, 0.38) * scale;
      const baseRadius = randRange(0.235, 0.285) * scale;
      treeSwayTip = 0.012 * (scale / TREE_SIZE);
      const treeTop = trunkHeight + crownHeight;
      const clusterCount = clamp(Math.round(TUNING.treeClusterCount.pine), 6, 12);
      for (let i = 0; i < clusterCount; i++) {
        const t = clusterCount > 1 ? i / (clusterCount - 1) : 0;
        const layerRadius = baseRadius * (1 - 0.62 * t) * randRange(0.82, 1.08);
        const radial = layerRadius * randRange(0.3, 0.75);
        const phi = i * 2.399963229728653 + rng() * 1.3;
        const localCenter = new THREE.Vector3(
          Math.cos(phi) * radial,
          trunkHeight + crownHeight * (0.1 + 0.85 * t) + (rng() - 0.5) * crownHeight * 0.05,
          Math.sin(phi) * radial,
        );
        const radius = baseRadius * (0.33 - 0.12 * t) * randRange(0.84, 1.12);
        addCrownCluster(
          anchor,
          orientation,
          localCenter,
          radius,
          crownColor.clone().multiplyScalar(randRange(0.88, 1.05) * (0.95 + 0.1 * t)),
          treePhase,
          treeSwayTip,
          treeTop,
        );
      }
      rangeTop = treeTop;
      rangeRadius = baseRadius * 1.05;
    } else {
      const scale = randRange(0.82, 1.08) * TREE_SIZE;
      trunkHeight = randRange(0.255, 0.32) * scale;
      trunkRadius = randRange(0.026, 0.035) * scale;
      const crownRadius = randRange(0.112, 0.138) * scale;
      const crownHeight = randRange(0.24, 0.3) * scale;
      treeSwayTip = 0.012 * (scale / TREE_SIZE);
      const treeTop = trunkHeight + crownHeight;
      const clusterCount = clamp(Math.round(TUNING.treeClusterCount.slender), 6, 12);
      for (let i = 0; i < clusterCount; i++) {
        const t = clusterCount > 1 ? i / (clusterCount - 1) : 0;
        const phi = i * 2.399963229728653 + rng() * 1.3;
        const radial = crownRadius * randRange(0.24, 0.52) * (1 - 0.48 * t);
        const localCenter = new THREE.Vector3(
          Math.cos(phi) * radial,
          trunkHeight + crownHeight * (0.14 + 0.82 * t),
          Math.sin(phi) * radial,
        );
        const radius =
          crownRadius * (0.44 - 0.12 * t) * randRange(0.82, 1.15);
        addCrownCluster(
          anchor,
          orientation,
          localCenter,
          radius,
          crownColor.clone().multiplyScalar(randRange(0.9, 1.08)),
          treePhase,
          treeSwayTip,
          treeTop,
        );
      }
      rangeTop = treeTop;
      rangeRadius = crownRadius * 1.2;
    }

    treeSamples.push({ x: dir.x, y: dir.y, z: dir.z, type });
    treeRanges.push({
      trunk: trunkIndex,
      clusterStart,
      clusterEnd: treeBatches.clusters.length,
      leafStart,
      leafEnd: treeBatches.leaves.length,
      top: rangeTop,
      radius: rangeRadius,
      localAnchor: anchor.clone(),
      type,
    });

    const trunkTotalHeight = trunkHeight + 0.06;
    const trunkPosition = anchor
      .clone()
      .addScaledVector(dir, trunkHeight * 0.5 - 0.03);
    treeBatches.trunks.push({
      matrix: new THREE.Matrix4().compose(
        trunkPosition,
        align,
        new THREE.Vector3(trunkRadius, trunkTotalHeight, trunkRadius),
      ),
      color: trunkColor,
      treePhase,
      windTreeAmp: treeSwayTip,
    });
  }
}

buildTrees();

function makeInstancedMesh(geometry, material, items, name) {
  const mesh = new THREE.InstancedMesh(geometry, material, Math.max(1, items.length));
  mesh.name = name;
  for (let i = 0; i < items.length; i++) {
    mesh.setMatrixAt(i, items[i].matrix);
    mesh.setColorAt(i, items[i].color);
  }
  mesh.count = items.length;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  planetRoot.add(mesh);
  return mesh;
}

const trunkMesh = makeInstancedMesh(trunkGeometry, trunkMaterial, treeBatches.trunks, 'tree-trunks');
const crownMesh = makeInstancedMesh(
  crownGeometry,
  crownMaterial,
  treeBatches.clusters,
  'tree-crown-clusters',
);
const leafCardMesh = makeInstancedMesh(
  leafGeometry,
  leafMaterial,
  treeBatches.leaves,
  'tree-leaf-cards',
);

function setInstancedFloatAttribute(mesh, name, items, key) {
  const values = new Float32Array(items.length);
  for (let i = 0; i < items.length; i++) values[i] = items[i][key];
  mesh.geometry.setAttribute(name, new THREE.InstancedBufferAttribute(values, 1));
}

setInstancedFloatAttribute(trunkMesh, 'aTreePhase', treeBatches.trunks, 'treePhase');
setInstancedFloatAttribute(trunkMesh, 'aWindTreeAmp', treeBatches.trunks, 'windTreeAmp');
setInstancedFloatAttribute(crownMesh, 'aTreePhase', treeBatches.clusters, 'treePhase');
setInstancedFloatAttribute(crownMesh, 'aClusterPhase', treeBatches.clusters, 'clusterPhase');
setInstancedFloatAttribute(crownMesh, 'aWindTreeAmp', treeBatches.clusters, 'treeAmp');
setInstancedFloatAttribute(crownMesh, 'aWindClusterAmp', treeBatches.clusters, 'clusterAmp');
setInstancedFloatAttribute(leafCardMesh, 'aTreePhase', treeBatches.leaves, 'treePhase');
setInstancedFloatAttribute(leafCardMesh, 'aClusterPhase', treeBatches.leaves, 'clusterPhase');
setInstancedFloatAttribute(leafCardMesh, 'aWindPhase', treeBatches.leaves, 'windPhase');
setInstancedFloatAttribute(leafCardMesh, 'aWindTreeAmp', treeBatches.leaves, 'treeAmp');
setInstancedFloatAttribute(leafCardMesh, 'aWindClusterAmp', treeBatches.leaves, 'clusterAmp');
setInstancedFloatAttribute(leafCardMesh, 'aWindFlutterAmp', treeBatches.leaves, 'flutterAmp');

installWind(trunkMaterial, 'trunk');
installWind(crownMaterial, 'crown');
installWind(leafMaterial, 'leaf');
trunkMesh.customDepthMaterial = makeWindDepthMaterial('trunk');
crownMesh.customDepthMaterial = makeWindDepthMaterial('crown');
leafCardMesh.customDepthMaterial = makeWindDepthMaterial('leaf', THREE.DoubleSide);

/* ------------------------------------------------------------------ */
/* 聚焦遮挡处理：相机贴近建筑时，临时隐藏挡在镜头与建筑之间的树          */
/* ------------------------------------------------------------------ */

const hiddenTrees = new Set();
const ZERO_TREE_MATRIX = new THREE.Matrix4().makeScale(0, 0, 0);
const _occDir = new THREE.Vector3();
const _occBase = new THREE.Vector3();
const _occUp = new THREE.Vector3();
const _occCenter = new THREE.Vector3();
const _occVec = new THREE.Vector3();

function setTreeHidden(treeIndex, hidden) {
  const range = treeRanges[treeIndex];
  if (!range) return;
  const trunkItem = treeBatches.trunks[range.trunk];
  trunkMesh.setMatrixAt(range.trunk, hidden ? ZERO_TREE_MATRIX : trunkItem.matrix);
  trunkMesh.instanceMatrix.needsUpdate = true;
  for (let i = range.clusterStart; i < range.clusterEnd; i += 1) {
    crownMesh.setMatrixAt(
      i,
      hidden ? ZERO_TREE_MATRIX : treeBatches.clusters[i].matrix,
    );
  }
  crownMesh.instanceMatrix.needsUpdate = true;
  for (let i = range.leafStart; i < range.leafEnd; i += 1) {
    leafCardMesh.setMatrixAt(
      i,
      hidden ? ZERO_TREE_MATRIX : treeBatches.leaves[i].matrix,
    );
  }
  leafCardMesh.instanceMatrix.needsUpdate = true;
}

/**
 * 根据当前相机与建筑的位置，隐藏落在"镜头 → 建筑"视锥里的树；
 * `active` 为 false 时恢复所有临时隐藏的树。
 */
function updateViewOcclusion(eye, center, focusRadius, active) {
  if (!active || !eye || !center) {
    if (hiddenTrees.size) {
      for (const index of hiddenTrees) setTreeHidden(index, false);
      hiddenTrees.clear();
    }
    return;
  }
  const next = new Set();
  const dist = eye.distanceTo(center);
  if (dist > 0.01) {
    planetRoot.updateMatrixWorld(true);
    _occDir.copy(center).sub(eye).divideScalar(dist);
    const buildingAng = Math.atan2(Math.max(focusRadius, 0.05) * 1.15, dist) + 0.03;
    for (let i = 0; i < treeRanges.length; i += 1) {
      const range = treeRanges[i];
      _occBase.copy(range.localAnchor).applyMatrix4(planetRoot.matrixWorld);
      _occUp.copy(_occBase).normalize();
      _occCenter.copy(_occBase).addScaledVector(_occUp, range.top * 0.55);
      _occVec.copy(_occCenter).sub(eye);
      const d = _occVec.length();
      if (d < 0.4) {
        next.add(i);
        continue;
      }
      if (d > dist + focusRadius) continue;
      const cos = _occVec.dot(_occDir) / d;
      const angle = Math.acos(clamp(cos, -1, 1));
      const treeAng = Math.atan2(range.radius * 1.25, d);
      if (angle < buildingAng + treeAng) next.add(i);
    }
  }
  for (const index of hiddenTrees) {
    if (!next.has(index)) setTreeHidden(index, false);
  }
  for (const index of next) {
    if (!hiddenTrees.has(index)) setTreeHidden(index, true);
  }
  hiddenTrees.clear();
  for (const index of next) hiddenTrees.add(index);
}

/* ================================================================== */
/* 草地：低面数锥形草叶，InstancedMesh + 顶点着色器风摆 + 距离 LOD              */
/* ================================================================== */

const grassRng = createRng(0x6a55c0de);

function createGrassBladeGeometry() {
  const geometry = new THREE.BufferGeometry();
  const positions = new Float32Array([
    -0.5, 0, 0,
    0.5, 0, 0,
    -0.33, 0.46, 0.05,
    0.33, 0.46, 0.05,
    0, 1, 0.115,
  ]);
  const colors = new Float32Array([
    0.79, 0.83, 0.66,
    0.79, 0.83, 0.66,
    0.95, 0.97, 0.81,
    0.95, 0.97, 0.81,
    1.1, 1.1, 0.93,
  ]);
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setIndex([0, 1, 2, 1, 3, 2, 2, 3, 4]);
  geometry.computeVertexNormals();
  return geometry;
}

const grassGeometry = createGrassBladeGeometry();
const grassMaterial = new THREE.MeshLambertMaterial({
  color: 0xffffff,
  vertexColors: true,
  side: THREE.DoubleSide,
  fog: false,
  // 草很细密，不写入主颜色深度：让导航虚线/脚印等地面反馈始终在草叶之上可读；
  // 阴影仍由独立的 customDepthMaterial 正常写入深度贴图。
  depthWrite: false,
});

const GRASS_GREEN_PALETTE = ['#78a94c', '#87b651', '#94c058', '#7cab48', '#9ac75d'];
const GRASS_DRY_PALETTE = ['#caa65a', '#d4b560', '#be9a52', '#dfc06e'];
const grassGreenColors = GRASS_GREEN_PALETTE.map((hex) => new THREE.Color(hex));
const grassDryColors = GRASS_DRY_PALETTE.map((hex) => new THREE.Color(hex));
const grassBladeTarget = Math.round(
  TUNING.grassBladeCount * (compact ? TUNING.compactGrassFactor : 1),
);
const grassItems = [];
const grassClusterSizes = [];
const grassClusterMin = Math.max(1, Math.floor(TUNING.grassClusterSize.min));
const grassClusterMax = Math.max(grassClusterMin, Math.floor(TUNING.grassClusterSize.max));

let grassAttempts = 0;
const grassAttemptLimit = Math.max(2000, grassBladeTarget * 16);
while (grassItems.length < grassBladeTarget && grassAttempts < grassAttemptLimit) {
  if (grassBladeTarget - grassItems.length < grassClusterMin) break;
  grassAttempts += 1;
  const center = randomUnitDirection(grassRng);
  const river = nearestRiver(riverField, center.x, center.y, center.z);
  if (river.angle < river.halfWidth + 0.032) continue;
  // 建筑底座和地基范围内清空草叶。
  if (inLandmarkClearZone(center.x, center.y, center.z)) continue;
  // 石砖小径及两侧留白处不长草，避免草叶穿出砖面。
  if (inStonePathCorridor(center.x, center.y, center.z, 0.016)) continue;

  const dryness = desertMask(desertField, center.x, center.y, center.z, 0.032);
  if (dryness > 0.56) continue;
  const patch = fbm3(
    center.x * 3.4 + 2.4,
    center.y * 3.4 - 1.3,
    center.z * 3.4 + 6.2,
    2,
    823,
  );
  const drySparse = 1 - smoothstep(0.04, 0.56, dryness);
  const patchDensity = 0.5 + 0.5 * smoothstep(-0.16, 0.28, patch);
  const riverBelt =
    1 - smoothstep(river.halfWidth + 0.035, river.halfWidth + 0.16, river.angle);
  const acceptance = drySparse * patchDensity * (1 - 0.4 * riverBelt);
  if (grassRng() > acceptance) continue;

  const helper = Math.abs(center.y) < 0.92 ? UP : X_AXIS;
  const tangentA = new THREE.Vector3().crossVectors(center, helper).normalize();
  const tangentB = new THREE.Vector3().crossVectors(center, tangentA).normalize();
  const clusterAngle = 0.014 + grassRng() * 0.026;
  const clusterCount =
    grassClusterMin +
    Math.floor(grassRng() * (grassClusterMax - grassClusterMin + 1));
  const clusterCountCapped = Math.min(
    clusterCount,
    grassBladeTarget - grassItems.length,
  );
  grassClusterSizes.push(clusterCountCapped);

  const green = grassGreenColors[Math.floor(grassRng() * grassGreenColors.length)];
  const dry = grassDryColors[Math.floor(grassRng() * grassDryColors.length)];
  const dryBlend = clamp(
    smoothstep(0.03, 0.55, dryness) * 0.92 + riverBelt * 0.18,
    0,
    1,
  );
  const clusterTint = green.clone().lerp(dry, dryBlend);

  for (let j = 0; j < clusterCountCapped; j++) {
    const theta = grassRng() * TAU;
    const radial = Math.sqrt(grassRng()) * clusterAngle;
    const bladeDir = center
      .clone()
      .addScaledVector(tangentA, Math.cos(theta) * radial)
      .addScaledVector(tangentB, Math.sin(theta) * radial)
      .normalize();
    if (inLandmarkClearZone(bladeDir.x, bladeDir.y, bladeDir.z)) continue;
    if (inStonePathCorridor(bladeDir.x, bladeDir.y, bladeDir.z, 0.016)) continue;
    const height =
      TUNING.grassBaseHeight *
      (0.58 + grassRng() * 0.85) *
      (1 - 0.18 * dryness);
    const width = TUNING.grassBladeWidth * (0.72 + grassRng() * 0.62);
    const orientation = new THREE.Quaternion()
      .setFromUnitVectors(UP, bladeDir)
      .multiply(new THREE.Quaternion().setFromAxisAngle(UP, grassRng() * TAU))
      .multiply(
        new THREE.Quaternion().setFromAxisAngle(
          X_AXIS,
          (grassRng() - 0.5) * 0.34,
        ),
      );
    const position = bladeDir
      .clone()
      .multiplyScalar(PLANET_RADIUS + terrainHeightAt(bladeDir) - 0.003);
    const matrix = new THREE.Matrix4().compose(
      position,
      orientation,
      new THREE.Vector3(width, height, height),
    );
    const bladeColor = clusterTint
      .clone()
      .multiplyScalar(0.87 + grassRng() * 0.24)
      .lerp(dry, grassRng() * 0.05);
    grassItems.push({
      matrix,
      color: bladeColor,
      windPhase: grassRng() * TAU,
      lodRank: Math.min(1, (j + grassRng() * 0.7) / Math.max(1, clusterCountCapped)),
    });
  }
}

const grassMesh = makeInstancedMesh(
  grassGeometry,
  grassMaterial,
  grassItems,
  'meadow-grass-blades',
);
setInstancedFloatAttribute(grassMesh, 'aWindPhase', grassItems, 'windPhase');
setInstancedFloatAttribute(grassMesh, 'aLodRank', grassItems, 'lodRank');
installWind(grassMaterial, 'grass');
grassMesh.customDepthMaterial = makeWindDepthMaterial('grass', THREE.DoubleSide);

/* ------------------------------------------------------------------ */
/* 小花朵 & 沙漠砾石：给草地和沙地补充近景细节                             */
/* ------------------------------------------------------------------ */

function createFlowerPetalGeometry() {
  const positions = [];
  const petalCount = 5;
  for (let k = 0; k < petalCount; k += 1) {
    const a = (k / petalCount) * TAU;
    const point = (radius, angle, y) => [
      Math.cos(angle) * radius,
      y,
      Math.sin(angle) * radius,
    ];
    const base = point(0.1, a, 0.03);
    const left = point(0.62, a - 0.44, 0.09);
    const right = point(0.62, a + 0.44, 0.09);
    const tip = point(1.0, a, 0.15);
    positions.push(...base, ...left, ...tip, ...base, ...tip, ...right);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  return geometry;
}

function createFlowerCenterGeometry() {
  const geometry = new THREE.OctahedronGeometry(0.24, 0);
  geometry.scale(1, 0.72, 1);
  geometry.translate(0, 0.1, 0);
  geometry.computeVertexNormals();
  return geometry;
}

function createFlowerStemGeometry() {
  const geometry = new THREE.CylinderGeometry(0.075, 0.11, 1, 5);
  geometry.translate(0, 0.5, 0);
  return geometry;
}

const flowerRng = createRng(0x7f10a3);
const flowerPalette = [
  '#fff7e8',
  '#ffffff',
  '#ffd166',
  '#ff9ab8',
  '#ff8b6b',
  '#c7a4ff',
  '#8fd3ff',
  '#ffe9a8',
].map((hex) => new THREE.Color(hex));
const flowerPetalItems = [];
const flowerCenterItems = [];
const flowerStemItems = [];
const flowerCenterColor = new THREE.Color(0xffffff);
const flowerStemBase = new THREE.Color('#4d8b38');
const FLOWER_TARGET = 300;
const _flowerUp = new THREE.Vector3();

let flowerAttempts = 0;
while (flowerPetalItems.length < FLOWER_TARGET && flowerAttempts < 9000) {
  flowerAttempts += 1;
  const centerDir = randomUnitDirection(flowerRng);
  const river = nearestRiver(riverField, centerDir.x, centerDir.y, centerDir.z);
  if (river.angle < river.halfWidth + 0.04) continue;
  if (inLandmarkDecorZone(centerDir.x, centerDir.y, centerDir.z)) continue;
  if (inStonePathCorridor(centerDir.x, centerDir.y, centerDir.z, 0.022)) continue;
  if (inStoneBoulderZone(centerDir.x, centerDir.y, centerDir.z, 0.014)) continue;
  const dryness = desertMask(desertField, centerDir.x, centerDir.y, centerDir.z, 0.04);
  if (dryness > 0.16) continue;
  const patch = fbm3(
    centerDir.x * 4.1 + 1.7,
    centerDir.y * 4.1 - 2.8,
    centerDir.z * 4.1 + 5.5,
    2,
    977,
  );
  if (flowerRng() > 0.32 + 0.68 * smoothstep(-0.14, 0.3, patch)) continue;

  const helper = Math.abs(centerDir.y) < 0.92 ? UP : X_AXIS;
  const tangentA = new THREE.Vector3().crossVectors(centerDir, helper).normalize();
  const tangentB = new THREE.Vector3().crossVectors(centerDir, tangentA).normalize();
  const clusterSize = 1 + (flowerRng() < 0.5 ? 1 : 0) + (flowerRng() < 0.22 ? 1 : 0);

  for (let j = 0; j < clusterSize && flowerPetalItems.length < FLOWER_TARGET; j += 1) {
    const theta = flowerRng() * TAU;
    const radial = j === 0 ? 0 : 0.006 + flowerRng() * 0.014;
    const dir = centerDir
      .clone()
      .addScaledVector(tangentA, Math.cos(theta) * radial)
      .addScaledVector(tangentB, Math.sin(theta) * radial)
      .normalize();
    if (inLandmarkDecorZone(dir.x, dir.y, dir.z)) continue;
    if (inStonePathCorridor(dir.x, dir.y, dir.z, 0.022)) continue;
    if (inStoneBoulderZone(dir.x, dir.y, dir.z, 0.014)) continue;
    const rv = nearestRiver(riverField, dir.x, dir.y, dir.z);
    if (rv.angle < rv.halfWidth + 0.035) continue;
    const dry = desertMask(desertField, dir.x, dir.y, dir.z, 0.04);
    if (dry > 0.24) continue;

    const size = 0.026 + flowerRng() * 0.016;
    const stemHeight = 0.036 + flowerRng() * 0.04;
    const groundHeight = terrainHeightAt(dir);
    const align = new THREE.Quaternion().setFromUnitVectors(UP, dir);
    const yaw = new THREE.Quaternion().setFromAxisAngle(UP, flowerRng() * TAU);
    const lean = new THREE.Quaternion().setFromAxisAngle(
      X_AXIS,
      (flowerRng() - 0.5) * 0.5,
    );
    const orientation = align.clone().multiply(yaw).multiply(lean);
    const basePos = dir.clone().multiplyScalar(PLANET_RADIUS + groundHeight - 0.002);
    _flowerUp.copy(dir).applyQuaternion(lean);
    const bloomPos = basePos.clone().addScaledVector(_flowerUp, stemHeight);

    const blossomMatrix = new THREE.Matrix4().compose(
      bloomPos,
      orientation,
      new THREE.Vector3(size, size, size),
    );
    const stemMatrix = new THREE.Matrix4().compose(
      basePos,
      orientation,
      new THREE.Vector3(size * 0.95, stemHeight, size * 0.95),
    );
    const petalColor = flowerPalette[Math.floor(flowerRng() * flowerPalette.length)]
      .clone()
      .multiplyScalar(0.94 + flowerRng() * 0.12);
    const stemColor = flowerStemBase
      .clone()
      .multiplyScalar(0.86 + flowerRng() * 0.28);

    flowerPetalItems.push({ matrix: blossomMatrix, color: petalColor });
    flowerCenterItems.push({ matrix: blossomMatrix.clone(), color: flowerCenterColor });
    flowerStemItems.push({ matrix: stemMatrix, color: stemColor });
  }
}

const flowerPetalMaterial = new THREE.MeshLambertMaterial({
  color: 0xffffff,
  side: THREE.DoubleSide,
  fog: false,
});
const flowerCenterMaterial = new THREE.MeshLambertMaterial({
  color: '#ffd35a',
  fog: false,
});
const flowerStemMaterial = new THREE.MeshLambertMaterial({
  color: 0xffffff,
  fog: false,
});
const flowerPetalMesh = makeInstancedMesh(
  createFlowerPetalGeometry(),
  flowerPetalMaterial,
  flowerPetalItems,
  'meadow-flower-petals',
);
const flowerCenterMesh = makeInstancedMesh(
  createFlowerCenterGeometry(),
  flowerCenterMaterial,
  flowerCenterItems,
  'meadow-flower-centers',
);
const flowerStemMesh = makeInstancedMesh(
  createFlowerStemGeometry(),
  flowerStemMaterial,
  flowerStemItems,
  'meadow-flower-stems',
);
for (const mesh of [flowerPetalMesh, flowerCenterMesh, flowerStemMesh]) {
  mesh.castShadow = false;
  mesh.receiveShadow = false;
}

// 沙漠砾石：散落在沙丘表面，近景能看出沙砾颗粒与碎石。
const pebbleRng = createRng(0x5a4d9e);
const pebblePalette = [
  '#d4ae70',
  '#c49a63',
  '#ab8257',
  '#e0c188',
  '#967a5c',
  '#b9976d',
  '#d9c3a0',
].map((hex) => new THREE.Color(hex));
const pebbleItems = [];
const PEBBLE_TARGET = 900;
let pebbleAttempts = 0;
while (pebbleItems.length < PEBBLE_TARGET && pebbleAttempts < 20000) {
  pebbleAttempts += 1;
  const dir = randomUnitDirection(pebbleRng);
  const river = nearestRiver(riverField, dir.x, dir.y, dir.z);
  if (river.angle < river.halfWidth + 0.055) continue;
  if (inLandmarkDecorZone(dir.x, dir.y, dir.z)) continue;
  const dryness = desertMask(desertField, dir.x, dir.y, dir.z, 0.06);
  if (dryness < 0.5) continue;
  const patch = fbm3(
    dir.x * 6.2 - 3.4,
    dir.y * 6.2 + 2.9,
    dir.z * 6.2 - 1.6,
    2,
    991,
  );
  if (pebbleRng() > 0.36 + 0.64 * smoothstep(-0.12, 0.3, patch)) continue;

  let s = 0.006 + pebbleRng() * 0.013;
  if (pebbleRng() < 0.07) s *= 1.6;
  const groundHeight = terrainHeightAt(dir);
  const pos = dir.clone().multiplyScalar(PLANET_RADIUS + groundHeight + s * 0.1);
  const align = new THREE.Quaternion().setFromUnitVectors(UP, dir);
  const yaw = new THREE.Quaternion().setFromAxisAngle(UP, pebbleRng() * TAU);
  const tilt = new THREE.Quaternion().setFromAxisAngle(
    X_AXIS,
    (pebbleRng() - 0.5) * 0.9,
  );
  const orientation = align.clone().multiply(yaw).multiply(tilt);
  const matrix = new THREE.Matrix4().compose(
    pos,
    orientation,
    new THREE.Vector3(
      s * (0.78 + pebbleRng() * 0.55),
      s * (0.4 + pebbleRng() * 0.38),
      s * (0.78 + pebbleRng() * 0.55),
    ),
  );
  const color = pebblePalette[Math.floor(pebbleRng() * pebblePalette.length)]
    .clone()
    .multiplyScalar(0.86 + pebbleRng() * 0.24);
  pebbleItems.push({ matrix, color });
}

const pebbleMaterial = new THREE.MeshStandardMaterial({
  color: 0xffffff,
  roughness: 0.96,
  metalness: 0,
  flatShading: true,
});
installSeasonSnow(pebbleMaterial, 0.6);
const pebbleMesh = makeInstancedMesh(
  new THREE.DodecahedronGeometry(1, 0),
  pebbleMaterial,
  pebbleItems,
  'desert-pebbles',
);
pebbleMesh.castShadow = false;
pebbleMesh.receiveShadow = false;

const vegetationMetrics = {
  grassBladeTarget,
  grassBladeCount: grassItems.length,
  grassClusterMin,
  grassClusterMax,
  flowerCount: flowerPetalItems.length,
  pebbleCount: pebbleItems.length,
  stonePathCount: stonePaths.length,
  stonePathBricks: stonePathBrickItems.length,
  stonePathEdgeStones: stonePathEdgeItems.length,
  stonePathLeaves: stonePathLeafItems.length,
  treeCount: treeInfo.total,
  treeClusters: treeBatches.clusters.length,
  leafCards: treeBatches.leaves.length,
  crownClustersPerTree: TUNING.treeClusterCount,
  leafCardsPerCluster: TUNING.leafCardsPerCluster,
};

/* ================================================================== */
/* 大气光环与光线                                                        */
/* ================================================================== */

const atmosphereMaterial = new THREE.ShaderMaterial({
  transparent: true,
  depthWrite: false,
  side: THREE.BackSide,
  blending: THREE.NormalBlending,
  uniforms: {
    uTop: { value: new THREE.Color('#76c3f2') },
    uBottom: { value: new THREE.Color('#cbe8f8') },
  },
  vertexShader: [
    'varying vec3 vWorldNormal;',
    'varying vec3 vWorldPosition;',
    'void main() {',
    '  vec4 worldPosition = modelMatrix * vec4(position, 1.0);',
    '  vWorldPosition = worldPosition.xyz;',
    '  vWorldNormal = normalize(mat3(modelMatrix) * normal);',
    '  gl_Position = projectionMatrix * viewMatrix * worldPosition;',
    '}',
  ].join('\n'),
  fragmentShader: [
    'uniform vec3 uTop;',
    'uniform vec3 uBottom;',
    'varying vec3 vWorldNormal;',
    'varying vec3 vWorldPosition;',
    'void main() {',
    '  vec3 N = normalize(vWorldNormal);',
    '  vec3 V = normalize(cameraPosition - vWorldPosition);',
    '  float facing = abs(dot(N, V));',
    '  float innerFacing = 0.388;',
    '  float halo = pow(clamp(facing / innerFacing, 0.0, 1.0), 1.55);',
    '  float vertical = smoothstep(-0.85, 0.85, N.y);',
    '  vec3 color = mix(uBottom, uTop, vertical);',
    '  gl_FragColor = vec4(color, halo * 0.74);',
    '  #include <tonemapping_fragment>',
    '  #include <colorspace_fragment>',
    '}',
  ].join('\n'),
});

const atmosphereMesh = new THREE.Mesh(
  new THREE.SphereGeometry(PLANET_RADIUS * 1.085, 64, 48),
  atmosphereMaterial,
);
atmosphereMesh.name = 'atmosphere';
atmosphereMesh.scale.setScalar(TUNING.planetSizeScale);
atmosphereMesh.renderOrder = 2;
scene.add(atmosphereMesh);

// 低角度暖色夕阳 + 柔和冷暖半球补光；天空渐变与光源阴影分辨率保持原设置。
const hemisphereLight = new THREE.HemisphereLight(0xe7f1ff, 0xffe2b5, 1.62);
scene.add(hemisphereLight);

const sunLight = new THREE.DirectionalLight(0xffd6a6, 2.75);
sunLight.position.set(-5.6, 6.3, 5.8);
sunLight.castShadow = true;
sunLight.shadow.mapSize.set(compact ? 1024 : 2048, compact ? 1024 : 2048);
sunLight.shadow.camera.left = -5.2;
sunLight.shadow.camera.right = 5.2;
sunLight.shadow.camera.top = 5.2;
sunLight.shadow.camera.bottom = -5.2;
sunLight.shadow.camera.near = 1.5;
sunLight.shadow.camera.far = 18;
sunLight.shadow.bias = -0.00025;
sunLight.shadow.normalBias = 0.035;
sunLight.shadow.intensity = 0.7;
scene.add(sunLight);
scene.add(sunLight.target);

const fillLight = new THREE.DirectionalLight(0xffe9cf, 0.55);
fillLight.position.set(3.9, -2.0, 5.2);
scene.add(fillLight);

/* ================================================================== */
/* 云层：全部由球状云团拼合；后排 / 边缘 / 前景三层，可自然遮挡星球         */
/* ================================================================== */

const cloudRng = createRng(0xc10d5eed);
const cloudWindRng = createRng(0x77a1d0e5);
const clouds = [];

function createCloudPuffGeometry(widthSegments, heightSegments) {
  const geometry = new THREE.SphereGeometry(1, widthSegments, heightSegments);
  const positions = geometry.getAttribute('position');
  const colors = new Float32Array(positions.count * 3);
  const top = new THREE.Color('#ffffff');
  const bottom = new THREE.Color('#c8dcf4');
  const color = new THREE.Color();
  const light = new THREE.Vector3(-0.55, 0.72, 0.42).normalize();

  for (let i = 0; i < positions.count; i++) {
    const x = positions.getX(i);
    const y = positions.getY(i);
    const z = positions.getZ(i);
    const lambert = x * light.x + y * light.y + z * light.z;
    const shade = smoothstep(-0.62, 0.7, lambert);
    color.copy(bottom).lerp(top, shade);
    colors[i * 3] = color.r;
    colors[i * 3 + 1] = color.g;
    colors[i * 3 + 2] = color.b;
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geometry;
}

const cloudPuffGeometry = createCloudPuffGeometry(
  compact ? 12 : 18,
  compact ? 8 : 12,
);
// 自定义的柔和明暗已经写进顶点色，所以云不用再被强方向光切出硬边。
const cloudMaterial = new THREE.MeshBasicMaterial({
  color: 0xffffff,
  vertexColors: true,
});

const cloudCoolTint = new THREE.Color('#dceaff');

/* 远景 / 中景 / 近景三个独立分组：各自拥有 InstancedMesh 与视差跟随系数。 */
const cloudLayers = [
  { key: 'far', follow: TUNING.follow.farCloud, rig: new THREE.Group(), clouds: [], puffs: [], mesh: null },
  { key: 'mid', follow: TUNING.follow.midCloud, rig: new THREE.Group(), clouds: [], puffs: [], mesh: null },
  { key: 'near', follow: TUNING.follow.nearCloud, rig: new THREE.Group(), clouds: [], puffs: [], mesh: null },
];
for (let i = 0; i < cloudLayers.length; i++) {
  cloudLayers[i].rig.name = `cloud-rig-${cloudLayers[i].key}`;
  scene.add(cloudLayers[i].rig);
}

/** 上下交替、等距分层的纵向坐标，保证屏内云朵数量上下均匀。 */
function stratifiedCloudV(index, count, maxAbs) {
  const pairs = Math.floor(count / 2);
  if (count % 2 === 1 && index === count - 1) return 0;
  const pairIndex = Math.floor(index / 2);
  const magnitude = pairs <= 1 ? 0.7 : 0.3 + (0.7 * pairIndex) / (pairs - 1);
  const sign = (index % 2 === 0 ? 1 : -1) * (pairIndex % 2 === 0 ? 1 : -1);
  return sign * maxAbs * magnitude;
}

function buildCloudDefs() {
  const factor = compact ? TUNING.compactCloudFactor : 1;
  const counts = {
    far: Math.max(1, Math.round(TUNING.cloudCounts.far * factor)),
    mid: Math.max(1, Math.round(TUNING.cloudCounts.mid * factor)),
    near: Math.max(1, Math.round(TUNING.cloudCounts.near * factor)),
  };
  const outsideCounts = {
    far: Math.max(1, Math.round(TUNING.cloudOutsideCounts.far * factor)),
    mid: Math.max(1, Math.round(TUNING.cloudOutsideCounts.mid * factor)),
    near: Math.max(1, Math.round(TUNING.cloudOutsideCounts.near * factor)),
  };
  const outsideStep = { far: 0.06, mid: 0.26, near: 0.34 };
  const outsideBaseV = { far: 1.3, mid: 1.26, near: 1.22 };

  const farRng = createRng(0xfa4c10d5);
  const far = [];
  const farTints = ['#eaf5ff', '#e6f2ff', '#f1f8ff', '#e4f0ff'];
  const farSpread = TUNING.cloudSpread.far;
  for (let i = 0; i < counts.far; i++) {
    const u =
      counts.far === 1 ? 0 : -farSpread + (2 * farSpread * i) / (counts.far - 1);
    const v = stratifiedCloudV(i, counts.far, 0.72) + (farRng() - 0.5) * 0.06;
    const z = -6.2 + (0.5 + 0.5 * Math.sin(i * 1.37 + 1.1)) * 2.0 + (farRng() - 0.5) * 0.2;
    const wf = 0.215 + 0.06 * (0.5 + 0.5 * Math.sin(i * 2.6 + 0.7)) + farRng() * 0.02;
    const speed =
      (i % 3 === 1 ? -1 : 1) * (0.006 + 0.0035 * (0.5 + 0.5 * Math.sin(i * 2.9 + 0.2)));
    far.push({
      kind: 'far',
      u,
      v,
      z,
      wf,
      speed,
      tint: farTints[i % farTints.length],
    });
  }

  const midRng = createRng(0x31d0c10d);
  const mid = [];
  const midTints = ['#f0f8ff', '#f5faff', '#edf6ff', '#f7fbff'];
  for (let i = 0; i < counts.mid; i++) {
    const side = i % 2 === 0 ? -1 : 1;
    const tier = Math.floor(i / 2);
    const u =
      side * (1.04 - 0.24 * tier) * TUNING.cloudSpread.mid +
      (midRng() - 0.5) * 0.04;
    const v = stratifiedCloudV(i, counts.mid, 0.66) + (midRng() - 0.5) * 0.04;
    const z = -2.75 + Math.sin(i * 1.8 + 0.4) * 0.25 + (midRng() - 0.5) * 0.1;
    const wf = 0.17 + 0.035 * (0.5 + 0.5 * Math.sin(i * 2.3 + 0.2)) + midRng() * 0.02;
    const speed = (i % 2 === 0 ? 1 : -1) * (0.006 + midRng() * 0.0035);
    mid.push({
      kind: 'mid',
      u,
      v,
      z,
      wf,
      speed,
      tint: midTints[i % midTints.length],
    });
  }

  const nearRng = createRng(0x9ea4c10d);
  const nearSlots = [
    { start: 'center', px: 0.76, py: 0.62, pw: 0.58, speed: 0.022 },
    { start: 'center', px: -0.74, py: -0.6, pw: 0.58, speed: -0.016 },
    { start: 'left', py: 0.56, pw: 0.52, speed: 0.02 },
    { start: 'right', py: -0.64, pw: 0.5, speed: -0.018 },
    { start: 'center', px: -0.7, py: 0.6, pw: 0.46, speed: 0.015 },
    { start: 'center', px: 0.72, py: -0.6, pw: 0.46, speed: -0.014 },
    { start: 'left', py: -0.54, pw: 0.44, speed: 0.016 },
    { start: 'right', py: 0.56, pw: 0.44, speed: -0.015 },
  ];
  const near = [];
  for (let i = 0; i < counts.near; i++) {
    const slot = nearSlots[i % nearSlots.length];
    const def = {
      kind: 'near',
      z: 3.2 + ((i * 0.618 + 0.15) % 1) * 0.8 + (nearRng() - 0.5) * 0.08,
      pw: slot.pw * (0.72 + nearRng() * 0.56), // 近景云大小差异更明显：0.72–1.28 倍
      py: slot.py + (nearRng() - 0.5) * 0.05,
      speed: slot.speed * (0.9 + nearRng() * 0.2),
      start: slot.start,
      tint: '#ffffff',
    };
    if (slot.start === 'center') {
      def.px = slot.px + (nearRng() - 0.5) * 0.05;
    }
    near.push(def);
  }

  /*
   * 镜头外上方 / 下方各补一组云：静止时在视口外，视角上下移动时从对应一侧进入。
   * 上下两侧数量相等、横向等距镜像，纵向依次错开，保证进入过程连续且密度均匀。
   */
  for (const side of [1, -1]) {
    for (let j = 0; j < outsideCounts.far; j++) {
      const uBase =
        outsideCounts.far === 1 ? 0 : -0.62 + (1.24 * j) / (outsideCounts.far - 1);
      far.push({
        kind: 'far',
        outside: true,
        u: (side === 1 ? uBase : -uBase) + (farRng() - 0.5) * 0.05,
        v: side * (outsideBaseV.far + j * outsideStep.far + (farRng() - 0.5) * 0.015),
        z: -6.15 + farRng() * 1.95,
        wf: 0.215 + farRng() * 0.05,
        speed: (side === 1 ? 1 : -1) * (0.006 + farRng() * 0.0035),
        tint: farTints[(j + (side === 1 ? 0 : 2)) % farTints.length],
      });
    }
    for (let j = 0; j < outsideCounts.mid; j++) {
      const uBase =
        outsideCounts.mid === 1 ? 0 : -0.62 + (1.24 * j) / (outsideCounts.mid - 1);
      mid.push({
        kind: 'mid',
        outside: true,
        u: (side === 1 ? uBase : -uBase) + (midRng() - 0.5) * 0.05,
        v: side * (outsideBaseV.mid + j * outsideStep.mid + (midRng() - 0.5) * 0.025),
        z: -2.9 + midRng() * 0.4,
        wf: 0.17 + midRng() * 0.04,
        speed: (side === 1 ? 1 : -1) * (0.006 + midRng() * 0.0035),
        tint: midTints[(j + (side === 1 ? 1 : 3)) % midTints.length],
      });
    }
    for (let j = 0; j < outsideCounts.near; j++) {
      const uBase =
        outsideCounts.near === 1 ? 0 : -0.38 + (0.76 * j) / (outsideCounts.near - 1);
      near.push({
        kind: 'near',
        outside: true,
        u: (side === 1 ? uBase : -uBase) + (nearRng() - 0.5) * 0.06,
        v: side * (outsideBaseV.near + j * outsideStep.near + (nearRng() - 0.5) * 0.02),
        z: 3.2 + nearRng() * 0.75,
        pw: 0.5 + nearRng() * 0.06,
        speed: (side === 1 ? 1 : -1) * (0.018 + nearRng() * 0.004),
        start: 'center',
        tint: '#ffffff',
      });
    }
  }

  // 相机和星球整体放大后，云层深度也按同比例拉开，保持上一版屏幕构图；
  // 近景云再向观察者方向多挪一点，作为防穿模的额外间隙。
  const depthScale = TUNING.cloudDepthScale;
  for (const list of [far, mid, near]) {
    for (const def of list) {
      def.z = def.z * depthScale + (def.kind === 'near' ? TUNING.nearCloudForward : 0);
    }
  }

  return { far, mid, near };
}

const cloudLocalVector = new THREE.Vector3();
const cloudLocalScale = new THREE.Vector3();
const cloudLocalMatrix = new THREE.Matrix4();
let cloudLayoutAspect = aspect;

/**
 * 云朵的绝对位置由当前画幅决定：横屏时靠近两侧的云，竖屏时会按比例收拢到窄画幅里。
 * 朝向改变（宽高比变化超过 1%）时重新布局，避免手机从竖屏转到横屏后云朵跑出画面。
 */
function layoutCloud(cloud, resetPosition) {
  const def = cloud.def;
  const depth = baseDistance - cloud.z;
  const halfHeightAtDepth = depth * TAN_HALF_FOV;
  const planetVisualRadius = PLANET_RADIUS * TUNING.planetSizeScale;
  const planetRadiusOnScreen = planetVisualRadius / (baseDistance * TAN_HALF_FOV);
  let initialX = 0;
  let initialY = 0;
  const sizeScale = TUNING.cloudSizeScale[def.kind] ?? 1;

  if (def.outside) {
    cloud.width =
      def.kind === 'near'
        ? ((def.pw * PLANET_RADIUS * depth) / baseDistance) * sizeScale
        : def.wf * 2 * aspect * halfHeightAtDepth * sizeScale;
    const outsideScale = cloud.width / 3.16;
    initialX = def.u * aspect * halfHeightAtDepth;
    // def.v 表示云朵的视觉中心；云团原点在云底，需要补偿 centerY。
    initialY = def.v * halfHeightAtDepth - cloud.centerY * outsideScale;
  } else if (def.kind === 'near') {
    cloud.width = ((def.pw * planetVisualRadius * depth) / baseDistance) * sizeScale;
    if (def.start === 'center') {
      initialX = def.px * planetRadiusOnScreen * halfHeightAtDepth;
      initialY = def.py * planetRadiusOnScreen * halfHeightAtDepth;
    } else {
      const direction = def.start === 'left' ? -1 : 1;
      initialX =
        direction * (aspect * halfHeightAtDepth + cloud.width * 0.62 + 0.03);
      initialY = def.py * planetRadiusOnScreen * halfHeightAtDepth;
    }
  } else {
    cloud.width = def.wf * 2 * aspect * halfHeightAtDepth * sizeScale;
    initialX = def.u * aspect * halfHeightAtDepth;
    initialY = def.v * halfHeightAtDepth;
  }

  cloud.baseY = initialY;
  if (resetPosition) {
    cloud.x = initialX;
    cloud.travelX = initialX;
    cloud.y = initialY;
  }

  const scale = cloud.width / 3.16;
  cloud.bobAmount = scale * 0.018 * cloud.bump;
  // 远景云本身在画面里更大，按层缩减幅度，让三层云在屏幕上都有相近的轻柔漂浮感。
  const wanderLayer = def.kind === 'near' ? 1.15 : def.kind === 'mid' ? 0.55 : 0.35;
  cloud.wanderXAmp = scale * cloud.wanderAmpX * wanderLayer;
  cloud.wanderYAmp = scale * cloud.wanderAmpY * wanderLayer;

  const layerPuffs = cloud.layer.puffs;
  for (let i = 0; i < cloud.unitPuffs.length; i++) {
    const puff = cloud.unitPuffs[i];
    cloudLocalVector.set(puff.x * scale, puff.y * scale, puff.z * scale);
    cloudLocalScale.set(puff.sx * scale, puff.sy * scale, puff.sz * scale);
    cloudLocalMatrix.compose(cloudLocalVector, IDENTITY_Q, cloudLocalScale);
    layerPuffs[cloud.firstPuff + i].local.copy(cloudLocalMatrix);
  }
}

function registerCloud(layer, def) {
  const cloud = {
    layer,
    def,
    kind: layer.key,
    z: def.z,
    speed: def.speed,
    phase: cloudRng() * TAU,
    bobSpeed: 0.04 + cloudRng() * 0.04,
    wanderPhaseX1: cloudWindRng() * TAU,
    wanderPhaseX2: cloudWindRng() * TAU,
    wanderPhaseY1: cloudWindRng() * TAU,
    wanderPhaseY2: cloudWindRng() * TAU,
    wanderRateX1: 0.22 + cloudWindRng() * 0.22,
    wanderRateX2: 0.37 + cloudWindRng() * 0.3,
    wanderRateY1: 0.2 + cloudWindRng() * 0.22,
    wanderRateY2: 0.36 + cloudWindRng() * 0.3,
    wanderAmpX: 0.14 + cloudWindRng() * 0.18,
    wanderAmpY: 0.055 + cloudWindRng() * 0.07,
    x: 0,
    travelX: 0,
    wanderX: 0,
    wanderY: 0,
    y: 0,
    baseY: 0,
    width: 1,
    span: 10,
    bump: def.kind === 'near' ? 1 : def.kind === 'mid' ? 0.85 : 0.72,
    firstPuff: layer.puffs.length,
    puffCount: 0,
    unitPuffs: [],
    bobAmount: 0.02,
    wanderXAmp: 0,
    wanderYAmp: 0,
  };

  const baseTint = new THREE.Color(def.tint);
  const localColor = new THREE.Color();
  const lobes = def.kind === 'near' ? 8 : 7;
  const topLobes = 2;
  const puffDensity = Math.sqrt(TUNING.cloudDensityScale[def.kind] ?? 1);

  const pushPuff = (lx, ly, lz, sx, sy, sz) => {
    const cool = clamp((0.24 - ly) * 0.22, 0, 0.2);
    localColor.copy(baseTint).lerp(cloudCoolTint, cool);
    localColor.multiplyScalar(0.976 + cloudRng() * 0.045);
    cloud.unitPuffs.push({ x: lx, y: ly, z: lz, sx, sy, sz });
    layer.puffs.push({
      cloud,
      local: new THREE.Matrix4(),
      color: localColor.clone(),
    });
    cloud.puffCount += 1;
  };

  for (let i = 0; i < lobes; i++) {
    const t = lobes === 1 ? 0 : -1 + (2 * i) / (lobes - 1);
    const radius =
      0.62 *
      (1 - 0.52 * Math.pow(Math.abs(t), 1.7)) *
      (0.9 + 0.2 * cloudRng());
    const lx = t * 1.18 + (cloudRng() - 0.5) * 0.08;
    const ly = 0.03 + 0.33 * radius + (cloudRng() - 0.5) * 0.04;
    const lz = (cloudRng() - 0.5) * 0.3;
    pushPuff(
      lx,
      ly,
      lz,
      radius * 1.04 * puffDensity,
      radius * 0.8 * puffDensity,
      radius * 0.88 * puffDensity,
    );
  }

  for (let i = 0; i < topLobes; i++) {
    const radius = 0.45 + 0.15 * cloudRng();
    const lx = (i === 0 ? -0.34 : 0.28) + (cloudRng() - 0.5) * 0.13;
    const ly = 0.36 + 0.14 * cloudRng() + 0.15 * radius;
    const lz = (cloudRng() - 0.5) * 0.24;
    pushPuff(
      lx,
      ly,
      lz,
      radius * 1.0 * puffDensity,
      radius * 0.82 * puffDensity,
      radius * 0.88 * puffDensity,
    );
  }

  let minPuffY = Infinity;
  let maxPuffY = -Infinity;
  for (let i = 0; i < cloud.unitPuffs.length; i++) {
    const puff = cloud.unitPuffs[i];
    minPuffY = Math.min(minPuffY, puff.y - puff.sy);
    maxPuffY = Math.max(maxPuffY, puff.y + puff.sy);
  }
  cloud.centerY = (minPuffY + maxPuffY) / 2;
  layer.clouds.push(cloud);
  clouds.push(cloud);
  layoutCloud(cloud, true);
}

const cloudDefs = buildCloudDefs();
for (let l = 0; l < cloudLayers.length; l++) {
  const layer = cloudLayers[l];
  const defs = cloudDefs[layer.key];
  for (let i = 0; i < defs.length; i++) registerCloud(layer, defs[i]);
}
cloudLayoutAspect = aspect;

for (let l = 0; l < cloudLayers.length; l++) {
  const layer = cloudLayers[l];
  const mesh = new THREE.InstancedMesh(
    cloudPuffGeometry,
    cloudMaterial,
    layer.puffs.length,
  );
  mesh.name = `clouds-${layer.key}`;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  for (let i = 0; i < layer.puffs.length; i++) {
    mesh.setColorAt(i, layer.puffs[i].color);
  }
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  layer.mesh = mesh;
  layer.rig.add(mesh);
}

const cloudMatrix = new THREE.Matrix4();
const cloudTiltMatrix = new THREE.Matrix4();
const cloudPoseMatrix = new THREE.Matrix4();
const cloudPuffMatrix = new THREE.Matrix4();

function refreshCloudSpans() {
  const maxDistance = baseDistance * MAX_ZOOM;
  for (let i = 0; i < clouds.length; i++) {
    const cloud = clouds[i];
    cloud.span = Math.max(
      2,
      (maxDistance - cloud.z) * TAN_HALF_FOV * aspect + cloud.width * 0.72 + 0.28,
    );
  }
}

function layoutAllClouds() {
  for (let i = 0; i < clouds.length; i++) layoutCloud(clouds[i], true);
  cloudLayoutAspect = aspect;
  refreshCloudSpans();
  updateClouds(0, 0);
}

function updateClouds(dt, time) {
  const driftScale = reduceMotion ? 0.35 : TUNING.cloudDriftScale;
  for (let l = 0; l < cloudLayers.length; l++) {
    const layer = cloudLayers[l];
    // 绕云朵自身中心做俯仰：往下拖能多看到顶部，往上拖能多看到底部。
    const localTilt =
      view.pitch * ((TUNING.cloudViewTilt[layer.key] ?? 0) + layer.follow);
    cloudTiltMatrix.makeRotationX(localTilt);
    for (let c = 0; c < layer.clouds.length; c++) {
      const cloud = layer.clouds[c];
      cloud.travelX += cloud.speed * (baseDistance / 8.25) * driftScale * dt;
      if (cloud.travelX > cloud.span) cloud.travelX = -cloud.span;
      else if (cloud.travelX < -cloud.span) cloud.travelX = cloud.span;
      cloud.wanderX =
        Math.sin(time * cloud.wanderRateX1 + cloud.wanderPhaseX1) * cloud.wanderXAmp +
        Math.sin(time * cloud.wanderRateX2 + cloud.wanderPhaseX2) * cloud.wanderXAmp * 0.38;
      cloud.wanderY =
        Math.sin(time * cloud.wanderRateY1 + cloud.wanderPhaseY1) * cloud.wanderYAmp +
        Math.sin(time * cloud.wanderRateY2 + cloud.wanderPhaseY2) * cloud.wanderYAmp * 0.3;
      cloud.x = cloud.travelX + cloud.wanderX;
      cloud.y =
        cloud.baseY +
        Math.sin(time * cloud.bobSpeed + cloud.phase) * cloud.bobAmount +
        cloud.wanderY;

      cloudMatrix.makeTranslation(cloud.x, cloud.y, cloud.z);
      cloudPoseMatrix.multiplyMatrices(cloudMatrix, cloudTiltMatrix);
      const start = cloud.firstPuff;
      const end = start + cloud.puffCount;
      for (let p = start; p < end; p++) {
        cloudPuffMatrix.multiplyMatrices(cloudPoseMatrix, layer.puffs[p].local);
        layer.mesh.setMatrixAt(p, cloudPuffMatrix);
      }
    }
    layer.mesh.instanceMatrix.needsUpdate = true;
  }
}

updateClouds(0, 0);
refreshCloudSpans();

/* ------------------------------------------------------------------ */
/* 贴地云层：挂在 planetRoot 下，随星球一起旋转；同时沿球面缓慢绕行          */
/* ------------------------------------------------------------------ */

const SURFACE_CLOUD_COUNT = Math.max(
  1,
  Math.round(
    TUNING.surfaceCloudCount * (compact ? TUNING.compactCloudFactor : 1),
  ),
);
const surfaceCloudRng = createRng(0x5c10d51e);
const surfaceClouds = [];
const surfacePuffData = [];
const ONE_SCALE = new THREE.Vector3(1, 1, 1);
const surfacePoseQuat = new THREE.Quaternion();
const surfacePoseMatrix = new THREE.Matrix4();
const surfaceBasisMatrix = new THREE.Matrix4();
const surfacePuffMatrix = new THREE.Matrix4();
const surfaceDir = new THREE.Vector3();
const surfaceTangent = new THREE.Vector3();
const surfaceThirdAxis = new THREE.Vector3();
const surfacePosition = new THREE.Vector3();

const SURFACE_SPOTS = [
  { sx: -0.56, sy: 0.22, angle: -0.24, width: 0.54 },
  { sx: 0.02, sy: -0.27, angle: 0.32, width: 0.56 },
  { sx: -0.53, sy: -0.32, angle: 0.2, width: 0.48 },
  { sx: -0.06, sy: 0.47, angle: -0.15, width: 0.5 },
  { sx: 0.46, sy: -0.42, angle: 0.45, width: 0.46 },
  { sx: 0.3, sy: 0.25, angle: 0.4, width: 0.6, back: true },
  { sx: -0.4, sy: -0.2, angle: -0.3, width: 0.55, back: true },
];

function registerSurfaceCloud(index) {
  const spot = SURFACE_SPOTS[index % SURFACE_SPOTS.length];
  const center = spot.back ? VIEW_FRONT.clone().multiplyScalar(-1) : VIEW_FRONT.clone();
  const dir0 = center
    .addScaledVector(VIEW_RIGHT, spot.sx)
    .addScaledVector(VIEW_UP, spot.sy)
    .normalize();
  const rightTan = VIEW_RIGHT.clone()
    .addScaledVector(dir0, -VIEW_RIGHT.dot(dir0))
    .normalize();
  const upTan = VIEW_UP.clone()
    .addScaledVector(dir0, -VIEW_UP.dot(dir0))
    .normalize();
  const tangent = rightTan
    .clone()
    .multiplyScalar(Math.cos(spot.angle))
    .addScaledVector(upTan, Math.sin(spot.angle))
    .normalize();

  const width = spot.width * (0.76 + surfaceCloudRng() * 0.5); // 贴地云也做大小混搭
  const cloud = {
    dir0,
    tangent,
    width,
    speed:
      (surfaceCloudRng() < 0.5 ? -1 : 1) * (0.007 + surfaceCloudRng() * 0.005),
    orbitStart: (surfaceCloudRng() - 0.5) * 0.04,
    altitude: PLANET_RADIUS + 0.54 + TUNING.surfaceCloudLift + surfaceCloudRng() * 0.16,
    phase: surfaceCloudRng() * TAU,
    wobbleSpeed: 0.08 + surfaceCloudRng() * 0.07,
    firstPuff: surfacePuffData.length,
    puffCount: 0,
  };

  const scale = width / 3.16;
  const lobes = 6;
  const topLobes = 2;
  const unitPuffs = [];
  const localColor = new THREE.Color();
  const localVector = new THREE.Vector3();
  const localScale = new THREE.Vector3();
  const localMatrix = new THREE.Matrix4();
  const pushPuff = (lx, ly, lz, sx, sy, sz) => {
    const cool = clamp((0.2 - ly) * 0.16, 0, 0.14);
    localColor.set('#f4f9ff').lerp(cloudCoolTint, cool);
    localColor.multiplyScalar(0.956 + surfaceCloudRng() * 0.036);
    unitPuffs.push({ x: lx, y: ly, z: lz, sx, sy, sz });
    localVector.set(lx * scale, ly * scale, lz * scale);
    localScale.set(sx * scale, sy * scale, sz * scale);
    localMatrix.compose(localVector, IDENTITY_Q, localScale);
    surfacePuffData.push({
      cloud,
      local: localMatrix.clone(),
      color: localColor.clone(),
    });
    cloud.puffCount += 1;
  };

  for (let i = 0; i < lobes; i++) {
    const t = -1 + (2 * i) / (lobes - 1);
    const radius =
      0.6 *
      (1 - 0.5 * Math.pow(Math.abs(t), 1.7)) *
      (0.9 + 0.2 * surfaceCloudRng());
    pushPuff(
      t * 1.18 + (surfaceCloudRng() - 0.5) * 0.07,
      0.03 + 0.33 * radius + (surfaceCloudRng() - 0.5) * 0.04,
      (surfaceCloudRng() - 0.5) * 0.26,
      radius * 1.04,
      radius * 0.8,
      radius * 0.88,
    );
  }
  for (let i = 0; i < topLobes; i++) {
    const radius = 0.42 + 0.14 * surfaceCloudRng();
    pushPuff(
      (i === 0 ? -0.32 : 0.27) + (surfaceCloudRng() - 0.5) * 0.12,
      0.36 + 0.12 * surfaceCloudRng() + 0.15 * radius,
      (surfaceCloudRng() - 0.5) * 0.22,
      radius,
      radius * 0.82,
      radius * 0.88,
    );
  }
  cloud.unitPuffs = unitPuffs;
  surfaceClouds.push(cloud);
}

for (let i = 0; i < SURFACE_CLOUD_COUNT; i++) registerSurfaceCloud(i);

const surfaceCloudMaterial = cloudMaterial.clone();
surfaceCloudMaterial.fog = false;
surfaceCloudMaterial.color.set('#f7fbff');
const surfaceCloudMesh = new THREE.InstancedMesh(
  cloudPuffGeometry,
  surfaceCloudMaterial,
  surfacePuffData.length,
);
surfaceCloudMesh.name = 'surface-clouds';
surfaceCloudMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
surfaceCloudMesh.frustumCulled = false;
surfaceCloudMesh.castShadow = false;
surfaceCloudMesh.receiveShadow = false;
for (let i = 0; i < surfacePuffData.length; i++) {
  surfaceCloudMesh.setColorAt(i, surfacePuffData[i].color);
}
if (surfaceCloudMesh.instanceColor) surfaceCloudMesh.instanceColor.needsUpdate = true;
planetRoot.add(surfaceCloudMesh);

function updateSurfaceClouds(time) {
  const timeScale = reduceMotion ? 0.35 : 1;
  for (let c = 0; c < surfaceClouds.length; c++) {
    const cloud = surfaceClouds[c];
    const orbit = cloud.orbitStart + time * cloud.speed * timeScale;
    const ca = Math.cos(orbit);
    const sa = Math.sin(orbit);
    surfaceDir
      .copy(cloud.dir0)
      .multiplyScalar(ca)
      .addScaledVector(cloud.tangent, sa)
      .normalize();
    surfaceTangent
      .copy(cloud.dir0)
      .multiplyScalar(-sa)
      .addScaledVector(cloud.tangent, ca)
      .normalize();
    surfaceThirdAxis.crossVectors(surfaceTangent, surfaceDir).normalize();
    surfaceBasisMatrix.makeBasis(surfaceTangent, surfaceDir, surfaceThirdAxis);
    surfacePoseQuat.setFromRotationMatrix(surfaceBasisMatrix);
    const altitude =
      cloud.altitude +
      Math.sin(time * cloud.wobbleSpeed + cloud.phase) * 0.012;
    surfacePosition.copy(surfaceDir).multiplyScalar(altitude);
    surfacePoseMatrix.compose(surfacePosition, surfacePoseQuat, ONE_SCALE);

    const start = cloud.firstPuff;
    const end = start + cloud.puffCount;
    for (let p = start; p < end; p++) {
      surfacePuffMatrix.multiplyMatrices(surfacePoseMatrix, surfacePuffData[p].local);
      surfaceCloudMesh.setMatrixAt(p, surfacePuffMatrix);
    }
  }
  surfaceCloudMesh.instanceMatrix.needsUpdate = true;
}

updateSurfaceClouds(0);

/* ================================================================== */
/* 小人与球面导航：点击地表 → 红旗 + 光圈 + 虚线 → 球面弧线行走             */
/* ================================================================== */

const characterNavigation = createCharacterNavigation({
  planetRoot,
  planetMesh,
  camera,
  canvas,
  planetRadius: PLANET_RADIUS,
  terrainHeightAt,
  startDirection: CHARACTER_START_DIRECTION.clone(),
  initialFaceHint: VIEW_FRONT,
  isReducedMotion: () => reduceMotion,
  riverAt: (direction) => nearestRiver(riverField, direction.x, direction.y, direction.z),
  compact,
  referenceTreeSize: TREE_SIZE,
  deferModelLoad: true,
});

/* ================================================================== */
/* 地标：配置驱动的球面落位（异步加载，不参与点击详情）                   */
/* ================================================================== */

/** 取落点处的地表色（直接采样附近球面顶点色），给建筑地基裙边用，使其与周围地形融为一体。 */
function landmarkGroundColor(direction) {
  const posAttr = planetMesh.geometry.getAttribute('position');
  const colAttr = planetMesh.geometry.getAttribute('color');
  if (posAttr && colAttr) {
    const K = 6;
    const bestDots = new Array(K).fill(-2);
    const bestIdx = new Array(K).fill(-1);
    const step = 2; // 顶点很多，隔点采样足够在球面找到最近顶点
    for (let i = 0; i < posAttr.count; i += step) {
      const px = posAttr.getX(i);
      const py = posAttr.getY(i);
      const pz = posAttr.getZ(i);
      const len = Math.hypot(px, py, pz) || 1;
      const dot = (px * direction.x + py * direction.y + pz * direction.z) / len;
      if (dot > bestDots[K - 1]) {
        let slot = K - 1;
        while (slot > 0 && dot > bestDots[slot - 1]) {
          bestDots[slot] = bestDots[slot - 1];
          bestIdx[slot] = bestIdx[slot - 1];
          slot -= 1;
        }
        bestDots[slot] = dot;
        bestIdx[slot] = i;
      }
    }
    let r = 0;
    let g = 0;
    let b = 0;
    let count = 0;
    for (let k = 0; k < K; k += 1) {
      const idx = bestIdx[k];
      if (idx < 0) continue;
      r += colAttr.getX(idx);
      g += colAttr.getY(idx);
      b += colAttr.getZ(idx);
      count += 1;
    }
    if (count > 0) return new THREE.Color(r / count, g / count, b / count);
  }
  const river = nearestRiver(riverField, direction.x, direction.y, direction.z);
  const dryness = desertMask(desertField, direction.x, direction.y, direction.z, 0.026);
  const sample = terrainSample(direction.x, direction.y, direction.z, river, dryness);
  const out = new THREE.Color();
  terrainTint(direction.x, direction.y, direction.z, sample, river, dryness, out);
  return out;
}

const landmarkSystem = createLandmarks({
  planetRoot,
  planetRadius: PLANET_RADIUS,
  terrainHeightAt,
  riverField,
  desertField,
  treeSamples,
  groundColorAt: landmarkGroundColor,
  compact,
  deferStart: true,
  onProgress: updateLandmarkProgress,
});

/* ================================================================== */
/* 交互：拖动自由旋转星球（带惯性）；视角视差、阻尼回弹、滚轮与双指缩放          */
/* ================================================================== */

const state = {
  zoom: 1,
  targetZoom: 1,
  dragging: false,
  dragId: null,
  pinch: null,
  pointers: new Map(),
  lastX: 0,
  lastY: 0,
  velX: 0,
  velY: 0,
  lastMoveAt: 0,
  lastMoveSeenAt: 0,
  tap: null,
  orbitDragId: null,
  orbitLastX: 0,
  orbitLastY: 0,
};

const planetStepY = new THREE.Quaternion();
const planetStepX = new THREE.Quaternion();
const planetStep = new THREE.Quaternion();

/* ================================================================== */
/* 点击建筑 → 相机平滑转到建筑正面 + 侧边详情面板                        */
/* ================================================================== */

const landmarkDetail = createLandmarkDetail({
  planetRoot,
  planetMesh,
  camera,
  canvas,
  landmarkSystem,
  panelEl: document.getElementById('landmark-panel'),
  reduceMotion,
  onViewUpdate(eye, center, focusRadius, active) {
    updateViewOcclusion(eye, center, focusRadius, active);
  },
  onEngage(entry) {
    dismissGuide();
    if (entry?.id) syncActiveLandmark(entry.id);
    state.velX = 0;
    state.velY = 0;
    state.dragging = false;
    state.dragId = null;
    state.pinch = null;
    state.orbitDragId = null;
    view.targetYaw = 0;
    view.targetPitch = 0;
    canvas.classList.remove('is-dragging');
  },
});

/* ================================================================== */
/* 首屏引导、地标图鉴与主题导览                                          */
/* ================================================================== */

const guideCardEl = document.getElementById('guide-card');
const exploreDockEl = document.querySelector('.explore-dock');
const explorePanelEl = document.getElementById('explore-panel');
const openExploreButton = document.getElementById('open-explore');
const closeExploreButton = document.getElementById('close-explore');
const routeListEl = document.getElementById('route-list');
const exploreGridEl = document.getElementById('explore-grid');

const ZONE_LABELS = {
  river: '黄河之滨',
  desert: '大漠丝路',
  'desert-edge': '沙海绿洲',
  grass: '草原陇地',
};

const TOUR_ROUTES = [
  {
    id: 'yellow-river',
    name: '黄河风情线',
    desc: '从“天下黄河第一桥”出发，沿黄河母亲、白塔山走到一碗兰州牛肉面。',
    ids: ['zhongshan-bridge', 'yellow-river-mother', 'white-pagoda-hill', 'lanzhou-beef-noodle'],
  },
  {
    id: 'silk-road',
    name: '丝路石窟线',
    desc: '敦煌莫高窟、鸣沙山月牙泉、嘉峪关到张掖七彩丹霞，一眼千年。',
    ids: ['mogao-caves', 'crescent-spring', 'jiayuguan-pass', 'zhangye-danxia'],
  },
  {
    id: 'ethnic-culture',
    name: '民族风情线',
    desc: '甘南石城扎尕那、道源仙山崆峒山与陇东庆阳环州故城。',
    ids: ['zhagana', 'kongtong-temple', 'qingyang-old-city'],
  },
];

let guideDismissed = false;
let guideAutoTimer = 0;
let exploreOpen = false;
let activeLandmarkId = null;

function dismissGuide() {
  if (guideDismissed) return;
  guideDismissed = true;
  if (guideAutoTimer) {
    clearTimeout(guideAutoTimer);
    guideAutoTimer = 0;
  }
  guideCardEl?.classList.add('is-hidden');
}

function showGuide() {
  if (!guideCardEl || guideDismissed) return;
  guideCardEl.classList.remove('is-hidden');
  if (guideAutoTimer) clearTimeout(guideAutoTimer);
  guideAutoTimer = window.setTimeout(dismissGuide, 26000);
}

function showExploreDock() {
  if (!exploreDockEl) return;
  exploreDockEl.hidden = false;
}

function setExplorePanel(open) {
  if (!explorePanelEl) return;
  exploreOpen = Boolean(open);
  explorePanelEl.classList.toggle('is-open', exploreOpen);
  explorePanelEl.setAttribute('aria-hidden', exploreOpen ? 'false' : 'true');
  if (exploreOpen) {
    explorePanelEl.removeAttribute('inert');
    openExploreButton?.setAttribute('aria-expanded', 'true');
    dismissGuide();
  } else {
    explorePanelEl.setAttribute('inert', '');
    openExploreButton?.setAttribute('aria-expanded', 'false');
  }
}

function baseLandmarkId(id) {
  if (!id) return null;
  const config = landmarkSystem?.config || [];
  if (config.some((spec) => spec.id === id && !spec.cloneOf)) return id;
  const spec = config.find((item) => item.id === id);
  return spec?.cloneOf || id;
}

function syncActiveLandmark(id) {
  activeLandmarkId = baseLandmarkId(id);
  const items = explorePanelEl ? explorePanelEl.querySelectorAll('[data-explore-id]') : [];
  for (const item of items) {
    const active = item.dataset.exploreId === activeLandmarkId;
    item.classList.toggle('is-active', active);
    if (active) item.setAttribute('aria-current', 'true');
    else item.removeAttribute('aria-current');
  }
}

function goToLandmark(id) {
  dismissGuide();
  setExplorePanel(false);
  const ok = landmarkDetail.focusById(id);
  if (ok) syncActiveLandmark(id);
  return ok;
}

function buildExploreContent() {
  if (!routeListEl || !exploreGridEl) return;
  const config = landmarkSystem?.config || [];
  const byId = new Map(config.map((spec) => [spec.id, spec]));
  const catalog = config.filter((spec) => !spec.cloneOf);

  routeListEl.textContent = '';
  for (const route of TOUR_ROUTES) {
    const card = document.createElement('article');
    card.className = 'route-card';
    const head = document.createElement('div');
    head.className = 'route-card__head';
    const name = document.createElement('strong');
    name.className = 'route-card__name';
    name.textContent = route.name;
    const count = document.createElement('span');
    count.className = 'route-card__count';
    count.textContent = `${route.ids.length} 站`;
    head.append(name, count);
    const desc = document.createElement('p');
    desc.className = 'route-card__desc';
    desc.textContent = route.desc;
    const stops = document.createElement('div');
    stops.className = 'route-card__stops';
    route.ids.forEach((id, index) => {
      const spec = byId.get(id);
      if (!spec) return;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'route-stop';
      button.dataset.exploreId = id;
      const badge = document.createElement('b');
      badge.textContent = String(index + 1);
      const label = document.createElement('span');
      label.textContent = spec.name;
      button.append(badge, label);
      button.addEventListener('click', () => goToLandmark(id));
      stops.appendChild(button);
    });
    card.append(head, desc, stops);
    routeListEl.appendChild(card);
  }

  exploreGridEl.textContent = '';
  for (const spec of catalog) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'explore-item';
    button.dataset.exploreId = spec.id;
    const title = document.createElement('strong');
    title.textContent = spec.name;
    const meta = document.createElement('small');
    meta.textContent = ZONE_LABELS[spec.zone] || '如意甘肃';
    button.append(title, meta);
    button.addEventListener('click', () => goToLandmark(spec.id));
    exploreGridEl.appendChild(button);
  }
  if (activeLandmarkId) syncActiveLandmark(activeLandmarkId);
}

function setupExploreUI() {
  buildExploreContent();
  if (openExploreButton) {
    openExploreButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      setExplorePanel(!exploreOpen);
    });
  }
  if (closeExploreButton) {
    closeExploreButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      setExplorePanel(false);
    });
  }
  const guideCloseButtons = document.querySelectorAll('[data-guide-close]');
  for (const button of guideCloseButtons) {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      dismissGuide();
    });
  }
  window.addEventListener(
    'pointerdown',
    (event) => {
      if (!guideCardEl || guideDismissed) return;
      if (guideCardEl.contains(event.target)) return;
      dismissGuide();
    },
    { capture: true, passive: true },
  );
  canvas.addEventListener(
    'pointerdown',
    () => {
      if (exploreOpen) setExplorePanel(false);
    },
    { capture: true, passive: true },
  );
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && exploreOpen) setExplorePanel(false);
  });
}

setupExploreUI();

function rotatePlanet(angleY, angleX) {
  planetStepY.setFromAxisAngle(Y_AXIS, angleY);
  planetStepX.setFromAxisAngle(X_AXIS, angleX);
  planetStep.copy(planetStepX).multiply(planetStepY);
  planetRoot.quaternion.premultiply(planetStep).normalize();
  renderer.shadowMap.needsUpdate = true;
}

function viewSensitivity() {
  return TUNING.dragSensitivity / Math.max(1, Math.max(viewportWidth, viewportHeight));
}

function addViewParallax(angleY, angleX) {
  view.targetYaw = clamp(
    view.targetYaw - angleY,
    -TUNING.maxYawRad,
    TUNING.maxYawRad,
  );
  view.targetPitch = clamp(
    view.targetPitch + angleX,
    -TUNING.maxPitchRad,
    TUNING.maxPitchRad,
  );
}

function pointerDistance() {
  const iterator = state.pointers.values();
  const first = iterator.next().value;
  const second = iterator.next().value;
  if (!first || !second) return 1;
  return Math.max(1, Math.hypot(first.x - second.x, first.y - second.y));
}

function clearInteraction() {
  state.pointers.clear();
  state.dragging = false;
  state.dragId = null;
  state.pinch = null;
  state.tap = null;
  state.velX = 0;
  state.velY = 0;
  view.targetYaw = 0;
  view.targetPitch = 0;
  canvas.classList.remove('is-dragging');
}

canvas.addEventListener('pointerdown', (event) => {
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  event.preventDefault();
  try {
    canvas.setPointerCapture(event.pointerId);
  } catch (error) {
    /* 某些浏览器在合成事件下不支持捕获，不影响拖拽。 */
  }
  state.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

  if (state.pointers.size === 1) {
    state.tap = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      moved: false,
      multi: false,
    };
    state.pinch = null;
    state.orbitDragId = null;
    if (landmarkDetail.isEngaged()) {
      // 飞入 / 回景动画期间不响应自由旋转；已聚焦在建筑正面时允许拖动绕建筑旋转。
      state.dragging = false;
      state.dragId = null;
      if (landmarkDetail.canOrbit()) {
        state.orbitDragId = event.pointerId;
        state.orbitLastX = event.clientX;
        state.orbitLastY = event.clientY;
        canvas.classList.add('is-dragging');
      } else {
        state.orbitDragId = null;
      }
    } else {
      state.dragging = true;
      state.dragId = event.pointerId;
      state.lastX = event.clientX;
      state.lastY = event.clientY;
      state.lastMoveAt = event.timeStamp;
      state.lastMoveSeenAt = performance.now();
      state.velX = 0;
      state.velY = 0;
      canvas.classList.add('is-dragging');
    }
  } else if (state.pointers.size === 2) {
    if (state.tap) state.tap.multi = true;
    state.dragging = false;
    state.dragId = null;
    state.orbitDragId = null;
    canvas.classList.remove('is-dragging');
    state.velX = 0;
    state.velY = 0;
    state.pinch = landmarkDetail.isEngaged()
      ? null
      : {
          distance: pointerDistance(),
          zoom: state.targetZoom,
        };
  }
});

canvas.addEventListener('pointermove', (event) => {
  const tracked = state.pointers.get(event.pointerId);
  if (!tracked) return;
  tracked.x = event.clientX;
  tracked.y = event.clientY;
  if (
    state.tap &&
    state.tap.id === event.pointerId &&
    !state.tap.moved &&
    Math.hypot(event.clientX - state.tap.x, event.clientY - state.tap.y) > 6
  ) {
    state.tap.moved = true;
  }

  if (state.orbitDragId === event.pointerId && state.pointers.size === 1) {
    event.preventDefault();
    const dx = event.clientX - state.orbitLastX;
    const dy = event.clientY - state.orbitLastY;
    state.orbitLastX = event.clientX;
    state.orbitLastY = event.clientY;
    landmarkDetail.dragOrbit(dx, dy);
    return;
  }

  if (state.pinch && state.pointers.size >= 2) {
    event.preventDefault();
    const distance = pointerDistance();
    state.targetZoom = clamp(
      (state.pinch.zoom * state.pinch.distance) / distance,
      MIN_ZOOM,
      MAX_ZOOM,
    );
    return;
  }

  if (!state.dragging || event.pointerId !== state.dragId) return;
  event.preventDefault();

  const dx = event.clientX - state.lastX;
  const dy = event.clientY - state.lastY;
  const now = event.timeStamp;
  const elapsed = Math.max((now - state.lastMoveAt) / 1000, 0.001);
  const sensitivity = viewSensitivity();
  const angleY = dx * sensitivity;
  const angleX = dy * sensitivity;

  rotatePlanet(angleY, angleX);
  addViewParallax(angleY, angleX);

  // 在事件到达时立即给出一点反馈，其余位移由每帧阻尼插值平滑补齐。
  view.yaw += (view.targetYaw - view.yaw) * 0.16;
  view.pitch += (view.targetPitch - view.pitch) * 0.16;

  const instantVelX = clamp(angleY / elapsed, -14, 14);
  const instantVelY = clamp(angleX / elapsed, -14, 14);
  state.velX = state.velX * 0.52 + instantVelX * 0.48;
  state.velY = state.velY * 0.52 + instantVelY * 0.48;
  state.lastX = event.clientX;
  state.lastY = event.clientY;
  state.lastMoveAt = now;
  state.lastMoveSeenAt = performance.now();
});

function releasePointer(event) {
  if (!state.pointers.has(event.pointerId)) return;
  const tap = state.tap;
  const isTap = Boolean(
    tap &&
      tap.id === event.pointerId &&
      !tap.moved &&
      !tap.multi &&
      state.pointers.size === 1 &&
      event.type === 'pointerup',
  );
  state.tap = null;
  state.pointers.delete(event.pointerId);
  if (event.pointerId === state.orbitDragId) {
    state.orbitDragId = null;
    canvas.classList.remove('is-dragging');
  }
  try {
    if (canvas.hasPointerCapture(event.pointerId)) {
      canvas.releasePointerCapture(event.pointerId);
    }
  } catch (error) {
    /* 捕获已自动释放时忽略。 */
  }

  if (state.pinch) {
    if (state.pointers.size < 2) {
      state.pinch = null;
      if (state.pointers.size === 1) {
        const iterator = state.pointers.entries().next().value;
        const [id, point] = iterator;
        state.dragId = id;
        state.dragging = true;
        state.lastX = point.x;
        state.lastY = point.y;
        state.lastMoveAt = event.timeStamp;
        state.lastMoveSeenAt = performance.now();
        state.velX = 0;
        state.velY = 0;
      } else {
        state.dragging = false;
        state.dragId = null;
        canvas.classList.remove('is-dragging');
      }
    }
    return;
  }

  if (event.pointerId === state.dragId) {
    state.dragging = false;
    state.dragId = null;
    if (
      event.type === 'pointercancel' ||
      performance.now() - state.lastMoveSeenAt > 360
    ) {
      state.velX = 0;
      state.velY = 0;
    }
    canvas.classList.remove('is-dragging');
  }
  if (isTap) {
    const consumed = landmarkDetail.handleTap(event.clientX, event.clientY);
    if (!consumed) characterNavigation.handleTap(event.clientX, event.clientY);
  }
}

canvas.addEventListener('pointerup', releasePointer);
canvas.addEventListener('pointercancel', releasePointer);
canvas.addEventListener('lostpointercapture', (event) => {
  if (state.pointers.has(event.pointerId)) releasePointer(event);
});

canvas.addEventListener('wheel', (event) => {
  event.preventDefault();
  if (landmarkDetail.isEngaged()) return;
  const unit = event.deltaMode === 1 ? 22 : event.deltaMode === 2 ? 240 : 1;
  const delta = clamp(event.deltaY * unit, -180, 180);
  state.targetZoom = clamp(
    state.targetZoom * Math.exp(delta * 0.00125),
    MIN_ZOOM,
    MAX_ZOOM,
  );
}, { passive: false });

let gestureStartZoom = 1;
canvas.addEventListener('gesturestart', (event) => {
  event.preventDefault();
  gestureStartZoom = state.targetZoom;
});
canvas.addEventListener('gesturechange', (event) => {
  event.preventDefault();
  if (landmarkDetail.isEngaged()) return;
  const scale = Math.max(0.01, event.scale || 1);
  state.targetZoom = clamp(gestureStartZoom / scale, MIN_ZOOM, MAX_ZOOM);
});
canvas.addEventListener('gestureend', (event) => event.preventDefault());
canvas.addEventListener('contextmenu', (event) => event.preventDefault());
canvas.addEventListener('dragstart', (event) => event.preventDefault());
window.addEventListener('blur', clearInteraction);

/* ================================================================== */
/* 尺寸与循环                                                           */
/* ================================================================== */

/**
 * 分层视差：所有背景层都绕相机当前位置摆动，因此屏幕上的移动方向一致；
 * nearCloud > midCloud > farCloud > sky，分别对应各自独立的跟随系数。
 */
function applyViewToRigs() {
  const cameraZ = camera.position.z;
  skyRig.position.set(0, 0, cameraZ);
  skyDome.position.set(0, 0, -cameraZ);
  starField.position.set(0, 0, -cameraZ);
  skyRig.rotation.set(
    -view.pitch * TUNING.follow.sky,
    view.yaw * TUNING.follow.sky,
    0,
  );
  for (let i = 0; i < cloudLayers.length; i++) {
    const layer = cloudLayers[i];
    layer.follow =
      layer.key === 'far'
        ? TUNING.follow.farCloud
        : layer.key === 'mid'
          ? TUNING.follow.midCloud
          : TUNING.follow.nearCloud;
    layer.rig.position.set(0, 0, cameraZ);
    layer.mesh.position.set(0, 0, -cameraZ);
    layer.rig.rotation.set(
      -view.pitch * layer.follow,
      view.yaw * layer.follow,
      0,
    );
  }
}

function resizeRenderer() {
  viewportWidth = Math.max(1, window.innerWidth);
  viewportHeight = Math.max(1, window.innerHeight);
  aspect = viewportWidth / viewportHeight;

  const cap = 1.5;
  const pixelRatio = Math.max(
    0.8,
    Math.min(window.devicePixelRatio || 1, cap) * adaptiveScale,
  );
  renderer.setPixelRatio(pixelRatio);
  renderer.setSize(viewportWidth, viewportHeight, false);
  const pointScale = (viewportHeight * renderer.getPixelRatio()) / (2 * TAN_HALF_FOV);
  splashMaterial.uniforms.uPointScale.value = pointScale;
  starMaterial.uniforms.uPointScale.value = pointScale;

  camera.aspect = aspect;
  camera.updateProjectionMatrix();

  baseDistance = computeBaseDistance(aspect);
  camera.position.set(0, 0, baseDistance * state.zoom);
  if (clouds.length) {
    if (Math.abs(aspect - cloudLayoutAspect) / cloudLayoutAspect > 0.01) {
      layoutAllClouds();
    } else {
      refreshCloudSpans();
    }
  }
  applyViewToRigs();
}

window.addEventListener('resize', resizeRenderer, { passive: true });
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', resizeRenderer, { passive: true });
}

resizeRenderer();

function cloudClearanceAudit() {
  scene.updateMatrixWorld(true);
  const radius = planetMesh.geometry.boundingSphere.radius * planetRoot.scale.x;
  const instance = new THREE.Matrix4();
  const world = new THREE.Matrix4();
  const center = new THREE.Vector3();
  const scale = new THREE.Vector3();
  let minGap = Infinity;
  let intersections = 0;
  const offenders = [];
  const auditGroup = (name, mesh) => {
    for (let p = 0; p < mesh.count; p++) {
      mesh.getMatrixAt(p, instance);
      world.multiplyMatrices(mesh.matrixWorld, instance);
      center.setFromMatrixPosition(world);
      scale.setFromMatrixScale(world);
      const gap = center.length() - Math.max(scale.x, scale.y, scale.z) - radius;
      if (gap < minGap) minGap = gap;
      if (gap < 0) {
        intersections += 1;
        if (offenders.length < 8) offenders.push({ group: name, puff: p, gap: +gap.toFixed(3) });
      }
    }
  };
  for (const layer of cloudLayers) auditGroup(layer.key, layer.mesh);
  auditGroup('surface', surfaceCloudMesh);
  return { radius, minGap: +minGap.toFixed(4), intersections, offenders };
}

// 初始朝向：让高地区、一段 S 形黄河和疏密有致的树林同时落在正面视线中。
// 之后星球只响应拖动与惯性，静止时不会自动旋转。
const INITIAL_QUATERNION = new THREE.Quaternion(
  -0.17205,
  0.504997,
  0.218909,
  0.816979,
).normalize();
planetRoot.quaternion.copy(INITIAL_QUATERNION);

let lastFrameTime = performance.now();
let elapsedTime = 0;
let firstFrameRendered = false;
let startupAssetsStarted = false;
const startupTimes = {
  firstFrameAt: null,
  assetsStartedAt: null,
  landmarksReadyAt: null,
};
let lastWindShadowTime = -1;
let windShadowRefreshCount = 0;
let windShadowEnabled = true;

/**
 * 第一帧先让用户看到完整的静态星球；之后的帧再开始下载 / 解析角色与地标。
 * 模型进里程碑与进度条同步，最后一个地标成功（或兜底）后自动淡出进度显示。
 */
function startDeferredAssets() {
  if (startupAssetsStarted) return;
  startupAssetsStarted = true;
  startupTimes.assetsStartedAt = performance.now();
  if (bootScreen) bootScreen.classList.add('is-hidden');
  if (loadProgress) loadProgress.hidden = false;
  const initial = landmarkSystem.getState();
  updateLandmarkProgress({ loaded: initial.loaded, total: initial.total });

  characterNavigation.startLoadingModels();
  Promise.resolve(landmarkSystem.start())
    .then(() => {
      const stateAfterLoad = landmarkSystem.getState();
      startupTimes.landmarksReadyAt = performance.now();
      updateLandmarkProgress({
        loaded: stateAfterLoad.loaded,
        total: stateAfterLoad.total,
      });
      showExploreDock();
      setTimeout(showGuide, reduceMotion ? 0 : 480);
      if (!loadProgress) return;
      loadProgress.classList.add('is-done');
      setTimeout(() => {
        loadProgress.hidden = true;
      }, reduceMotion ? 0 : 420);
    })
    .catch((error) => {
      console.error('地标延后加载失败：', error);
      showExploreDock();
      showGuide();
      if (loadProgress) loadProgress.hidden = true;
    });
}

function monitorPerformance(dt) {
  if (perfWarmup < 45) {
    perfWarmup += 1;
    return;
  }
  if (qualityReductions >= 2) return;

  perfFrames += 1;
  perfTime += dt;
  if (perfFrames < 75) return;

  const average = perfTime / perfFrames;
  perfFrames = 0;
  perfTime = 0;
  if (average > 0.026) {
    adaptiveScale *= 0.8;
    qualityReductions += 1;
    resizeRenderer();
  }
}

/* ================================================================== */
/* 飞鸟群：时不时有一小群深色剪影从星球前方或后方飞过                     */
/* ================================================================== */

const BIRD_FLOCK_SLOTS = 3;
const BIRD_MAX_COUNT = 9;
const birdMaterial = new THREE.MeshBasicMaterial({
  color: 0x1c2430,
  side: THREE.DoubleSide,
  fog: false,
});

function createBirdWingGeometry() {
  const shape = new THREE.Shape();
  shape.moveTo(0, 0.02);
  shape.quadraticCurveTo(0.32, 0.035, 0.98, 0.3);
  shape.quadraticCurveTo(0.64, 0.31, 0.42, 0.22);
  shape.quadraticCurveTo(0.18, 0.14, 0, 0.14);
  shape.lineTo(0, 0.02);
  return new THREE.ShapeGeometry(shape, 6);
}

const birdWingGeometry = createBirdWingGeometry();
const birdBodyGeometry = new THREE.ConeGeometry(0.095, 0.44, 4, 1);
const birdFlocks = [];
let birdNextSpawnAt = 1.5;
let birdTotalSpawned = 0;

function createBirdObject() {
  const group = new THREE.Group();
  const rightWing = new THREE.Mesh(birdWingGeometry, birdMaterial);
  const leftWing = new THREE.Mesh(birdWingGeometry, birdMaterial);
  leftWing.scale.x = -1;
  const body = new THREE.Mesh(birdBodyGeometry, birdMaterial);
  body.rotation.z = -Math.PI / 2;
  group.add(rightWing, leftWing, body);
  return { group, leftWing, rightWing, body };
}

for (let i = 0; i < BIRD_FLOCK_SLOTS; i += 1) {
  const group = new THREE.Group();
  group.name = `bird-flock-${i}`;
  group.visible = false;
  scene.add(group);
  const birds = [];
  for (let j = 0; j < BIRD_MAX_COUNT; j += 1) {
    const bird = createBirdObject();
    bird.group.visible = false;
    group.add(bird.group);
    birds.push(bird);
  }
  birdFlocks.push({
    group,
    birds,
    active: false,
    behind: true,
    direction: 1,
    startX: 0,
    endX: 0,
    baseY: 0,
    baseZ: 0,
    elapsed: 0,
    duration: 12,
    bobAmp: 0.2,
    bobPhase: 0,
    bobFreq: 0.5,
    swayZ: 0.2,
    tilt: 0,
  });
}

function spawnBirdFlock(options = {}) {
  let slot = birdFlocks.find((flock) => !flock.active);
  if (!slot && options.force) slot = birdFlocks[0];
  if (!slot) return null;
  if (slot.active) {
    slot.active = false;
    slot.group.visible = false;
  }

  const behind =
    options.behind !== undefined ? Boolean(options.behind) : Math.random() < 0.56;
  const direction =
    options.direction !== undefined
      ? options.direction < 0
        ? -1
        : 1
      : Math.random() < 0.5
        ? 1
        : -1;
  const cameraZ = Math.max(6, camera.position.z);
  const planeZ = behind ? -(5.0 + Math.random() * 3.4) : 4.8 + Math.random() * 2.4;
  const distance = Math.max(6, cameraZ - planeZ);
  const tanHalfFov = Math.tan(THREE.MathUtils.degToRad(CAMERA_FOV * 0.5));
  const halfHeight = tanHalfFov * distance;
  const aspect = camera.aspect || viewportWidth / Math.max(1, viewportHeight);
  const halfWidth = halfHeight * aspect;

  const depthScale = behind ? 1.55 : 0.9;
  const count = behind
    ? 7 + Math.floor(Math.random() * 3)
    : 6 + Math.floor(Math.random() * 3);
  const spacingX = behind ? 0.2 + Math.random() * 0.07 : 0.105 + Math.random() * 0.045;
  const spacingY = behind ? 0.105 + Math.random() * 0.05 : 0.062 + Math.random() * 0.03;
  const baseScale = (0.084 + Math.random() * 0.018) * depthScale;
  const flapBaseSpeed = 5.2 + Math.random() * 1.7;
  const tiltBase = (Math.random() - 0.5) * 0.08;

  for (let i = 0; i < BIRD_MAX_COUNT; i += 1) {
    const bird = slot.birds[i];
    const visible = i < count;
    bird.group.visible = visible;
    if (!visible) continue;
    const rank = Math.ceil(i / 2);
    const side = i === 0 ? 0 : i % 2 === 1 ? 1 : -1;
    const jitterX = (Math.random() - 0.5) * spacingX * 0.5;
    const jitterY = (Math.random() - 0.5) * spacingY * 0.55;
    bird.group.position.set(
      -rank * spacingX * 0.9 + jitterX,
      side * rank * spacingY * 0.62 + jitterY,
      (Math.random() - 0.5) * 0.2 + (behind ? rank * 0.045 : 0),
    );
    const scale = baseScale * (0.86 + Math.random() * 0.28) * (i === 0 ? 1.08 : 1);
    bird.group.scale.setScalar(scale);
    bird.baseTilt = (Math.random() - 0.5) * 0.24;
    bird.group.rotation.set(
      (Math.random() - 0.5) * 0.2,
      (Math.random() - 0.5) * 0.35,
      bird.baseTilt,
    );
    bird.phase = Math.random() * TAU;
    bird.flapSpeed = flapBaseSpeed * (0.88 + Math.random() * 0.24);
    bird.flapAmp = 0.4 + Math.random() * 0.12;
    bird.wingBase = 0.26 + Math.random() * 0.08;
  }

  const maxRank = count > 1 ? Math.ceil((count - 1) / 2) : 0;
  const flockHalfWidth = maxRank * spacingX * 0.9 + baseScale * 1.2;
  const startX = -direction * (halfWidth + flockHalfWidth + 0.8);
  const endX = -startX;
  const altitude =
    options.y !== undefined
      ? Number(options.y)
      : (Math.random() * 0.86 - 0.38) * halfHeight;
  const duration =
    options.duration !== undefined
      ? Number(options.duration)
      : behind
        ? 13 + Math.random() * 5
        : 10.5 + Math.random() * 4.5;

  slot.active = true;
  slot.behind = behind;
  slot.direction = direction;
  slot.startX = startX;
  slot.endX = endX;
  slot.baseY = altitude;
  slot.baseZ = planeZ;
  slot.elapsed =
    options.progress !== undefined
      ? clamp(Number(options.progress), 0, 0.98) * duration
      : 0;
  slot.duration = duration;
  slot.bobAmp = halfHeight * (0.025 + Math.random() * 0.03);
  slot.bobPhase = Math.random() * TAU;
  slot.bobFreq = 0.42 + Math.random() * 0.25;
  slot.swayZ = 0.14 + Math.random() * 0.2;
  slot.tilt = tiltBase;
  slot.group.position.set(startX, altitude, planeZ);
  slot.group.scale.set(direction, 1, 1);
  slot.group.rotation.set(0, 0, 0);
  slot.group.visible = true;
  birdTotalSpawned += 1;
  return slot;
}

function updateBirdFlocks(dt, time) {
  let activeCount = 0;
  for (const slot of birdFlocks) {
    if (!slot.active) continue;
    activeCount += 1;
    slot.elapsed += dt;
    const k = slot.elapsed / slot.duration;
    if (k >= 1) {
      slot.active = false;
      slot.group.visible = false;
      continue;
    }
    const x = slot.startX + (slot.endX - slot.startX) * k;
    const y = slot.baseY + Math.sin(slot.elapsed * slot.bobFreq + slot.bobPhase) * slot.bobAmp;
    const z = slot.baseZ + Math.sin(slot.elapsed * 0.31 + slot.bobPhase * 1.7) * slot.swayZ;
    slot.group.position.set(x, y, z);
    slot.group.rotation.z =
      slot.tilt + Math.sin(slot.elapsed * 0.4 + slot.bobPhase) * 0.035;
    for (const bird of slot.birds) {
      if (!bird.group.visible) continue;
      const flap =
        bird.wingBase + Math.sin(slot.elapsed * bird.flapSpeed + bird.phase) * bird.flapAmp;
      bird.rightWing.rotation.z = flap;
      bird.leftWing.rotation.z = -flap;
      bird.group.rotation.z =
        bird.baseTilt +
        Math.sin(slot.elapsed * bird.flapSpeed * 0.5 + bird.phase) * 0.1;
    }
  }

  // 建筑近景时相机离球面很近，不生成新鸟群；回到总览后再继续。
  const inOverview = camera.position.length() > 8.5;
  if (time >= birdNextSpawnAt) {
    if (activeCount < 2 && inOverview) {
      spawnBirdFlock();
      birdNextSpawnAt = time + 5.5 + Math.random() * 5.5;
    } else if (!inOverview) {
      birdNextSpawnAt = time + 2.0;
    }
  }
}

/* ================================================================== */
/* 四季系统：春 / 夏 / 秋 / 冬，2.4s 平滑过渡、自动轮播与分季节视觉         */
/* ================================================================== */

const SEASON_ORDER = ['spring', 'summer', 'autumn', 'winter'];
const SEASON_TRANSITION_SECONDS = 2.4;
const SEASON_AUTO_INTERVAL = 12;
const SEASON_LABELS = { spring: '春天', summer: '夏天', autumn: '秋天', winter: '冬天' };

const SEASON_PRESETS = {
  spring: {
    weights: [1, 0, 0, 0],
    skyBottom: new THREE.Color('#fff7ef'),
    skyMid: new THREE.Color('#d8effc'),
    skyTop: new THREE.Color('#85c6ef'),
    skyWarm: new THREE.Color('#ffe0d0'),
    skyGlow: new THREE.Color('#fff7e4'),
    atmoTop: new THREE.Color('#7dc7f1'),
    atmoBottom: new THREE.Color('#d6eef9'),
    fogColor: new THREE.Color('#e2f1f7'),
    fogDensity: 0.022,
    exposure: 1.04,
    hemiSky: new THREE.Color('#eef4ff'),
    hemiGround: new THREE.Color('#ffe4cc'),
    hemiIntensity: 1.64,
    sunColor: new THREE.Color('#ffd9a8'),
    sunIntensity: 2.68,
    fillColor: new THREE.Color('#ffeade'),
    fillIntensity: 0.56,
    cloud: new THREE.Color('#ffffff'),
    surfaceCloud: new THREE.Color('#fbfdff'),
    snow: 0,
    freeze: 0,
    bloom: 1.04,
    leafPresence: 1,
  },
  summer: {
    weights: [0, 1, 0, 0],
    skyBottom: new THREE.Color('#fffdf8'),
    skyMid: new THREE.Color('#d6eefb'),
    skyTop: new THREE.Color('#82c2ef'),
    skyWarm: new THREE.Color('#ffe5cf'),
    skyGlow: new THREE.Color('#fff8e8'),
    atmoTop: new THREE.Color('#76c3f2'),
    atmoBottom: new THREE.Color('#cbe8f8'),
    fogColor: new THREE.Color('#d7ecfa'),
    fogDensity: 0.024,
    exposure: 1.02,
    hemiSky: new THREE.Color('#e7f1ff'),
    hemiGround: new THREE.Color('#ffe2b5'),
    hemiIntensity: 1.62,
    sunColor: new THREE.Color('#ffd6a6'),
    sunIntensity: 2.75,
    fillColor: new THREE.Color('#ffe9cf'),
    fillIntensity: 0.55,
    cloud: new THREE.Color('#ffffff'),
    surfaceCloud: new THREE.Color('#f7fbff'),
    snow: 0,
    freeze: 0,
    bloom: 1,
    leafPresence: 1,
  },
  autumn: {
    weights: [0, 0, 1, 0],
    skyBottom: new THREE.Color('#fff2dc'),
    skyMid: new THREE.Color('#f1e0c7'),
    skyTop: new THREE.Color('#8fb6d8'),
    skyWarm: new THREE.Color('#ffcc94'),
    skyGlow: new THREE.Color('#ffe2b5'),
    atmoTop: new THREE.Color('#8fb3d2'),
    atmoBottom: new THREE.Color('#f2d9b8'),
    fogColor: new THREE.Color('#eadfce'),
    fogDensity: 0.026,
    exposure: 1.0,
    hemiSky: new THREE.Color('#fff1dd'),
    hemiGround: new THREE.Color('#d6a66e'),
    hemiIntensity: 1.55,
    sunColor: new THREE.Color('#ffb877'),
    sunIntensity: 2.52,
    fillColor: new THREE.Color('#ffd9b5'),
    fillIntensity: 0.5,
    cloud: new THREE.Color('#fff2e2'),
    surfaceCloud: new THREE.Color('#fff4e6'),
    snow: 0,
    freeze: 0.1,
    bloom: 0.52,
    leafPresence: 0.8,
  },
  winter: {
    weights: [0, 0, 0, 1],
    skyBottom: new THREE.Color('#e9f2f8'),
    skyMid: new THREE.Color('#bcd2e6'),
    skyTop: new THREE.Color('#7f9fc2'),
    skyWarm: new THREE.Color('#f1e6da'),
    skyGlow: new THREE.Color('#fffaf0'),
    atmoTop: new THREE.Color('#8fb0cf'),
    atmoBottom: new THREE.Color('#d6e6f2'),
    fogColor: new THREE.Color('#dbe8f2'),
    fogDensity: 0.027,
    exposure: 1.02,
    hemiSky: new THREE.Color('#e3efff'),
    hemiGround: new THREE.Color('#c2d2de'),
    hemiIntensity: 1.58,
    sunColor: new THREE.Color('#fff0dd'),
    sunIntensity: 2.5,
    fillColor: new THREE.Color('#cfe1ff'),
    fillIntensity: 0.46,
    cloud: new THREE.Color('#e4edf6'),
    surfaceCloud: new THREE.Color('#edf3f9'),
    snow: 1,
    freeze: 1,
    bloom: 0,
    leafPresence: 0.26,
  },
};

function cloneSeasonParams(source) {
  const out = {};
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (value && value.isColor) out[key] = value.clone();
    else if (Array.isArray(value)) out[key] = value.slice();
    else out[key] = value;
  }
  return out;
}

function lerpSeasonParams(from, to, k, out) {
  for (const key of Object.keys(to)) {
    const b = to[key];
    const a = from[key];
    if (b && b.isColor) {
      if (!out[key] || !out[key].isColor) out[key] = b.clone();
      out[key].copy(a).lerp(b, k);
    } else if (Array.isArray(b)) {
      if (!Array.isArray(out[key])) out[key] = b.slice();
      for (let i = 0; i < b.length; i += 1) out[key][i] = a[i] + (b[i] - a[i]) * k;
    } else {
      out[key] = a + (b - a) * k;
    }
  }
  return out;
}

function seasonHash01(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}

function resolveSeasonByMonth() {
  // 参赛展示默认落在草木最繁盛的夏天，让首屏色彩更饱满；
  // 仍可通过 ?season=spring|summer|autumn|winter 指定初始季节。
  try {
    const requested = new URLSearchParams(window.location.search).get('season');
    if (requested && SEASON_PRESETS[requested]) return requested;
  } catch {
    // 忽略异常 URL 参数
  }
  return 'summer';
}

/* ---- 树木 / 草地 / 花朵的季节颜色与形态（只预计算一次） ---- */

function writeSeasonColor(target, itemIndex, seasonIndex, color) {
  const offset = (itemIndex * 4 + seasonIndex) * 3;
  target[offset] = color.r;
  target[offset + 1] = color.g;
  target[offset + 2] = color.b;
}

const seasonCrownColors = new Float32Array(treeBatches.clusters.length * 4 * 3);
const seasonLeafColors = new Float32Array(treeBatches.leaves.length * 4 * 3);

for (let t = 0; t < treeRanges.length; t += 1) {
  const range = treeRanges[t];
  const type = range.type || 'round';
  const h = seasonHash01(t + 1);
  const h2 = seasonHash01(t + 41.7);
  let blossomHex = null;
  if (type !== 'pine' && h < 0.36) blossomHex = h2 < 0.5 ? '#f5b9c9' : '#f8dbe0';
  const blossomColor = blossomHex ? new THREE.Color(blossomHex) : null;
  const springGreen = new THREE.Color('#9ccf63');

  let autumnHex;
  if (type === 'pine') autumnHex = h < 0.28 ? '#9a7c42' : '#4f7b57';
  else if (type === 'slender') autumnHex = h < 0.44 ? '#e7b34e' : h < 0.78 ? '#de8f3a' : '#d36e35';
  else if (h > 0.9) autumnHex = '#7d9f55';
  else autumnHex = h < 0.34 ? '#e8b34c' : h < 0.62 ? '#de8a3a' : h < 0.85 ? '#cf6638' : '#bb4c36';
  const autumnTarget = new THREE.Color(autumnHex);
  const winterTarget = new THREE.Color(type === 'pine' ? '#6f8f87' : '#a7b2a5');
  const winterMix = type === 'pine' ? 0.46 : 0.64;

  for (let i = range.clusterStart; i < range.clusterEnd; i += 1) {
    const base = treeBatches.clusters[i].color;
    const lum = base.r * 0.299 + base.g * 0.587 + base.b * 0.114;
    const variation = 0.88 + seasonHash01(i * 3.171 + 7.7) * 0.24;
    const springCol = base
      .clone()
      .lerp(blossomColor || springGreen, blossomColor ? 0.58 : 0.36)
      .multiplyScalar(1.07);
    const autumnCol = autumnTarget
      .clone()
      .multiplyScalar(clamp(0.72 + lum * 0.62, 0.72, 1.08) * variation);
    const winterCol = base.clone().lerp(winterTarget, winterMix).multiplyScalar(0.95);
    writeSeasonColor(seasonCrownColors, i, 0, springCol);
    writeSeasonColor(seasonCrownColors, i, 1, base);
    writeSeasonColor(seasonCrownColors, i, 2, autumnCol);
    writeSeasonColor(seasonCrownColors, i, 3, winterCol);
  }

  for (let i = range.leafStart; i < range.leafEnd; i += 1) {
    const base = treeBatches.leaves[i].color;
    const lum = base.r * 0.299 + base.g * 0.587 + base.b * 0.114;
    const variation = 0.9 + seasonHash01(i * 2.713 + 19.3) * 0.22;
    const springCol = base
      .clone()
      .lerp(blossomColor || springGreen, blossomColor ? 0.78 : 0.42)
      .multiplyScalar(1.08);
    const autumnCol = autumnTarget
      .clone()
      .multiplyScalar(clamp(0.74 + lum * 0.64, 0.74, 1.1) * variation);
    const winterCol = base.clone().lerp(winterTarget, winterMix).multiplyScalar(0.94);
    writeSeasonColor(seasonLeafColors, i, 0, springCol);
    writeSeasonColor(seasonLeafColors, i, 1, base);
    writeSeasonColor(seasonLeafColors, i, 2, autumnCol);
    writeSeasonColor(seasonLeafColors, i, 3, winterCol);
  }
}

const seasonGrassColors = new Float32Array(grassItems.length * 4 * 3);
{
  const springTarget = new THREE.Color('#a8cf64');
  const autumnTarget = new THREE.Color('#c7a458');
  const winterTarget = new THREE.Color('#d7e1d4');
  for (let i = 0; i < grassItems.length; i += 1) {
    const base = grassItems[i].color;
    const springCol = base.clone().lerp(springTarget, 0.42).multiplyScalar(1.08);
    const autumnCol = base
      .clone()
      .lerp(autumnTarget, 0.7)
      .multiplyScalar(0.94 + seasonHash01(i * 1.37) * 0.14);
    const winterCol = base.clone().lerp(winterTarget, 0.68).multiplyScalar(0.98);
    writeSeasonColor(seasonGrassColors, i, 0, springCol);
    writeSeasonColor(seasonGrassColors, i, 1, base);
    writeSeasonColor(seasonGrassColors, i, 2, autumnCol);
    writeSeasonColor(seasonGrassColors, i, 3, winterCol);
  }
}

function applySeasonInstanceColorBuffer(attribute, precomputed, count, w) {
  if (!attribute) return;
  const out = attribute.array;
  const w0 = w[0];
  const w1 = w[1];
  const w2 = w[2];
  const w3 = w[3];
  for (let i = 0; i < count; i += 1) {
    const o = i * 3;
    const p = i * 12;
    out[o] = precomputed[p] * w0 + precomputed[p + 3] * w1 + precomputed[p + 6] * w2 + precomputed[p + 9] * w3;
    out[o + 1] =
      precomputed[p + 1] * w0 + precomputed[p + 4] * w1 + precomputed[p + 7] * w2 + precomputed[p + 10] * w3;
    out[o + 2] =
      precomputed[p + 2] * w0 + precomputed[p + 5] * w1 + precomputed[p + 8] * w2 + precomputed[p + 11] * w3;
  }
  attribute.needsUpdate = true;
}

function applyTreeSeasonColors(w) {
  applySeasonInstanceColorBuffer(
    crownMesh.instanceColor,
    seasonCrownColors,
    treeBatches.clusters.length,
    w,
  );
  applySeasonInstanceColorBuffer(
    leafCardMesh.instanceColor,
    seasonLeafColors,
    treeBatches.leaves.length,
    w,
  );
}

function applyGrassSeasonColors(w) {
  applySeasonInstanceColorBuffer(
    grassMesh.instanceColor,
    seasonGrassColors,
    grassItems.length,
    w,
  );
}

const flowerBaseMatrices = {
  petal: flowerPetalItems.map((item) => item.matrix.clone()),
  center: flowerCenterItems.map((item) => item.matrix.clone()),
  stem: flowerStemItems.map((item) => item.matrix.clone()),
};
const flowerAutumnTint = new THREE.Color('#d8b48c');
const flowerWinterTint = new THREE.Color('#dfe7dc');
const flowerSeasonColors = new Float32Array(flowerPetalItems.length * 4 * 3);
for (let i = 0; i < flowerPetalItems.length; i += 1) {
  const base = flowerPetalItems[i].color;
  writeSeasonColor(flowerSeasonColors, i, 0, base.clone().multiplyScalar(1.04));
  writeSeasonColor(flowerSeasonColors, i, 1, base);
  writeSeasonColor(flowerSeasonColors, i, 2, base.clone().lerp(flowerAutumnTint, 0.5).multiplyScalar(0.94));
  writeSeasonColor(flowerSeasonColors, i, 3, base.clone().lerp(flowerWinterTint, 0.7));
}
const _flowerMatrix = new THREE.Matrix4();

function applyFlowerSeason(w, bloom) {
  const petalCount = flowerPetalItems.length;
  const scale = clamp(bloom, 0.0001, 1.08);
  for (let i = 0; i < petalCount; i += 1) {
    for (const [mesh, baseMatrices] of [
      [flowerPetalMesh, flowerBaseMatrices.petal],
      [flowerCenterMesh, flowerBaseMatrices.center],
      [flowerStemMesh, flowerBaseMatrices.stem],
    ]) {
      _flowerMatrix.copy(baseMatrices[i]);
      const e = _flowerMatrix.elements;
      e[0] *= scale;
      e[1] *= scale;
      e[2] *= scale;
      e[4] *= scale;
      e[5] *= scale;
      e[6] *= scale;
      e[8] *= scale;
      e[9] *= scale;
      e[10] *= scale;
      mesh.setMatrixAt(i, _flowerMatrix);
    }
  }
  for (const mesh of [flowerPetalMesh, flowerCenterMesh, flowerStemMesh]) {
    mesh.instanceMatrix.needsUpdate = true;
    mesh.visible = scale > 0.02;
  }
  const petalColorAttr = flowerPetalMesh.instanceColor;
  if (petalColorAttr) {
    const out = petalColorAttr.array;
    const w0 = w[0];
    const w1 = w[1];
    const w2 = w[2];
    const w3 = w[3];
    for (let i = 0; i < petalCount; i += 1) {
      const o = i * 3;
      const p = i * 12;
      out[o] = flowerSeasonColors[p] * w0 + flowerSeasonColors[p + 3] * w1 + flowerSeasonColors[p + 6] * w2 + flowerSeasonColors[p + 9] * w3;
      out[o + 1] =
        flowerSeasonColors[p + 1] * w0 + flowerSeasonColors[p + 4] * w1 + flowerSeasonColors[p + 7] * w2 + flowerSeasonColors[p + 10] * w3;
      out[o + 2] =
        flowerSeasonColors[p + 2] * w0 + flowerSeasonColors[p + 5] * w1 + flowerSeasonColors[p + 8] * w2 + flowerSeasonColors[p + 11] * w3;
    }
    petalColorAttr.needsUpdate = true;
  }
}

/* ---- 飘落粒子：春花瓣 / 秋落叶 / 冬雪花 ---- */

const seasonParticleMaterialUniforms = {
  uHeightScale: { value: 900 },
};
const _seasonParticleColors = {
  petals: ['#ffd6e4', '#ffecf2', '#ffc2d6', '#fff7fa'].map((hex) => new THREE.Color(hex)),
  leaves: ['#e7a43f', '#dc8b35', '#ca6437', '#efc568', '#b95732'].map((hex) => new THREE.Color(hex)),
  snow: ['#ffffff', '#f2f8ff', '#e6f1fb'].map((hex) => new THREE.Color(hex)),
};

function createSeasonParticleLayer({
  count,
  colors,
  shape,
  altitudeMin,
  altitudeMax,
  speedMin,
  speedMax,
  driftMin,
  driftMax,
  sizeMin,
  sizeMax,
  seed,
}) {
  const layerRng = createRng(seed);
  const positions = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const colorAttr = new Float32Array(count * 3);
  const seeds = [];
  for (let i = 0; i < count; i += 1) {
    const dir = randomUnitDirection(layerRng);
    const helper = Math.abs(dir.y) < 0.92 ? UP : X_AXIS;
    const tA = new THREE.Vector3().crossVectors(dir, helper).normalize();
    const tB = new THREE.Vector3().crossVectors(dir, tA).normalize();
    const color = colors[Math.floor(layerRng() * colors.length)];
    const seedItem = {
      dir,
      tA,
      tB,
      surfaceRadius: PLANET_RADIUS + terrainHeightAt(dir) + 0.05,
      altitude: altitudeMin + layerRng() * (altitudeMax - altitudeMin),
      phase: layerRng(),
      speed: speedMin + layerRng() * (speedMax - speedMin),
      drift: driftMin + layerRng() * (driftMax - driftMin),
      swirl: 0.16 + layerRng() * 0.38,
      size: sizeMin + layerRng() * (sizeMax - sizeMin),
    };
    seeds.push(seedItem);
    const r = seedItem.surfaceRadius + seedItem.altitude;
    positions[i * 3] = dir.x * r;
    positions[i * 3 + 1] = dir.y * r;
    positions[i * 3 + 2] = dir.z * r;
    sizes[i] = seedItem.size;
    colorAttr[i * 3] = color.r;
    colorAttr[i * 3 + 1] = color.g;
    colorAttr[i * 3 + 2] = color.b;
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  geometry.setAttribute('aColor', new THREE.BufferAttribute(colorAttr, 3));
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    fog: false,
    uniforms: {
      uHeightScale: seasonParticleMaterialUniforms.uHeightScale,
      uOpacity: { value: 0 },
      uShape: { value: shape },
      uTime: { value: 0 },
    },
    vertexShader: [
      'attribute float aSize;',
      'attribute vec3 aColor;',
      'uniform float uHeightScale;',
      'varying vec3 vSeasonParticleColor;',
      'void main() {',
      '  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);',
      '  gl_Position = projectionMatrix * mvPosition;',
      '  gl_PointSize = clamp(aSize * uHeightScale / max(0.1, -mvPosition.z), 1.2, 18.0);',
      '  vSeasonParticleColor = aColor;',
      '}',
    ].join('\n'),
    fragmentShader: [
      'uniform float uOpacity;',
      'uniform float uShape;',
      'varying vec3 vSeasonParticleColor;',
      'void main() {',
      '  vec2 p = gl_PointCoord - 0.5;',
      '  float dist;',
      '  if (uShape < 0.5) {',
      '    dist = length(p);',
      '  } else if (uShape < 1.5) {',
      '    vec2 q = vec2(p.x * 0.82 + p.y * 0.82, -p.x * 0.82 + p.y * 0.82);',
      '    dist = length(vec2(q.x * 1.35, q.y * 0.82));',
      '  } else {',
      '    vec2 q = vec2(p.x * 0.82 - p.y * 0.82, p.x * 0.82 + p.y * 0.82);',
      '    dist = length(vec2(q.x * 1.62, q.y * 0.72));',
      '  }',
      '  float alpha = smoothstep(0.5, 0.24, dist) * uOpacity;',
      '  if (alpha < 0.01) discard;',
      '  gl_FragColor = vec4(vSeasonParticleColor, alpha);',
      '  #include <colorspace_fragment>',
      '}',
    ].join('\n'),
  });
  const points = new THREE.Points(geometry, material);
  points.name = `season-particles-${shape}-${seed.toString(16)}`;
  points.frustumCulled = false;
  points.renderOrder = 4;
  points.visible = false;
  planetRoot.add(points);
  return { points, material, positions, seeds, positionAttr: geometry.getAttribute('position') };
}

const seasonParticles = {
  petals: createSeasonParticleLayer({
    count: compact ? 60 : 96,
    colors: _seasonParticleColors.petals,
    shape: 1,
    altitudeMin: 0.25,
    altitudeMax: 1.0,
    speedMin: 0.035,
    speedMax: 0.075,
    driftMin: 0.14,
    driftMax: 0.4,
    sizeMin: 0.06,
    sizeMax: 0.11,
    seed: 0x5e9501,
  }),
  leaves: createSeasonParticleLayer({
    count: compact ? 70 : 112,
    colors: _seasonParticleColors.leaves,
    shape: 2,
    altitudeMin: 0.18,
    altitudeMax: 0.95,
    speedMin: 0.075,
    speedMax: 0.14,
    driftMin: 0.12,
    driftMax: 0.36,
    sizeMin: 0.075,
    sizeMax: 0.14,
    seed: 0x1eaf11,
  }),
  snow: createSeasonParticleLayer({
    count: compact ? 100 : 176,
    colors: _seasonParticleColors.snow,
    shape: 0,
    altitudeMin: 0.3,
    altitudeMax: 1.25,
    speedMin: 0.07,
    speedMax: 0.125,
    driftMin: 0.1,
    driftMax: 0.32,
    sizeMin: 0.042,
    sizeMax: 0.09,
    seed: 0x5a0f1a,
  }),
};

function updateSeasonParticleLayer(layer, time, opacity) {
  const visible = opacity > 0.015;
  layer.points.visible = visible;
  layer.material.uniforms.uOpacity.value = opacity;
  if (!visible) return;
  const positions = layer.positions;
  for (let i = 0; i < layer.seeds.length; i += 1) {
    const s = layer.seeds[i];
    const cycle = ((time * s.speed + s.phase) % 1 + 1) % 1;
    const altitude = 0.05 + s.altitude * Math.pow(1 - cycle, 0.82);
    const radius = s.surfaceRadius + altitude;
    const angle = time * s.swirl * 1.7 + s.phase * TAU;
    const drift = s.drift * (0.42 + 0.58 * (1 - cycle));
    const dx = Math.cos(angle) * drift;
    const dy = Math.sin(angle * 0.83 + s.phase * 4.7) * drift * 0.72;
    positions[i * 3] = s.dir.x * radius + s.tA.x * dx + s.tB.x * dy;
    positions[i * 3 + 1] = s.dir.y * radius + s.tA.y * dx + s.tB.y * dy;
    positions[i * 3 + 2] = s.dir.z * radius + s.tA.z * dx + s.tB.z * dy;
  }
  layer.positionAttr.needsUpdate = true;
  layer.material.uniforms.uTime.value = time;
}

function updateSeasonParticles(time, weights) {
  seasonParticleMaterialUniforms.uHeightScale.value =
    renderer.domElement.height / (2 * TAN_HALF_FOV);
  updateSeasonParticleLayer(seasonParticles.petals, time, weights[0] * 0.95);
  updateSeasonParticleLayer(seasonParticles.leaves, time, weights[2] * 0.95);
  updateSeasonParticleLayer(seasonParticles.snow, time, weights[3] * 0.95);
}

/* ---- 地标冬季屋顶积雪（等模型异步加载完成后再注入） ---- */

let landmarkSnowInstalled = false;
const landmarkSnowMaterials = new Set();
function installLandmarksSeasonSnowOnce() {
  if (landmarkSnowInstalled) return;
  const landmarkState = landmarkSystem.getState?.();
  if (!landmarkState?.ready) return;
  const zoneById = new Map((landmarkState.entries || []).map((entry) => [entry.id, entry.zone]));
  landmarkSystem.root.traverse((object) => {
    if (!object.isMesh) return;
    const isFoundation = Boolean(object.name && object.name.startsWith('foundation:'));
    const foundationZone = isFoundation
      ? zoneById.get(object.name.slice('foundation:'.length))
      : null;
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) {
      if (!material || landmarkSnowMaterials.has(material)) continue;
      if (!material.isMeshStandardMaterial && !material.isMeshLambertMaterial) continue;
      if (material.userData?.seasonSnowInstalled) continue;
      if (isFoundation) {
        const isDesertZone = foundationZone === 'desert' || foundationZone === 'desert-edge';
        // 降低冬季地基最大积雪强度，保留一圈薄雪质感，不再像一块突兀的白色圆盘。
        installSeasonSnow(material, isDesertZone ? 0.28 : 0.42, {
          topStart: -2.2,
          topEnd: -1.25,
          groundTint: !isDesertZone,
        });
      } else {
        // 地标屋顶保留白雪，但比地基稍轻，避免冬日模型整体发白。
        installSeasonSnow(material, 0.76);
      }
      landmarkSnowMaterials.add(material);
    }
  });
  landmarkSnowInstalled = true;
}

/* ---- 季节运行时状态、UI 与整体应用 ---- */

const seasonState = {
  current: 'summer',
  auto: false,
  autoTimer: 0,
  transition: null,
  dirty: true,
  params: cloneSeasonParams(SEASON_PRESETS.summer),
  riverFlowTime: 0,
};

const seasonButtons = Array.from(document.querySelectorAll('[data-season]'));
const seasonAutoButton = document.querySelector('[data-season-auto]');

function syncSeasonUI() {
  for (const button of seasonButtons) {
    const active = button.dataset.season === seasonState.current;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  if (seasonAutoButton) {
    seasonAutoButton.classList.toggle('is-active', seasonState.auto);
    seasonAutoButton.setAttribute('aria-pressed', seasonState.auto ? 'true' : 'false');
  }
}

const _riverEmissiveBase = new THREE.Color('#ffe5a0');
const _riverEmissiveIce = new THREE.Color('#cfe6ff');
const _seasonRiverRoughnessBase = 0.2;
const _seasonRiverRoughnessIce = 0.58;
const _seasonRiverNormalBase = 1.5;
const _seasonRiverNormalIce = 0.34;
const _seasonRiverClearcoatNormalBase = 0.7;
const _seasonRiverClearcoatNormalIce = 0.16;

function applySeasonVisuals() {
  const p = seasonState.params;
  const w = p.weights;
  seasonUniforms.uSnowCover.value = clamp(p.snow, 0, 1);
  seasonUniforms.uSeasonSpring.value = w[0];
  seasonUniforms.uSeasonSummer.value = w[1];
  seasonUniforms.uSeasonAutumn.value = w[2];
  seasonUniforms.uSeasonWinter.value = w[3];
  seasonUniforms.uLeafPresence.value = clamp(p.leafPresence, 0, 1);
  const freeze = clamp(p.freeze, 0, 1);
  seasonUniforms.uRiverFreeze.value = freeze;

  skyMaterial.uniforms.uColorBottom.value.copy(p.skyBottom);
  skyMaterial.uniforms.uColorMid.value.copy(p.skyMid);
  skyMaterial.uniforms.uColorTop.value.copy(p.skyTop);
  skyMaterial.uniforms.uWarm.value.copy(p.skyWarm);
  skyMaterial.uniforms.uGlow.value.copy(p.skyGlow);
  atmosphereMaterial.uniforms.uTop.value.copy(p.atmoTop);
  atmosphereMaterial.uniforms.uBottom.value.copy(p.atmoBottom);

  scene.fog.color.copy(p.fogColor);
  scene.fog.density = p.fogDensity;
  renderer.toneMappingExposure = p.exposure;

  hemisphereLight.color.copy(p.hemiSky);
  hemisphereLight.groundColor.copy(p.hemiGround);
  hemisphereLight.intensity = p.hemiIntensity;
  sunLight.color.copy(p.sunColor);
  sunLight.intensity = p.sunIntensity;
  fillLight.color.copy(p.fillColor);
  fillLight.intensity = p.fillIntensity;

  cloudMaterial.color.copy(p.cloud);
  surfaceCloudMaterial.color.copy(p.surfaceCloud);

  riverMaterial.roughness =
    _seasonRiverRoughnessBase + (_seasonRiverRoughnessIce - _seasonRiverRoughnessBase) * freeze;
  riverMaterial.clearcoat = 1 - 0.62 * freeze;
  riverMaterial.clearcoatRoughness = 0.1 + 0.42 * freeze;
  riverMaterial.reflectivity = 0.75 - 0.38 * freeze;
  riverMaterial.normalScale.set(
    _seasonRiverNormalBase + (_seasonRiverNormalIce - _seasonRiverNormalBase) * freeze,
    _seasonRiverNormalBase + (_seasonRiverNormalIce - _seasonRiverNormalBase) * freeze,
  );
  riverMaterial.clearcoatNormalScale.set(
    _seasonRiverClearcoatNormalBase +
      (_seasonRiverClearcoatNormalIce - _seasonRiverClearcoatNormalBase) * freeze,
    _seasonRiverClearcoatNormalBase +
      (_seasonRiverClearcoatNormalIce - _seasonRiverClearcoatNormalBase) * freeze,
  );
  riverMaterial.emissive.copy(_riverEmissiveBase).lerp(_riverEmissiveIce, freeze);
  riverMaterial.emissiveIntensity = 0.54 - 0.49 * freeze;
  splashMesh.visible = freeze < 0.45;

  applyTreeSeasonColors(w);
  applyGrassSeasonColors(w);
  applyFlowerSeason(w, p.bloom);
  installLandmarksSeasonSnowOnce();
}

function startSeasonTransition(name, immediate = false) {
  if (!SEASON_PRESETS[name]) return false;
  if (immediate || reduceMotion) {
    seasonState.transition = null;
    seasonState.current = name;
    seasonState.params = cloneSeasonParams(SEASON_PRESETS[name]);
    seasonState.dirty = true;
    seasonState.autoTimer = 0;
    syncSeasonUI();
    return true;
  }
  if (seasonState.current === name && !seasonState.transition) return false;
  seasonState.transition = {
    from: cloneSeasonParams(seasonState.params),
    to: name,
    elapsed: 0,
    duration: SEASON_TRANSITION_SECONDS,
  };
  seasonState.current = name;
  seasonState.autoTimer = 0;
  syncSeasonUI();
  return true;
}

function updateSeasonState(dt, time) {
  if (seasonState.auto && !seasonState.transition) {
    seasonState.autoTimer += dt;
    if (seasonState.autoTimer >= SEASON_AUTO_INTERVAL) {
      const index = SEASON_ORDER.indexOf(seasonState.current);
      const next = SEASON_ORDER[(index + 1) % SEASON_ORDER.length];
      startSeasonTransition(next);
    }
  }

  if (seasonState.transition) {
    const transition = seasonState.transition;
    transition.elapsed += dt;
    const k = clamp(transition.elapsed / transition.duration, 0, 1);
    const eased = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
    lerpSeasonParams(transition.from, SEASON_PRESETS[transition.to], eased, seasonState.params);
    seasonState.dirty = true;
    if (k >= 1) {
      seasonState.transition = null;
      seasonState.params = cloneSeasonParams(SEASON_PRESETS[seasonState.current]);
      seasonState.dirty = true;
    }
  }

  if (seasonState.dirty) {
    applySeasonVisuals();
    seasonState.dirty = false;
  }
  installLandmarksSeasonSnowOnce();

  const freeze = clamp(seasonState.params.freeze, 0, 1);
  seasonState.riverFlowTime += dt * (1 - freeze * 0.94);
  updateSeasonParticles(time, seasonState.params.weights);
}

for (const button of seasonButtons) {
  button.addEventListener('click', () => {
    startSeasonTransition(button.dataset.season);
  });
}
if (seasonAutoButton) {
  seasonAutoButton.addEventListener('click', () => {
    seasonState.auto = !seasonState.auto;
    seasonState.autoTimer = 0;
    syncSeasonUI();
  });
}

const initialSeason = resolveSeasonByMonth();
seasonState.current = initialSeason;
seasonState.params = cloneSeasonParams(SEASON_PRESETS[initialSeason]);
seasonState.dirty = true;
syncSeasonUI();

function frame(now) {
  requestAnimationFrame(frame);

  const dt = Math.min(Math.max((now - lastFrameTime) / 1000, 0), 0.05);
  lastFrameTime = now;
  elapsedTime += dt;
  monitorPerformance(dt);

  const interacting = state.dragging || state.pinch;
  if (!interacting) {
    const targetDecay = Math.exp(-dt * TUNING.returnSpeed);
    view.targetYaw *= targetDecay;
    view.targetPitch *= targetDecay;
    if (Math.abs(view.targetYaw) < 0.00001) view.targetYaw = 0;
    if (Math.abs(view.targetPitch) < 0.00001) view.targetPitch = 0;

    if (Math.abs(state.velX) > 0.0005 || Math.abs(state.velY) > 0.0005) {
      const angleY = state.velX * dt;
      const angleX = state.velY * dt;
      rotatePlanet(angleY, angleX);
      addViewParallax(angleY, angleX);
      const inertiaDecay = Math.exp(-dt * TUNING.inertiaDecay);
      state.velX *= inertiaDecay;
      state.velY *= inertiaDecay;
    }
  } else if (
    state.dragging &&
    state.pointers.size === 1 &&
    performance.now() - state.lastMoveSeenAt > 40
  ) {
    // 按住不动时让之前的甩动速度自然衰减，松手时不会带着过期速度继续旋转。
    const holdDecay = Math.exp(-dt * 9.5);
    state.velX *= holdDecay;
    state.velY *= holdDecay;
  }

  const viewBlend = 1 - Math.exp(-dt * TUNING.damping);
  view.yaw += (view.targetYaw - view.yaw) * viewBlend;
  view.pitch += (view.targetPitch - view.pitch) * viewBlend;
  if (!interacting && view.targetYaw === 0 && Math.abs(view.yaw) < 0.00001) view.yaw = 0;
  if (!interacting && view.targetPitch === 0 && Math.abs(view.pitch) < 0.00001) view.pitch = 0;

  const zoomBlend = 1 - Math.exp(-dt * 9);
  state.zoom += (state.targetZoom - state.zoom) * zoomBlend;
  camera.position.set(0, 0, baseDistance * state.zoom);
  // 建筑聚焦时由详情控制器接管相机位姿（转入 / 停在正面 / 转回）。
  landmarkDetail.update(dt);

  updateSeasonState(dt, elapsedTime);

  applyViewToRigs();

  updateClouds(dt, elapsedTime);
  updateSurfaceClouds(elapsedTime);
  updateBirdFlocks(dt, elapsedTime);
  characterNavigation.update(dt, elapsedTime);
  const windDirectionAngle =
    TUNING.windDirection + elapsedTime * TUNING.windDirectionSpeed;
  windUniforms.uWindDir.value.set(
    Math.cos(windDirectionAngle),
    0,
    Math.sin(windDirectionAngle),
  );
  windUniforms.uWindTime.value = elapsedTime;
  windUniforms.uWindStrength.value =
    TUNING.windStrength * (reduceMotion ? 0.35 : 1);
  windUniforms.uWindGustFreq.value = TAU / TUNING.windGustPeriod;
  windUniforms.uWindFlutterFreq.value = TAU / TUNING.windFlutterPeriod;
  windUniforms.uGrassLodNear.value = TUNING.grassLodNear;
  windUniforms.uGrassLodFar.value = TUNING.grassLodFar;
  // 风摆进入阴影 depth 材质；以约 25Hz 重绘阴影，保留现有贴图尺寸不变。
  if (windShadowEnabled && elapsedTime - lastWindShadowTime >= 0.04) {
    renderer.shadowMap.needsUpdate = true;
    windShadowRefreshCount += 1;
    lastWindShadowTime = elapsedTime;
  }
  const riverFlowTime = seasonState.riverFlowTime;
  const colorOffset = -((riverFlowTime * (reduceMotion ? 0.008 : 0.052)) % 1);
  const normalOffset = -((riverFlowTime * (reduceMotion ? 0.006 : 0.038)) % 1);
  const glintOffset = -((riverFlowTime * (reduceMotion ? 0.008 : 0.061)) % 1);
  const rippleOffset =
    0.12 + Math.sin(riverFlowTime * (reduceMotion ? 0.04 : 0.21)) * 0.06;
  riverNormalMap.offset.set(
    normalOffset,
    rippleOffset * 1.25 + Math.sin(riverFlowTime * 0.36) * 0.03,
  );
  riverColorMap.offset.set(colorOffset, rippleOffset);
  riverGlintMap.offset.set(
    glintOffset,
    0.12 + Math.sin(riverFlowTime * 0.29) * 0.05,
  );
  updateRiverSplashes(elapsedTime * (reduceMotion ? 0.35 : 1));
  starMaterial.uniforms.uTime.value = elapsedTime;

  renderer.render(scene, camera);

  if (!firstFrameRendered) {
    firstFrameRendered = true;
    startupTimes.firstFrameAt = performance.now();
    canvas.classList.add('is-ready');
    if (debug) debug.ready = true;
    // 下一帧再启动资源管线，确保第一张静态星球已经真正呈现出来。
    requestAnimationFrame(() => startDeferredAssets());
  }
}

const debug = {
  ready: false,
  getState() {
    return {
      ready: this.ready,
      elapsedTime,
      zoom: state.zoom,
      targetZoom: state.targetZoom,
      view: {
        yaw: view.yaw,
        pitch: view.pitch,
        targetYaw: view.targetYaw,
        targetPitch: view.targetPitch,
      },
      angularVelocity: {
        x: state.velX,
        y: state.velY,
      },
      quaternion: planetRoot.quaternion.toArray(),
      dragging: state.dragging,
      pinching: Boolean(state.pinch),
      pointers: state.pointers.size,
      baseDistance,
      aspect,
      planetScale: planetRoot.scale.x,
      adaptiveScale,
      qualityReductions,
      render: {
        calls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
        pixelRatio: renderer.getPixelRatio(),
      },
    };
  },
  getPlanetMetrics() {
    if (!planetMesh.geometry.boundingSphere) planetMesh.geometry.computeBoundingSphere();
    const localRadius = planetMesh.geometry.boundingSphere.radius;
    return {
      scale: planetRoot.scale.x,
      localRadius,
      worldRadius: localRadius * planetRoot.scale.x,
      atmosphereScale: atmosphereMesh.scale.x,
    };
  },
  getLightState() {
    const sunDirection = sunLight.position.clone().normalize();
    return {
      sun: {
        color: `#${sunLight.color.getHexString()}`,
        intensity: sunLight.intensity,
        elevationDeg: +THREE.MathUtils.radToDeg(Math.asin(sunDirection.y)).toFixed(1),
        position: sunLight.position.toArray(),
      },
      hemisphere: {
        skyColor: `#${hemisphereLight.color.getHexString()}`,
        groundColor: `#${hemisphereLight.groundColor.getHexString()}`,
        intensity: hemisphereLight.intensity,
      },
      fill: {
        color: `#${fillLight.color.getHexString()}`,
        intensity: fillLight.intensity,
      },
      shadow: {
        mapSize: sunLight.shadow.mapSize.x,
        intensity: sunLight.shadow.intensity,
      },
    };
  },
  getVegetationState() {
    const matrix = new THREE.Matrix4();
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    const up = new THREE.Vector3();
    let minGap = Infinity;
    let maxGap = -Infinity;
    let minAlign = 1;
    let minHeight = Infinity;
    let maxHeight = 0;
    let minWidth = Infinity;
    let maxWidth = 0;
    let visibleEstimate = 0;
    const worldPosition = new THREE.Vector3();
    for (let i = 0; i < grassMesh.count; i++) {
      grassMesh.getMatrixAt(i, matrix);
      matrix.decompose(position, quaternion, scale);
      const gap =
        position.length() -
        (PLANET_RADIUS + terrainHeightAt(position.clone().normalize()) - 0.003);
      minGap = Math.min(minGap, gap);
      maxGap = Math.max(maxGap, gap);
      up.copy(UP).applyQuaternion(quaternion);
      minAlign = Math.min(minAlign, up.dot(position.clone().normalize()));
      minHeight = Math.min(minHeight, scale.y);
      maxHeight = Math.max(maxHeight, scale.y);
      minWidth = Math.min(minWidth, scale.x);
      maxWidth = Math.max(maxWidth, scale.x);
      worldPosition.copy(position).applyMatrix4(planetRoot.matrixWorld);
      const distance = worldPosition.distanceTo(camera.position);
      const lod = 1 - smoothstep(TUNING.grassLodNear, TUNING.grassLodFar, distance);
      const rank = grassGeometry.attributes.aLodRank.getX(i);
      visibleEstimate += smoothstep(rank - 0.11, rank + 0.11, lod);
    }
    const windDir = windUniforms.uWindDir.value;
    const trianglesOf = (geometry) =>
      geometry.index
        ? geometry.index.count / 3
        : geometry.getAttribute('position').count / 3;
    const clusterCounts = Object.fromEntries(
      Object.entries(TUNING.treeClusterCount).map(([type, count]) => [
        type,
        Math.max(6, Math.min(12, Math.round(count))),
      ]),
    );
    const expectedClusters =
      clusterCounts.round * treeInfo.round +
      clusterCounts.pine * treeInfo.pine +
      clusterCounts.slender * treeInfo.slender;
    return {
      grass: {
        instanced: grassMesh.isInstancedMesh === true,
        meshCount: 1,
        bladeCount: grassMesh.count,
        bladeTarget: grassBladeTarget,
        clusterCount: grassClusterSizes.length,
        clusterSizeMin: Math.min(...grassClusterSizes),
        clusterSizeMax: Math.max(...grassClusterSizes),
        configuredClusterSize: { ...TUNING.grassClusterSize },
        bladeTriangles: trianglesOf(grassGeometry),
        bladeVertices: grassGeometry.getAttribute('position').count,
        heightRange: [+minHeight.toFixed(3), +maxHeight.toFixed(3)],
        widthRange: [+minWidth.toFixed(3), +maxWidth.toFixed(3)],
        baseGapRange: [+minGap.toFixed(4), +maxGap.toFixed(4)],
        minNormalAlignment: +minAlign.toFixed(4),
        visibleAtCurrentZoom: +visibleEstimate.toFixed(1),
        lodNear: TUNING.grassLodNear,
        lodFar: TUNING.grassLodFar,
        hasWindPhase: Boolean(grassGeometry.attributes.aWindPhase?.isInstancedBufferAttribute),
        hasLodRank: Boolean(grassGeometry.attributes.aLodRank?.isInstancedBufferAttribute),
        hasCustomDepth: Boolean(grassMesh.customDepthMaterial),
      },
      trees: {
        instances: treeInfo.total,
        configuredCount: Math.round(
          TUNING.treeCount * (compact ? TUNING.compactTreeFactor : 1),
        ),
        trunks: trunkMesh.count,
        crownClusters: crownMesh.count,
        expectedClusters,
        leafCards: leafCardMesh.count,
        leafCardsPerCluster: TUNING.leafCardsPerCluster,
        expectedLeafCards: crownMesh.count * Math.floor(TUNING.leafCardsPerCluster),
        clusterCounts,
        crownTriangles: trianglesOf(crownGeometry),
        leafTriangles: trianglesOf(leafGeometry),
        hasTreeWindAttributes: Boolean(
          crownGeometry.attributes.aTreePhase?.isInstancedBufferAttribute &&
            leafCardMesh.geometry.attributes.aWindFlutterAmp?.isInstancedBufferAttribute,
        ),
        hasCustomDepth:
          Boolean(trunkMesh.customDepthMaterial) &&
          Boolean(crownMesh.customDepthMaterial) &&
          Boolean(leafCardMesh.customDepthMaterial),
      },
      wind: {
        time: +windUniforms.uWindTime.value.toFixed(3),
        strength: +windUniforms.uWindStrength.value.toFixed(3),
        gustPeriod: TUNING.windGustPeriod,
        gustFrequency: +windUniforms.uWindGustFreq.value.toFixed(4),
        treeGustPeriod: +(TUNING.windGustPeriod / 0.68).toFixed(2),
        clusterGustPeriod: +(TUNING.windGustPeriod / 0.86).toFixed(2),
        flutterPeriod: TUNING.windFlutterPeriod,
        flutterFrequency: +windUniforms.uWindFlutterFreq.value.toFixed(4),
        directionSpeed: TUNING.windDirectionSpeed,
        directionAngle: +Math.atan2(windDir.z, windDir.x).toFixed(4),
        shadowMapAutoUpdate: renderer.shadowMap.autoUpdate,
        shadowMapSize: compact ? 1024 : 2048,
        shadowRefreshCount: windShadowRefreshCount,
      },
    };
  },
  setWindShadowEnabled(enabled) {
    windShadowEnabled = Boolean(enabled);
    return windShadowEnabled;
  },
  setGrassVisible(visible) {
    grassMesh.visible = Boolean(visible);
    return grassMesh.visible;
  },
  setGrassDepthWrite(enabled) {
    grassMaterial.depthWrite = Boolean(enabled);
    grassMaterial.needsUpdate = true;
    return grassMaterial.depthWrite;
  },
  setSurfaceCloudsVisible(visible) {
    surfaceCloudMesh.visible = Boolean(visible);
    return surfaceCloudMesh.visible;
  },
  getCloudClearanceAudit() {
    return cloudClearanceAudit();
  },
  getCharacterState() {
    return characterNavigation.getState();
  },
  getLandmarksState() {
    return landmarkSystem.getState();
  },
  getLoadingState() {
    const landmarks = landmarkSystem.getState();
    const character = characterNavigation.getState();
    return {
      ...startupTimes,
      bootScreenHidden: bootScreen ? bootScreen.classList.contains('is-hidden') : null,
      loadProgressHidden: loadProgress ? loadProgress.hidden : null,
      landmarks: {
        ready: landmarks.ready,
        loading: landmarks.loading,
        loaded: landmarks.loaded,
        total: landmarks.total,
      },
      character: {
        ready: character.ready,
        source: character.characterSource,
      },
    };
  },
  getLandmarkDetailState() {
    return landmarkDetail.getState();
  },
  setSeason(name, immediate = true) {
    const ok = startSeasonTransition(name, Boolean(immediate));
    if (ok && immediate) {
      applySeasonVisuals();
      seasonState.dirty = false;
    }
    return ok;
  },
  getSeasonState() {
    const p = seasonState.params;
    return {
      current: seasonState.current,
      auto: seasonState.auto,
      transitioning: Boolean(seasonState.transition),
      transitionProgress: seasonState.transition
        ? clamp(seasonState.transition.elapsed / seasonState.transition.duration, 0, 1)
        : 1,
      weights: {
        spring: p.weights[0],
        summer: p.weights[1],
        autumn: p.weights[2],
        winter: p.weights[3],
      },
      snow: p.snow,
      freeze: p.freeze,
      bloom: p.bloom,
      leafPresence: p.leafPresence,
      landmarkSnowInstalled,
      particles: {
        petals: seasonParticles.petals.points.visible,
        leaves: seasonParticles.leaves.points.visible,
        snow: seasonParticles.snow.points.visible,
      },
      options: SEASON_ORDER.slice(),
    };
  },
  setSeasonAuto(enabled) {
    seasonState.auto = Boolean(enabled);
    seasonState.autoTimer = 0;
    syncSeasonUI();
    return seasonState.auto;
  },
  getBirdFlocksState() {
    return {
      totalSpawned: birdTotalSpawned,
      nextSpawnAt: birdNextSpawnAt,
      active: birdFlocks
        .filter((flock) => flock.active)
        .map((flock) => ({
          behind: flock.behind,
          direction: flock.direction,
          progress: Number((flock.elapsed / flock.duration).toFixed(3)),
          visibleBirds: flock.birds.filter((bird) => bird.group.visible).length,
          position: flock.group.position.toArray().map((v) => Number(v.toFixed(2))),
          z: Number(flock.baseZ.toFixed(2)),
        })),
    };
  },
  spawnBirdFlock(options = {}) {
    const slot = spawnBirdFlock({ ...options, force: true });
    if (!slot) return null;
    updateBirdFlocks(0, elapsedTime);
    return {
      behind: slot.behind,
      direction: slot.direction,
      z: slot.baseZ,
      startX: slot.startX,
      endX: slot.endX,
      baseY: slot.baseY,
    };
  },
  getBgmState() {
    return bgm ? bgm.getState() : null;
  },
  toggleBgm() {
    return bgm ? bgm.toggle() : null;
  },
  setBgmEnabled(enabled) {
    if (!bgm) return null;
    return enabled ? bgm.enable() : bgm.disable();
  },
  getHiddenTreeCount() {
    return hiddenTrees.size;
  },
  getDecorState() {
    return {
      flowers: flowerPetalItems.length,
      flowerMeshes: {
        petals: flowerPetalMesh.count,
        centers: flowerCenterMesh.count,
        stems: flowerStemMesh.count,
      },
      pebbles: pebbleMesh.count,
      grassBlades: grassMesh.count,
      grassTarget: grassBladeTarget,
      stonePaths: stonePaths.length,
      stonePathJunctions: stonePathJunctions.length,
      stonePathBricks: stonePathBrickItems.length,
      stonePathRows: stonePaths.map((p) => STONE_PATH_ROW_COUNTS.get(p.index) || 0),
      stonePathEdgeStones: stonePathEdgeItems.length,
      stonePathBoulders: stonePathBoulderItems.length,
      stonePathLeaves: stonePathLeafItems.length,
      stonePathDirs: stonePaths.map((p) => ({
        start: p.startDir.toArray(),
        mid: p.midDir.toArray(),
        end: p.endDir.toArray(),
        length: p.length,
        width: p.width,
      })),
    };
  },
  getLandmarkFoundationCount() {
    let count = 0;
    landmarkSystem.root.traverse((child) => {
      if (child.name && child.name.startsWith('foundation:')) count += 1;
    });
    return count;
  },
  getLandmarkFoundationColors() {
    const out = {};
    landmarkSystem.root.traverse((child) => {
      if (child.name && child.name.startsWith('foundation:')) {
        const id = child.name.slice('foundation:'.length);
        out[id] = `#${child.material.color.getHexString()}`;
      }
    });
    return out;
  },
  setFoundationsVisible(visible) {
    landmarkSystem.root.traverse((child) => {
      if (child.name && child.name.startsWith('foundation:')) child.visible = Boolean(visible);
    });
    return Boolean(visible);
  },
  focusLandmark(id) {
    if (exploreOpen) setExplorePanel(false);
    return landmarkDetail.focusById(id);
  },
  snapLandmarkFocus() {
    return landmarkDetail.snapToFront();
  },
  getLandmarkBoundsInfo(id) {
    const object = landmarkSystem.getObject(id);
    if (!object) return null;
    scene.updateMatrixWorld(true);
    const meshes = [];
    object.traverse((child) => {
      if (!child.isMesh || !child.geometry) return;
      if (!child.geometry.boundingBox) child.geometry.computeBoundingBox();
      const box = child.geometry.boundingBox.clone().applyMatrix4(child.matrixWorld);
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const mat = Array.isArray(child.material) ? child.material[0] : child.material;
      meshes.push({
        name: child.name || '(noname)',
        parent: child.parent?.name || '',
        visible: child.visible,
        materialVisible: mat?.visible,
        transparent: Boolean(mat?.transparent),
        opacity: mat?.opacity,
        size: size.toArray().map((v) => +v.toFixed(3)),
        center: center.toArray().map((v) => +v.toFixed(3)),
        minY: +box.min.y.toFixed(3),
        maxY: +box.max.y.toFixed(3),
      });
    });
    meshes.sort((a, b) => (b.size[0] * b.size[1] * b.size[2]) - (a.size[0] * a.size[1] * a.size[2]));
    return { count: meshes.length, meshes: meshes.slice(0, 12) };
  },
  getLandmarkScreenPosition(id) {
    const object = landmarkSystem.getObject(id);
    if (!object) return null;
    scene.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(object);
    if (box.isEmpty()) return null;
    const center = box.getCenter(new THREE.Vector3()).project(camera);
    const x = (center.x * 0.5 + 0.5) * viewportWidth;
    const y = (-center.y * 0.5 + 0.5) * viewportHeight;
    return {
      x: Number(x.toFixed(1)),
      y: Number(y.toFixed(1)),
      onScreen: center.z < 1 && x >= 0 && x <= viewportWidth && y >= 0 && y <= viewportHeight,
    };
  },
  orbitLandmark(dx, dy) {
    return landmarkDetail.dragOrbit(Number(dx) || 0, Number(dy) || 0);
  },
  closeLandmark() {
    return landmarkDetail.close();
  },
  getCharacterScreenPoint(direction) {
    const d = new THREE.Vector3(direction[0], direction[1], direction[2]).normalize();
    return characterNavigation.screenPointForDirection(d);
  },
  setCharacterDestination(direction) {
    return characterNavigation.setDestinationFromArray(direction);
  },
  clearCharacterDestination() {
    characterNavigation.clearDestination();
  },
  advanceCharacter(seconds, timeOffset = 0) {
    let time = elapsedTime + (Number(timeOffset) || 0);
    let remaining = Math.max(0, Number(seconds) || 0);
    while (remaining > 0) {
      const step = Math.min(0.016, remaining);
      characterNavigation.update(step, time);
      remaining -= step;
      time += step;
    }
    return characterNavigation.getState();
  },
  getConfig() {
    const cloudsByLayer = {
      far: cloudLayers[0].clouds.length,
      mid: cloudLayers[1].clouds.length,
      near: cloudLayers[2].clouds.length,
    };
    const countClouds = (layer, outside) =>
      layer.clouds.reduce(
        (sum, cloud) => sum + (Boolean(cloud.def.outside) === outside ? 1 : 0),
        0,
      );
    const cloudsInsideByLayer = {
      far: countClouds(cloudLayers[0], false),
      mid: countClouds(cloudLayers[1], false),
      near: countClouds(cloudLayers[2], false),
    };
    const cloudsOutsideByLayer = {
      far: countClouds(cloudLayers[0], true),
      mid: countClouds(cloudLayers[1], true),
      near: countClouds(cloudLayers[2], true),
    };
    return {
      compact,
      reduceMotion,
      riverSamples: riverField.count,
      clouds: clouds.length,
      cloudsByLayer,
      cloudsInsideByLayer,
      cloudsOutsideByLayer,
      cloudPuffs: cloudLayers.reduce((sum, layer) => sum + layer.puffs.length, 0),
      surfaceClouds: surfaceClouds.length,
      surfaceCloudPuffs: surfacePuffData.length,
      riverSplashes: splashCount,
      starCount: starField.geometry.getAttribute('position').count,
      desert: {
        coverage: desertField.coverage,
        threshold: desertField.threshold,
      },
      trees: { ...treeInfo },
      vegetation: { ...vegetationMetrics },
      terrainVertices: planetMesh.geometry.getAttribute('position').count,
      terrainTriangles: planetMesh.geometry.index.count / 3,
      riverTriangles: riverMesh.geometry.index.count / 3,
      shadowMap: compact ? 1024 : 2048,
      skyDomeSide: skyMaterial.side,
      params: JSON.parse(JSON.stringify(TUNING)),
    };
  },
  getTreeSamples() {
    return treeSamples;
  },
  getCloudState() {
    return clouds.map((cloud) => ({
      layer: cloud.kind,
      x: cloud.x,
      y: cloud.y,
      baseY: cloud.baseY,
      travelX: cloud.travelX,
      wanderX: cloud.wanderX,
      wanderY: cloud.wanderY,
      z: cloud.z,
      width: cloud.width,
      span: cloud.span,
      follow: cloud.layer.follow,
    }));
  },
  getLayerTransforms() {
    return {
      sky: skyRig.rotation.toArray().slice(0, 3),
      far: cloudLayers[0].rig.rotation.toArray().slice(0, 3),
      mid: cloudLayers[1].rig.rotation.toArray().slice(0, 3),
      near: cloudLayers[2].rig.rotation.toArray().slice(0, 3),
      follows: {
        sky: TUNING.follow.sky,
        far: TUNING.follow.farCloud,
        mid: TUNING.follow.midCloud,
        near: TUNING.follow.nearCloud,
      },
    };
  },
  getCloudTilt() {
    const net = {};
    const local = {};
    for (let l = 0; l < cloudLayers.length; l++) {
      const layer = cloudLayers[l];
      const factor = TUNING.cloudViewTilt[layer.key] ?? 0;
      net[layer.key] = view.pitch * factor;
      local[layer.key] = view.pitch * (factor + layer.follow);
    }
    return { pitch: view.pitch, net, local };
  },
  getVisibleCloudCounts() {
    scene.updateMatrixWorld(true);
    camera.updateMatrixWorld(true);
    const result = {};
    const outside = { far: 0, mid: 0, near: 0 };
    let insideTotal = 0;
    let outsideTotal = 0;
    const point = new THREE.Vector3();
    for (let l = 0; l < cloudLayers.length; l++) {
      const layer = cloudLayers[l];
      const tilt = view.pitch * ((TUNING.cloudViewTilt[layer.key] ?? 0) + layer.follow);
      let visible = 0;
      for (let c = 0; c < layer.clouds.length; c++) {
        const cloud = layer.clouds[c];
        const centerOffset = cloud.centerY * (cloud.width / 3.16);
        point
          .set(
            cloud.x,
            cloud.y + centerOffset * Math.cos(tilt),
            cloud.z + centerOffset * Math.sin(tilt),
          )
          .applyMatrix4(layer.mesh.matrixWorld)
          .project(camera);
        if (
          point.z > -1 &&
          point.z < 1 &&
          Math.abs(point.x) <= 1.12 &&
          Math.abs(point.y) <= 1.2
        ) {
          visible += 1;
          if (cloud.def.outside) {
            outside[layer.key] += 1;
            outsideTotal += 1;
          } else {
            insideTotal += 1;
          }
        }
      }
      result[layer.key] = visible;
    }
    result.total = result.far + result.mid + result.near;
    result.insideTotal = insideTotal;
    result.outsideTotal = outsideTotal;
    result.outside = outside;
    return result;
  },
  getSurfaceCloudState() {
    const timeScale = reduceMotion ? 0.35 : 1;
    return surfaceClouds.map((cloud) => {
      const orbit = cloud.orbitStart + elapsedTime * cloud.speed * timeScale;
      const local = cloud.dir0
        .clone()
        .multiplyScalar(Math.cos(orbit))
        .addScaledVector(cloud.tangent, Math.sin(orbit))
        .normalize();
      const world = local.clone().applyQuaternion(planetRoot.quaternion);
      return {
        local: local.toArray(),
        world: world.toArray(),
        altitude: cloud.altitude,
        width: cloud.width,
      };
    });
  },
  setZoom(value) {
    state.targetZoom = clamp(value, MIN_ZOOM, MAX_ZOOM);
    state.zoom = state.targetZoom;
    camera.position.set(0, 0, baseDistance * state.zoom);
    applyViewToRigs();
  },
  setView(yaw, pitch) {
    view.targetYaw = clamp(yaw, -TUNING.maxYawRad, TUNING.maxYawRad);
    view.targetPitch = clamp(pitch, -TUNING.maxPitchRad, TUNING.maxPitchRad);
    view.yaw = view.targetYaw;
    view.pitch = view.targetPitch;
    applyViewToRigs();
  },
  focusStonePath(index = 0, zoomValue = 0.62) {
    const path = stonePaths[Number(index) || 0];
    if (!path) return false;
    const dir = path.midDir.clone().normalize();
    // 让路径中点正对 +Z 镜头；用 endDir 在切平面上的投影当屏幕向上方向，保持右手系。
    const upTan = path.endDir
      .clone()
      .addScaledVector(dir, -path.endDir.dot(dir));
    if (upTan.lengthSq() < 1e-5) upTan.copy(Math.abs(dir.y) < 0.92 ? UP : X_AXIS);
    upTan.normalize();
    const right = new THREE.Vector3().crossVectors(upTan, dir).normalize();
    const camUp = new THREE.Vector3().crossVectors(dir, right).normalize();
    // 局部 (right, camUp, dir) 分别对齐世界 X/Y/Z：写成基矩阵后取转置。
    const basis = new THREE.Matrix4().makeBasis(right, camUp, dir).transpose();
    planetRoot.quaternion.setFromRotationMatrix(basis);
    this.setZoom(zoomValue);
    if (zoomValue < MIN_ZOOM) camera.position.set(0, 0, baseDistance * zoomValue);
    applyViewToRigs();
    renderer.shadowMap.needsUpdate = true;
    return true;
  },
  /** 调试：把球面上某个局部方向转到镜头正前方（以局部 +Y 在切平面上的投影为屏幕向上）。 */
  faceDirection(direction, zoomValue = 1) {
    if (!Array.isArray(direction) || direction.length !== 3) return false;
    const dir = new THREE.Vector3(direction[0], direction[1], direction[2]);
    if (dir.lengthSq() < 1e-8) return false;
    dir.normalize();
    const upTan = UP.clone().addScaledVector(dir, -UP.dot(dir));
    if (upTan.lengthSq() < 1e-5) upTan.copy(Math.abs(dir.y) < 0.92 ? X_AXIS : new THREE.Vector3(1, 0, 0));
    upTan.normalize();
    const right = new THREE.Vector3().crossVectors(upTan, dir).normalize();
    const camUp = new THREE.Vector3().crossVectors(dir, right).normalize();
    const basis = new THREE.Matrix4().makeBasis(right, camUp, dir).transpose();
    view.yaw = 0;
    view.pitch = 0;
    view.targetYaw = 0;
    view.targetPitch = 0;
    state.velX = 0;
    state.velY = 0;
    planetRoot.quaternion.setFromRotationMatrix(basis);
    this.setZoom(zoomValue);
    if (zoomValue < MIN_ZOOM) camera.position.set(0, 0, baseDistance * zoomValue);
    applyViewToRigs();
    renderer.shadowMap.needsUpdate = true;
    return true;
  },
  /** 调试：按四元数 [x,y,z,w] 直接设置星球姿态（用于复现固定截图视角）。 */
  setPlanetQuaternion(q) {
    if (!Array.isArray(q) || q.length !== 4) return false;
    const quat = new THREE.Quaternion(q[0], q[1], q[2], q[3]);
    if (quat.lengthSq() < 1e-8) return false;
    view.yaw = 0;
    view.pitch = 0;
    view.targetYaw = 0;
    view.targetPitch = 0;
    state.velX = 0;
    state.velY = 0;
    planetRoot.quaternion.copy(quat.normalize());
    applyViewToRigs();
    renderer.shadowMap.needsUpdate = true;
    return true;
  },
  resetView() {
    view.yaw = 0;
    view.pitch = 0;
    view.targetYaw = 0;
    view.targetPitch = 0;
    state.velX = 0;
    state.velY = 0;
    planetRoot.quaternion.copy(INITIAL_QUATERNION);
    renderer.shadowMap.needsUpdate = true;
    state.targetZoom = 1;
    state.zoom = 1;
    camera.position.set(0, 0, baseDistance);
    applyViewToRigs();
  },
};

window.__planetDebug = debug;
renderer.shadowMap.needsUpdate = true;
requestAnimationFrame(frame);
