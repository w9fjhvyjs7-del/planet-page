import * as THREE from '../vendor/three.module.min.js';
import { GLTFLoader } from '../vendor/addons/loaders/GLTFLoader.js';
import { MeshoptSimplifier } from '../vendor/addons/meshopt_simplifier.js';
import { mergeGeometries, mergeVertices } from '../vendor/addons/utils/BufferGeometryUtils.js';
import { nearestRiver, desertMask } from './terrain.js';
import { LANDMARK_CONTENT } from './landmark-content.js';

/**
 * 地标落位配置表（落位 + 点击建筑查看详情的配置来源）。
 *
 * - `direction`: 球面单位方向向量 [x,y,z]，在 planetRoot 的局部坐标里；可直接微调。
 *   也可以用 `lonLat: [经度°, 纬度°]` 代替 direction。
 * - `scale`: 对原 GLB 的等比缩放倍率。现有 GLB 的路径 / 物件大多是归一化模型，
 *   高模型的 bbox 高度约 1；保留原模型的宽高比，不单独拉伸某一个轴。
 * - `yawDeg`: 绕当地球面法线的朝向偏转角（度）。0 为默认对齐。
 * - `zone`: grass / desert / desert-edge / river。
 * - `orientation`: `river-cross`（中山桥：本地 +X 横跨，垂直河流）、
 *   `away-from-river`（黄河母亲：本地 +Z 正面朝向草地方向）或省略。
 * - `maxTriangles`: 桌面端网格简化目标；紧凑模式会再乘 compactTriangleFactor。
 * - `cloneOf`: 复用同款已加载 / 已简化的模型几何体（只克隆节点，不重复下载或解析）。
 *   防沙田字格沿草沙边界共 5 处落位，共享 `sand-grid` 的几何体。
 * - `description`（可选）：点击建筑后详情面板里的简介文字，留空则显示占位文案。
 * - `image`（可选）：详情面板里的配图地址（相对项目根目录），留空则显示图片占位。
 */
export const LANDMARK_CONFIG = [
  {
    id: 'zhongshan-bridge',
    name: '中山桥',
    zone: 'river',
    model: '模型/web/中山桥.glb',
    direction: [-0.774653, -0.563635, 0.286756],
    scale: 0.264,
    yawDeg: 0,
    orientation: 'river-cross',
    groundOffset: -0.01, // 放大后桥端岸高约 0.170 / 0.203，降 1cm 让低岸端也落到岸面
    maxTriangles: 16000,
    note: '圈①：跨河，桥身本地 +X 沿河道法线横架两岸',
  },
  {
    id: 'yellow-river-mother',
    name: '黄河母亲',
    zone: 'river',
    model: '模型/web/黄河母亲.glb',
    // 按标注图 A 圈内重新落位：靠河一侧的上方草地，正面背河。
    direction: [-0.31077, -0.68259, 0.66143],
    scale: 0.432,
    yawDeg: 0,
    orientation: 'away-from-river',
    maxTriangles: 14000,
    note: '圈②：移到标注 A 圈内，本地 +Z 正面背对黄河、面向草地',
  },
  {
    id: 'white-pagoda-hill',
    name: '白塔山',
    zone: 'river',
    model: '模型/web/白塔山.glb',
    direction: [-0.893853, -0.312834, 0.321189],
    // 该 GLB 未归一化：原始高 12.84，此倍率约得 0.316 高、0.48 宽。
    scale: 0.0246,
    yawDeg: 28,
    maxTriangles: 7000,
    note: '圈③：河流另一侧的较高河岸，放大后略向外让开桥体',
  },
  {
    id: 'crescent-spring',
    name: '鸣沙山月牙泉',
    zone: 'desert',
    model: '模型/web/鸣沙山月牙泉.glb',
    direction: [-0.694, 0.338, -0.636],
    scale: 0.432,
    yawDeg: 35,
    maxTriangles: 12000,
  },
  {
    id: 'mogao-caves',
    name: '莫高窟',
    zone: 'desert',
    model: '模型/莫高窟.glb',
    direction: [-0.74, 0.578, -0.345],
    scale: 0.456,
    yawDeg: 18,
    maxTriangles: 12000,
  },
  {
    id: 'jiayuguan-pass',
    name: '嘉峪关',
    zone: 'desert',
    model: '模型/嘉峪关.glb',
    direction: [-0.4192, -0.1689, -0.892],
    scale: 0.432,
    yawDeg: -24,
    maxTriangles: 14000,
  },
  {
    id: 'zhangye-danxia',
    name: '张掖七彩丹霞',
    zone: 'desert',
    model: '模型/web/张掖七彩丹霞.glb',
    direction: [0.4305, 0.0073, -0.9026],
    scale: 0.48,
    yawDeg: 110,
    maxTriangles: 16000,
    note: '沙漠区偏一侧（较平坦的背面盆地，旋转星球后可看到）',
  },
  {
    id: 'sand-grid',
    name: '防沙田字格',
    zone: 'desert-edge',
    model: '模型/web/防沙田字格.glb',
    direction: [0.219, -0.2066, -0.9536],
    scale: 0.504,
    yawDeg: -16,
    maxTriangles: 12000,
    note: '草沙交界、近沙漠一侧：desertMask≈0.68；本轮减为 3 处之一',
  },
  {
    id: 'sand-grid-2',
    name: '防沙田字格',
    zone: 'desert-edge',
    cloneOf: 'sand-grid',
    model: '模型/web/防沙田字格.glb',
    direction: [-0.7481, -0.5022, -0.4337],
    scale: 0.504,
    yawDeg: 28,
    maxTriangles: 12000,
    note: '草沙交界、近沙漠一侧：desertMask≈0.68；本轮减为 3 处之二',
  },
  {
    id: 'sand-grid-4',
    name: '防沙田字格',
    zone: 'desert-edge',
    cloneOf: 'sand-grid',
    model: '模型/web/防沙田字格.glb',
    direction: [-0.0558, 0.9629, 0.264],
    scale: 0.504,
    yawDeg: 12,
    maxTriangles: 12000,
    note: '草沙交界、近沙漠一侧：desertMask≈0.68；本轮减为 3 处之三',
  },
  {
    id: 'gansu-museum',
    name: '甘肃省博物馆',
    zone: 'grass',
    model: '模型/甘肃省博物馆.glb',
    direction: [0.11674, 0.07711, 0.99016],
    scale: 0.432,
    yawDeg: -32,
    maxTriangles: 12000,
  },
  {
    id: 'zhagana',
    name: '扎尕那',
    zone: 'grass',
    model: '模型/web/扎尕那.glb',
    direction: [0.44415, -0.85926, 0.25377],
    scale: 0.552,
    yawDeg: 24,
    maxTriangles: 14000,
    note: '移至截图中央草坡腹地的开阔草地（无树处），四周树木间距充足',
  },
  {
    id: 'kongtong-temple',
    name: '崆峒山道观',
    zone: 'grass',
    model: '模型/web/崆峒山道观.glb',
    direction: [0.91789, -0.37487, -0.13018],
    scale: 0.552,
    yawDeg: 18,
    maxTriangles: 16000,
    note: '本轮新增：最新截图上方黑圈内的无树草地',
  },
  {
    id: 'qingyang-old-city',
    name: '庆阳环州故城',
    zone: 'grass',
    model: '模型/web/庆阳环州故城.glb',
    direction: [0.07883, -0.84413, -0.53031],
    scale: 0.48,
    yawDeg: -24,
    maxTriangles: 16000,
    note: '本轮新增：最新截图下方黑圈内的无树草地；为避让树间距略缩',
  },
  {
    id: 'lanzhou-beef-noodle',
    name: '兰州牛肉面',
    zone: 'grass',
    model: '模型/web/兰州牛肉面.glb',
    // 图二截图视角下屏幕中央的大片空草地（反投影后取离树 / 石径 / 地标最近的空位）。
    direction: [0.59644, -0.56931, -0.56582],
    scale: 0.5,
    yawDeg: 18,
    foundationScale: 0.52, // 碗底自带圆形木托，地基裙边收小到略宽于木托，避免近景出现大片浅色圆斑
    maxTriangles: 14000,
    note: '图二中央空草地：desertMask=0，离河 0.94 rad，四周无树遮挡、不压石径',
  },
];

// 把详情页图文内容并入地标配置（description / image / tags / highlights 供点击建筑后的侧边面板读取）。
for (const spec of LANDMARK_CONFIG) {
  const content = LANDMARK_CONTENT[spec.id];
  if (!content) continue;
  if (!spec.description) spec.description = content.description;
  if (!spec.image) spec.image = content.image;
  if (!spec.imageAspect) spec.imageAspect = content.imageAspect || 0;
  if (!spec.tags) spec.tags = content.tags || [];
  if (!spec.highlights) spec.highlights = content.highlights || [];
}
// 克隆体（额外两处防沙田字格）沿用主条目的图片比例。
for (const spec of LANDMARK_CONFIG) {
  if (!spec.imageAspect && spec.cloneOf) {
    const source = LANDMARK_CONFIG.find((item) => item.id === spec.cloneOf);
    if (source?.imageAspect) spec.imageAspect = source.imageAspect;
  }
}

export const LANDMARK_QUALITY = {
  compactTriangleFactor: 0.72, // 手机端的网格简化目标再收紧
  groundSink: 0.004, // 底部略压入地表，遮住球面曲率带来的细缝
  treeSafetyMargin: 0.04, // 与树冠中心保留的最小角距（弧度）
  neighbourSafetyMargin: 0.02, // 两个地标包围圈之间希望留出的角距
};

const DEG = Math.PI / 180;
const TAU = Math.PI * 2;
const UP = new THREE.Vector3(0, 1, 0);
const ONE = new THREE.Vector3(1, 1, 1);
const modelBaseUrl = new URL('../', import.meta.url);
const loader = new GLTFLoader();

/**
 * 地标周边的"清理区"：草叶和树木都不能长在建筑底座及地基裙边范围内。
 * 返回 [{ id, direction, angle, cos }]，direction 是球面单位方向。
 */
export function getLandmarkClearZones(angle = 0.16) {
  return LANDMARK_CONFIG.map((spec) => ({
    id: spec.id,
    direction: resolveDirection(spec),
    angle,
    cos: Math.cos(angle),
  }));
}

function resolveDirection(spec) {
  if (Array.isArray(spec.direction) && spec.direction.length === 3) {
    return new THREE.Vector3(...spec.direction).normalize();
  }
  if (Array.isArray(spec.lonLat) && spec.lonLat.length === 2) {
    const lon = spec.lonLat[0] * DEG;
    const lat = spec.lonLat[1] * DEG;
    return new THREE.Vector3(
      Math.cos(lat) * Math.cos(lon),
      Math.sin(lat),
      Math.cos(lat) * Math.sin(lon),
    ).normalize();
  }
  throw new Error('地标配置必须提供 direction[x,y,z] 或 lonLat[lon,lat]');
}

function trianglesIn(object) {
  let triangles = 0;
  object.traverse((child) => {
    if (!child.isMesh || !child.geometry) return;
    const index = child.geometry.index;
    triangles += (index ? index.count : child.geometry.attributes.position.count) / 3;
  });
  return triangles;
}

function removeMountingPegs(root) {
  const pegs = [];
  root.traverse((object) => {
    if (object.name === 'mounting_peg') pegs.push(object);
  });
  for (const peg of pegs) peg.parent?.remove(peg);
}

function textureOf(mesh) {
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return materials.some(
    (material) =>
      material &&
      (material.map || material.normalMap || material.roughnessMap || material.metalnessMap ||
        material.emissiveMap || material.alphaMap),
  );
}

function makeVertexIndexed(geometry) {
  if (geometry.index) return geometry.index;
  const count = geometry.attributes.position.count;
  const index = new Uint32Array(count);
  for (let i = 0; i < count; i += 1) index[i] = i;
  geometry.setIndex(new THREE.BufferAttribute(index, 1));
  return geometry.index;
}

/**
 * Meshopt 简化只保留原顶点数组，索引仍指向原来的位置 / 法线 / 颜色属性；
 * UV 保留着（单网格带贴图模型），多部件粘土模型已转成顶点色。
 */
function simplifyGeometry(geometry, targetTriangles) {
  if (!geometry?.attributes?.position || !(targetTriangles > 0)) return 0;
  let index = geometry.index;
  if (!index) index = makeVertexIndexed(geometry);
  const before = index.count / 3;
  const target = Math.max(3, Math.floor(targetTriangles / 3) * 3);
  if (before <= target) return before;
  try {
    const [simplified] = MeshoptSimplifier.simplify(
      index.array,
      geometry.attributes.position.array,
      3,
      target * 3,
      0.02,
      [],
    );
    if (simplified.length < index.count) {
      geometry.setIndex(new THREE.BufferAttribute(simplified, 1));
      geometry.index.needsUpdate = true;
      return simplified.length / 3;
    }
  } catch (error) {
    console.warn('地标网格简化失败，继续使用原网格：', error);
  }
  return before;
}

/**
 * 黏土风格的多部件景点（莫高窟 / 嘉峪关 / 博物馆）由上百个小 Mesh 组成，
 * 每个部件只有基础色。把它们烘焙成顶点色并合并为一个 Mesh，能把 100+ 次绘制
 * 调用降到 1 次，同时保留原有的配色与外形。
 */
function mergeUntexturedParts(scene, spec) {
  scene.updateMatrixWorld(true);
  const rootInverse = new THREE.Matrix4().copy(scene.matrixWorld).invert();
  const relative = new THREE.Matrix4();
  const geometries = [];
  const usedMaterials = [];

  scene.traverse((object) => {
    if (!object.isMesh || !object.geometry) return;
    const material = Array.isArray(object.material) ? object.material[0] : object.material;
    if (!material) return;
    let geometry = object.geometry.clone();
    relative.multiplyMatrices(rootInverse, object.matrixWorld);
    geometry.applyMatrix4(relative);
    for (const name of Object.keys(geometry.attributes)) {
      if (name !== 'position' && name !== 'normal') geometry.deleteAttribute(name);
    }
    if (geometry.index) geometry = geometry.toNonIndexed();
    if (!geometry.attributes.normal) geometry.computeVertexNormals();
    const count = geometry.attributes.position.count;
    const color = new Float32Array(count * 3);
    const materialColor = material.color || { r: 1, g: 1, b: 1 };
    for (let i = 0; i < count; i += 1) {
      color[i * 3] = materialColor.r;
      color[i * 3 + 1] = materialColor.g;
      color[i * 3 + 2] = materialColor.b;
    }
    geometry.setAttribute('color', new THREE.BufferAttribute(color, 3));
    geometries.push(geometry);
    usedMaterials.push(material);
  });

  if (!geometries.length) throw new Error('地标 GLB 内没有可合并的网格');
  const merged = mergeGeometries(geometries, false);
  if (!merged) throw new Error('地标网格合并失败');
  for (const geometry of geometries) geometry.dispose();
  for (const material of usedMaterials) material.dispose?.();
  // 合并必须转非索引；先用位置 / 法线 / 颜色焊回索引，meshopt 才能跨面折叠。
  const welded = mergeVertices(merged, 1e-4);
  merged.dispose();
  const mesh = new THREE.Mesh(
    welded,
    new THREE.MeshStandardMaterial({
      color: 0xffffff,
      vertexColors: true,
      roughness: 0.86,
      metalness: 0,
      fog: false,
    }),
  );
  mesh.name = `${spec.id}-merged`;
  return mesh;
}

function buildWhitePagodaPlaceholder() {
  const group = new THREE.Group();
  group.name = 'placeholder-white-pagoda';
  const wall = new THREE.MeshStandardMaterial({ color: '#f3ecdc', roughness: 0.86, metalness: 0 });
  const roof = new THREE.MeshStandardMaterial({ color: '#6a574b', roughness: 0.9, metalness: 0 });
  const stone = new THREE.MeshStandardMaterial({ color: '#b7aa92', roughness: 0.95, metalness: 0 });
  const gold = new THREE.MeshStandardMaterial({ color: '#d8aa54', roughness: 0.68, metalness: 0.18 });
  const add = (geometry, material, y) => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.y = y;
    group.add(mesh);
  };
  add(new THREE.CylinderGeometry(0.21, 0.235, 0.055, 8), stone, 0.0275);
  add(new THREE.CylinderGeometry(0.115, 0.135, 0.19, 8), wall, 0.15);
  add(new THREE.CylinderGeometry(0.045, 0.22, 0.075, 8), roof, 0.2825);
  add(new THREE.CylinderGeometry(0.082, 0.102, 0.135, 8), wall, 0.385);
  add(new THREE.CylinderGeometry(0.035, 0.18, 0.065, 8), roof, 0.485);
  add(new THREE.CylinderGeometry(0.055, 0.072, 0.095, 8), wall, 0.562);
  add(new THREE.CylinderGeometry(0.018, 0.142, 0.055, 8), roof, 0.6375);
  add(new THREE.CylinderGeometry(0.0, 0.034, 0.125, 8), gold, 0.726);
  add(new THREE.SphereGeometry(0.026, 8, 6), gold, 0.795);
  // 归一化到高度 1、底部 y=0、水平中心在原点，后续与真实模型共用同一套缩放 / 落位代码。
  group.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(group);
  const center = box.getCenter(new THREE.Vector3());
  const height = box.max.y - box.min.y;
  for (const child of group.children) {
    child.position.x -= center.x;
    child.position.z -= center.z;
    child.position.y -= box.min.y;
  }
  group.scale.setScalar(1 / height);
  const holder = new THREE.Group();
  holder.name = 'white-pagoda-normalized';
  holder.add(group);
  return holder;
}

function buildGenericFallback(spec) {
  const group = new THREE.Group();
  group.name = `${spec.id}-fallback`;
  const isDesert = spec.zone === 'desert' || spec.zone === 'desert-edge';
  const tone = isDesert ? '#c59a54' : '#a79c84';
  const material = new THREE.MeshStandardMaterial({ color: tone, roughness: 0.9, metalness: 0 });
  const pedestal = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.26, 0.1, 6), material);
  pedestal.position.y = 0.05;
  const column = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.13, 0.55, 6), material);
  column.position.y = 0.375;
  const cap = new THREE.Mesh(new THREE.ConeGeometry(0.16, 0.17, 6), material);
  cap.position.y = 0.735;
  group.add(pedestal, column, cap);
  return group;
}

function makeTexturedModel(root) {
  const box = new THREE.Box3().setFromObject(root);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  root.position.x -= center.x;
  root.position.y -= box.min.y;
  root.position.z -= center.z;
  return {
    root,
    size,
    mode: 'scene',
  };
}

function normalizeMergedMesh(mesh) {
  const box = new THREE.Box3().setFromObject(mesh);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  mesh.position.x -= center.x;
  mesh.position.y -= box.min.y;
  mesh.position.z -= center.z;
  return { root: mesh, size, mode: 'merged' };
}

function getRiverFrame(riverField, direction) {
  const river = nearestRiver(riverField, direction.x, direction.y, direction.z);
  const count = riverField.count;
  const i = river.index;
  const prev = ((i - 1 + count) % count) * 3;
  const next = ((i + 1) % count) * 3;
  const tangent = new THREE.Vector3(
    riverField.dirs[next] - riverField.dirs[prev],
    riverField.dirs[next + 1] - riverField.dirs[prev + 1],
    riverField.dirs[next + 2] - riverField.dirs[prev + 2],
  );
  tangent.addScaledVector(direction, -tangent.dot(direction)).normalize();
  const centreDir = new THREE.Vector3(
    riverField.dirs[i * 3],
    riverField.dirs[i * 3 + 1],
    riverField.dirs[i * 3 + 2],
  ).normalize();
  return { river, tangent, centreDir };
}

function quaternionFromBasis(x, y, z) {
  return new THREE.Quaternion().setFromRotationMatrix(
    new THREE.Matrix4().makeBasis(x, y, z),
  );
}

function orientationFor(spec, direction, riverField) {
  const yaw = (Number(spec.yawDeg) || 0) * DEG;
  let quaternion;
  const meta = {};
  if (spec.orientation === 'river-cross') {
    const frame = getRiverFrame(riverField, direction);
    const axis = new THREE.Vector3().crossVectors(direction, frame.tangent).normalize();
    // 本地 +X 是中山桥的最大水平轴（桥跨方向），本地 +Z 对齐河流切线。
    quaternion = quaternionFromBasis(axis, direction, frame.tangent);
    meta.bridgeAxis = axis;
    meta.riverTangent = frame.tangent;
    meta.riverFrame = frame;
  } else if (spec.orientation === 'away-from-river') {
    const frame = getRiverFrame(riverField, direction);
    const toRiver = frame.centreDir
      .clone()
      .addScaledVector(direction, -frame.centreDir.dot(direction))
      .normalize();
    const away = toRiver.negate();
    // 模型本地 +Z 是正面；本地 Y 仍是球面法线，X = normal × away。
    const right = new THREE.Vector3().crossVectors(direction, away).normalize();
    quaternion = quaternionFromBasis(right, direction, away);
    meta.awayFromRiver = away;
  } else {
    quaternion = new THREE.Quaternion().setFromUnitVectors(UP, direction);
    // 绕本地 Y（对齐球面法线后）旋转配置表中的偏转角。
  }
  if (Math.abs(yaw) > 1e-7) {
    quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(UP, yaw));
  }
  return { quaternion: quaternion.normalize(), meta };
}

function wrapWithScale(root, scale, name) {
  const group = new THREE.Group();
  group.name = name;
  group.add(root);
  group.scale.setScalar(scale);
  return group;
}

const FOUNDATION_EARTH = 0x7a5a3c;

/**
 * 建筑底下的"地基裙边"：从模型底座边缘向外、向下缓坡张开并埋进球体表面，
 * 颜色取自当地地表色，用来遮住底座与球面之间的缝隙，消除漂浮感。
 */
function buildFoundation(spec, footprintRadius, groundColor) {
  const r = Math.max(footprintRadius, 0.1);
  const profile = [
    [0, -0.006],
    [r * 0.78, -0.006],
    [r * 0.95, -0.008],
    [r * 1.02, -0.022],
    [r * 1.12, -0.042],
    [r * 1.28, -0.068],
    [r * 1.5, -0.095],
    [r * 1.8, -0.15],
    [r * 2.1, -0.24],
  ].map(([radius, y]) => new THREE.Vector2(radius, y));
  const geometry = new THREE.LatheGeometry(profile, 36);
  // 直接取当地地表色，只留一点点土壤感，避免在沙漠/草地上显出一圈异色底座。
  const color = (groundColor ? groundColor.clone() : new THREE.Color('#8fae5a'));
  color.lerp(new THREE.Color(FOUNDATION_EARTH), 0.05);
  // 沙漠地表在阳光下更亮更暖，裙边稍提亮以抵消侧坡朝向带来的明度差。
  if (spec.zone === 'desert' || spec.zone === 'desert-edge') {
    color.multiplyScalar(1.16);
  }
  const material = new THREE.MeshStandardMaterial({
    color,
    roughness: 0.97,
    metalness: 0,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = `foundation:${spec.id}`;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.frustumCulled = true;
  return mesh;
}

/** 同时下载 / 解析的地标数量；首屏已先绘出，剩下的模型并行补齐。 */
const LANDMARK_LOAD_CONCURRENCY = 3;

/** 短暂让出主线程，避免连续解析模型时长时间占住事件循环。 */
function yieldToMainFrame() {
  return new Promise((resolve) => {
    // 不依赖 requestAnimationFrame / scheduler.yield：在低帧率或后台标签下，
    // 它们可能要等到下一帧才恢复，反而把地标加载拖慢数倍。setTimeout(0)
    // 仍会把控制权还给事件循环与绘制，但不会被帧率卡住。
    setTimeout(resolve, 0);
  });
}

export function createLandmarks({
  planetRoot,
  planetRadius,
  terrainHeightAt,
  riverField,
  desertField,
  treeSamples = [],
  groundColorAt = null,
  compact = false,
  onProgress = null,
  deferStart = false,
}) {
  const landmarkRoot = new THREE.Group();
  landmarkRoot.name = 'landmarks';
  planetRoot.add(landmarkRoot);

  const state = {
    ready: false,
    loading: !deferStart,
    total: LANDMARK_CONFIG.length,
    loaded: 0,
    glbCount: 0,
    placeholderCount: 0,
    fallbackCount: 0,
    totalTrianglesBefore: 0,
    totalTrianglesAfter: 0,
    errors: [],
    entries: [],
    minimumPairClearance: null,
    minTreeClearance: null,
  };
  const entryById = new Map();
  const objectById = new Map();
  const neighbours = [];
  const preparedTemplates = new Map();

  function makeEntry(spec, direction, object, info) {
    const height = terrainHeightAt(direction);
    const river = nearestRiver(riverField, direction.x, direction.y, direction.z);
    const dry = desertMask(desertField, direction.x, direction.y, direction.z, 0.026);
    const oriented = orientationFor(spec, direction, riverField);
    const groundOffset = spec.groundOffset ?? -LANDMARK_QUALITY.groundSink;
    object.quaternion.copy(oriented.quaternion);
    object.position.copy(direction).multiplyScalar(
      planetRadius + height + groundOffset,
    );
    object.userData.landmarkId = spec.id;
    object.userData.landmarkName = spec.name;
    objectById.set(spec.id, object);
    landmarkRoot.add(object);
    object.updateMatrixWorld(true);

    const scale = spec.scale;
    const scaledSize = info.size.clone().multiplyScalar(scale);
    const footprintRadius = Math.max(scaledSize.x, scaledSize.z) * 0.5;
    const footprintAngle = footprintRadius / planetRadius;

    // 除横跨河流的中山桥外，给每个建筑底座加一圈与地表同色的缓坡地基，
    // 把模型底座和球体连成一体。
    if (spec.orientation !== 'river-cross') {
      let groundColor = null;
      try {
        if (groundColorAt) groundColor = groundColorAt(direction);
      } catch (error) {
        console.warn(`地标地基取色失败：${spec.name}`, error);
      }
      const foundation = buildFoundation(
        spec,
        footprintRadius * (spec.foundationScale ?? 1),
        groundColor,
      );
      foundation.position.copy(object.position);
      foundation.quaternion.copy(object.quaternion);
      foundation.userData.foundationOf = spec.id;
      landmarkRoot.add(foundation);
    }
    let nearestTree = Infinity;
    for (const tree of treeSamples) {
      const cosine = direction.x * tree.x + direction.y * tree.y + direction.z * tree.z;
      const angle = Math.acos(Math.max(-1, Math.min(1, cosine)));
      if (angle < nearestTree) nearestTree = angle;
    }
    const upVector = UP.clone().applyQuaternion(oriented.quaternion);
    const north = new THREE.Vector3(0, 0, 1).applyQuaternion(oriented.quaternion);

    // 用模型的实际包围半径再采样 8 个方向，记录落点附近的起伏（用于贴地自检）。
    const upRef = Math.abs(direction.y) < 0.9 ? UP : new THREE.Vector3(1, 0, 0);
    const t1 = new THREE.Vector3().crossVectors(direction, upRef).normalize();
    const t2 = new THREE.Vector3().crossVectors(direction, t1).normalize();
    let minHeight = height;
    let maxHeight = height;
    for (let k = 0; k < 8; k += 1) {
      const angle = (k / 8) * TAU;
      const sampleDir = direction
        .clone()
        .addScaledVector(t1, Math.cos(angle) * footprintAngle * 0.85)
        .addScaledVector(t2, Math.sin(angle) * footprintAngle * 0.85)
        .normalize();
      const sampleHeight = terrainHeightAt(sampleDir);
      minHeight = Math.min(minHeight, sampleHeight);
      maxHeight = Math.max(maxHeight, sampleHeight);
    }

    const entry = {
      id: spec.id,
      name: spec.name,
      zone: spec.zone,
      description: spec.description || '',
      image: spec.image || '',
      imageAspect: Number(spec.imageAspect) || 0,
      tags: Array.isArray(spec.tags) ? spec.tags.slice() : [],
      highlights: Array.isArray(spec.highlights) ? spec.highlights.slice() : [],
      source: info.source,
      model: spec.model,
      pendingModel: Boolean(spec.pendingModel),
      direction: direction.toArray().map((value) => +value.toFixed(6)),
      scale,
      yawDeg: spec.yawDeg || 0,
      orientation: spec.orientation || 'normal',
      groundHeight: +height.toFixed(4),
      terrainReliefUnderFootprint: +(maxHeight - minHeight).toFixed(4),
      groundOffset: +groundOffset.toFixed(4),
      baseGap: +(
        object.position.length() - (planetRadius + terrainHeightAt(direction))
      ).toFixed(4),
      desertMask: +dry.toFixed(3),
      riverEdgeGap: +(river.angle - river.halfWidth).toFixed(3),
      nearestTreeAngle: Number.isFinite(nearestTree) ? +nearestTree.toFixed(3) : null,
      footprintAngle: +footprintAngle.toFixed(3),
      treeClearance: Number.isFinite(nearestTree)
        ? +(nearestTree - footprintAngle - LANDMARK_QUALITY.treeSafetyMargin).toFixed(3)
        : null,
      size: scaledSize.toArray().map((value) => +value.toFixed(3)),
      uprightDot: +upVector.dot(direction).toFixed(6),
      trianglesBefore: info.trianglesBefore,
      trianglesAfter: info.trianglesAfter,
      mergeMode: info.mode,
      cloneOf: spec.cloneOf || null,
    };

    if (oriented.meta.bridgeAxis) {
      const axis = oriented.meta.bridgeAxis;
      const tangent = oriented.meta.riverTangent;
      const halfSpanAngle = scaledSize.x * 0.5 / planetRadius;
      const endA = direction.clone().addScaledVector(axis, halfSpanAngle).normalize();
      const endB = direction.clone().addScaledVector(axis, -halfSpanAngle).normalize();
      entry.bridge = {
        axis: axis.toArray().map((value) => +value.toFixed(6)),
        riverTangent: tangent.toArray().map((value) => +value.toFixed(6)),
        perpendicularity: +Math.abs(axis.dot(tangent)).toFixed(6),
        spanLength: +scaledSize.x.toFixed(3),
        halfSpanAngle: +halfSpanAngle.toFixed(3),
        riverHalfWidth: +oriented.meta.riverFrame.river.halfWidth.toFixed(4),
        spansRiver: halfSpanAngle > oriented.meta.riverFrame.river.halfWidth + 0.02,
        bankHeights: [
          +terrainHeightAt(endA).toFixed(3),
          +terrainHeightAt(endB).toFixed(3),
        ],
      };
    }
    if (oriented.meta.awayFromRiver) {
      entry.faceAwayFromRiverDot = +north.dot(oriented.meta.awayFromRiver).toFixed(6);
      entry.awayFromRiver = oriented.meta.awayFromRiver.toArray()
        .map((value) => +value.toFixed(6));
    }
    entryById.set(spec.id, entry);
    state.entries.push(entry);
  }

  function recordNeighbours() {
    const entries = state.entries;
    let minimum = Infinity;
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const a = entries[i];
        const b = entries[j];
        const dot =
          a.direction[0] * b.direction[0] +
          a.direction[1] * b.direction[1] +
          a.direction[2] * b.direction[2];
        const angle = Math.acos(Math.max(-1, Math.min(1, dot)));
        const clearance = angle - a.footprintAngle - b.footprintAngle;
        neighbours.push({
          a: a.id,
          b: b.id,
          angle: +angle.toFixed(3),
          clearance: +clearance.toFixed(3),
        });
        if (clearance < minimum) minimum = clearance;
      }
    }
    neighbours.sort((a, b) => a.clearance - b.clearance);
    state.minimumPairClearance = Number.isFinite(minimum) ? +minimum.toFixed(3) : null;
    state.minTreeClearance = entries.reduce(
      (minimumTree, entry) =>
        entry.treeClearance === null ? minimumTree : Math.min(minimumTree, entry.treeClearance),
      Infinity,
    );
    if (!Number.isFinite(state.minTreeClearance)) state.minTreeClearance = null;
  }

  async function loadOne(spec) {
    const direction = resolveDirection(spec);
    let info;
    try {
      if (spec.cloneOf) {
        const template = preparedTemplates.get(spec.cloneOf);
        if (!template) throw new Error(`cloneOf 引用的 ${spec.cloneOf} 尚未加载`);
        info = {
          ...template.info,
          root: template.info.root.clone(true),
        };
      } else if (!spec.model) {
        if (spec.placeholder === 'white-pagoda') {
          const root = buildWhitePagodaPlaceholder();
          root.updateMatrixWorld(true);
          const size = new THREE.Box3().setFromObject(root).getSize(new THREE.Vector3());
          info = {
            root,
            size,
            mode: 'placeholder',
            source: 'placeholder',
            trianglesBefore: trianglesIn(root),
            trianglesAfter: trianglesIn(root),
          };
        } else {
          throw new Error('没有 model 路径也没有可用的 placeholder');
        }
      } else {
        const gltf = await loader.loadAsync(new URL(spec.model, modelBaseUrl).href);
        const scene = gltf.scene;
        scene.updateMatrixWorld(true);
        removeMountingPegs(scene);
        scene.updateMatrixWorld(true);
        const meshes = [];
        scene.traverse((child) => {
          if (child.isMesh) meshes.push(child);
        });
        if (!meshes.length) throw new Error('GLB 不包含 mesh');
        const before = trianglesIn(scene);
        const hasTexturedMaterial = meshes.some(textureOf);
        let processed;
        let mode;
        if (meshes.length > 2 && !hasTexturedMaterial) {
          const merged = mergeUntexturedParts(scene, spec);
          mode = 'merged';
          processed = normalizeMergedMesh(merged);
        } else {
          mode = 'scene';
          processed = makeTexturedModel(scene);
        }
        const budget = Math.max(
          3,
          Math.round(spec.maxTriangles * (compact ? LANDMARK_QUALITY.compactTriangleFactor : 1)),
        );
        let after = 0;
        if (processed.root.isMesh) {
          after = simplifyGeometry(processed.root.geometry, budget);
        } else {
          const beforeCount = trianglesIn(processed.root);
          const ratio = Math.min(1, budget / Math.max(1, beforeCount));
          processed.root.traverse((child) => {
            if (!child.isMesh) return;
            const current = trianglesIn(child);
            after += simplifyGeometry(child.geometry, Math.max(3, Math.round(current * ratio)));
          });
        }
        info = {
          ...processed,
          source: 'glb',
          trianglesBefore: before,
          trianglesAfter: after,
          mode,
        };
      }
    } catch (error) {
      console.error(`地标 GLB 加载失败：${spec.name}，使用占位几何体。`, error);
      state.errors.push({
        id: spec.id,
        name: spec.name,
        message: String(error?.message || error),
      });
      const root = buildGenericFallback(spec);
      root.updateMatrixWorld(true);
      const size = new THREE.Box3().setFromObject(root).getSize(new THREE.Vector3());
      info = {
        root,
        size,
        mode: 'fallback',
        source: 'fallback',
        trianglesBefore: trianglesIn(root),
        trianglesAfter: trianglesIn(root),
      };
    }

    const wrapped = wrapWithScale(info.root, spec.scale, `landmark:${spec.id}`);
    wrapped.traverse((child) => {
      if (!child.isMesh) return;
      child.castShadow = false;
      child.receiveShadow = false;
      child.frustumCulled = true;
    });
    makeEntry(spec, direction, wrapped, info);
    state.loaded += 1;
    if (info.source === 'glb') state.glbCount += 1;
    else if (info.source === 'placeholder') state.placeholderCount += 1;
    else state.fallbackCount += 1;
    state.totalTrianglesBefore += info.trianglesBefore || 0;
    state.totalTrianglesAfter += info.trianglesAfter || 0;
    if (!spec.cloneOf) preparedTemplates.set(spec.id, { info });
  }

  function notifyProgress(spec) {
    if (typeof onProgress !== 'function') return;
    try {
      onProgress({
        loaded: state.loaded,
        total: state.total,
        id: spec.id,
        name: spec.name,
      });
    } catch (error) {
      console.warn('地标加载进度回调失败：', error);
    }
  }

  async function loadAll() {
    try {
      try {
        await MeshoptSimplifier.ready;
      } catch (error) {
        console.warn('meshoptimizer 未就绪，地标将保留原网格：', error);
      }
      // 把非 clone 的模型放进并发池：先加载初始镜头（+Z 一侧）能看到的建筑，
      // 下载并行、解析逐个让出一帧，既不阻塞首屏，也比串行快得多。
      const rankedPrimary = LANDMARK_CONFIG
        .map((spec, index) => ({ spec, index, front: resolveDirection(spec).z }))
        .filter((item) => !item.spec.cloneOf)
        .sort((a, b) => b.front - a.front || a.index - b.index)
        .map((item) => item.spec);
      const cloneSpecs = LANDMARK_CONFIG.filter((spec) => spec.cloneOf);

      let cursor = 0;
      const worker = async () => {
        while (cursor < rankedPrimary.length) {
          const spec = rankedPrimary[cursor];
          cursor += 1;
          await loadOne(spec);
          notifyProgress(spec);
          await yieldToMainFrame();
        }
      };
      const workerCount = Math.max(1, Math.min(LANDMARK_LOAD_CONCURRENCY, rankedPrimary.length));
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      for (const spec of cloneSpecs) {
        await loadOne(spec);
        notifyProgress(spec);
      }

      // 并发加载顺序打乱了 entries，这里恢复为配置顺序，保证拾取 / 调试输出稳定。
      const orderIndex = new Map(LANDMARK_CONFIG.map((spec, index) => [spec.id, index]));
      state.entries.sort((a, b) => (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0));
      recordNeighbours();
    } catch (error) {
      console.error('地标加载器初始化失败：', error);
      state.errors.push({ id: 'loader', message: String(error?.message || error) });
    } finally {
      state.loading = false;
      state.ready = true;
    }
  }

  let loadPromise = null;
  function startLoad() {
    if (!loadPromise) {
      state.loading = true;
      loadPromise = loadAll();
    }
    return loadPromise;
  }
  if (!deferStart) startLoad();

  return {
    root: landmarkRoot,
    config: LANDMARK_CONFIG,
    start: startLoad,
    getState() {
      return {
        ready: state.ready,
        loading: state.loading,
        total: state.total,
        uniqueModelCount: new Set(state.entries.map((entry) => entry.model).filter(Boolean)).size,
        loaded: state.loaded,
        glbCount: state.glbCount,
        placeholderCount: state.placeholderCount,
        fallbackCount: state.fallbackCount,
        totalTrianglesBefore: state.totalTrianglesBefore,
        totalTrianglesAfter: state.totalTrianglesAfter,
        errors: state.errors.slice(),
        minimumPairClearance: state.minimumPairClearance,
        minTreeClearance: state.minTreeClearance,
        entries: state.entries,
        separations: neighbours,
      };
    },
    /** 便于自检与后续扩展的查询；不绑定任何点击事件。 */
    getEntry(id) {
      return entryById.get(id) || null;
    },
    /** 取某个地标落位的根节点（用于相机聚焦等后续交互）。 */
    getObject(id) {
      return objectById.get(id) || null;
    },
    /**
     * 用射线拾取地标建筑：返回按距离从近到远的命中列表
     * `[{ entry, object, point, distance }]`，未命中返回空数组。
     * 只做几何拾取，不处理遮挡（星球遮挡由调用方结合 planetMesh 判断）。
     */
    pick(raycaster) {
      if (!raycaster) return [];
      landmarkRoot.updateMatrixWorld(true);
      const intersections = raycaster.intersectObject(landmarkRoot, true);
      const hits = [];
      for (const intersection of intersections) {
        let node = intersection.object;
        let owner = null;
        while (node && node !== landmarkRoot) {
          const landmarkId = node.userData && node.userData.landmarkId;
          if (landmarkId && entryById.has(landmarkId)) {
            owner = node;
            break;
          }
          node = node.parent;
        }
        if (!owner) continue;
        const entry = entryById.get(owner.userData.landmarkId);
        if (!entry) continue;
        hits.push({
          entry,
          object: owner,
          point: intersection.point.clone(),
          distance: intersection.distance,
        });
      }
      hits.sort((a, b) => a.distance - b.distance);
      return hits;
    },
  };
}
