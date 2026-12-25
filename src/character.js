import * as THREE from '../vendor/three.module.min.js';
import { GLTFLoader } from '../vendor/addons/loaders/GLTFLoader.js';
import { MeshoptSimplifier } from '../vendor/addons/meshopt_simplifier.js';

/**
 * 小人与球面导航：
 * - 异步加载小人 GLB，按包围盒缩放到 0.31 个场景单位（与现有树木比例协调）。
 * - 点击星球表面 → 球面 slerp 行走，沿线铺浅色虚线，目标点放红旗与呼吸光圈。
 * - 行走中再次点击会从实时位置重新规划，旧路线 / 特效全部替换。
 */
export function createCharacterNavigation({
  planetRoot,
  planetMesh,
  camera,
  canvas,
  planetRadius,
  terrainHeightAt,
  startDirection,
  initialFaceHint,
  isReducedMotion,
  riverAt = null,
  compact = false,
  referenceTreeSize = 0.46,
  deferModelLoad = false,
}) {
  const TAU = Math.PI * 2;
  const UP = new THREE.Vector3(0, 1, 0);
  const Z_AXIS = new THREE.Vector3(0, 0, 1);
  const CHARACTER_HEIGHT = 0.31;
  const FLAG_HEIGHT = 0.235;
  const FOOT_CLEARANCE = 0.008;
  const WALK_ANGULAR_SPEED = 0.198; // rad/s = 0.18 * 1.1，沿球面弧长匀速
  const STOP_ANGLE = 0.075; // 在距目标红旗约半个身位处停下，避免与旗杆重叠
  // 过河小跳：河岸外侧起跳 / 落地，跨过河面时抬离地表，小跳高度约人物身高的 37%。
  const RIVER_BANK_MARGIN = 0.009; // 距水边再留一点干地才算「进河」
  const RIVER_BANK_STANDOFF = 0.012; // 起跳点 / 落地点退到岸边干地
  const RIVER_JUMP_MIN_LENGTH = 0.07; // 最短跳跃弧长（rad）
  const RIVER_JUMP_MERGE_GAP = 0.05;
  const JUMP_HEIGHT = 0.105;
  const JUMP_AIR_IN_START = 0.07;
  const JUMP_AIR_IN_END = 0.16;
  const JUMP_AIR_OUT_START = 0.84;
  const JUMP_AIR_OUT_END = 0.93;
  const DASH_STEP = 0.055;
  const DASH_LENGTH = 0.064;
  const DASH_WIDTH = 0.026;
  const DASH_LIFT = 0.012;
  const RING_DIAMETER = 0.46;
  const ARRIVAL_FEEDBACK_TIME = 0.5;
  const DASH_BEHIND_GAP = 0.035;
  const FOOTPRINT_LIFE = 1.1;
  const FOOTPRINT_CAPACITY = compact ? 14 : 24;

  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const smoothstep = (edge0, edge1, value) => {
    const t = clamp((value - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  };
  const angleBetween = (a, b) => Math.acos(clamp(a.dot(b), -1, 1));

  function tangentFrom(up, hint, out) {
    out.copy(hint).addScaledVector(up, -hint.dot(up));
    if (out.lengthSq() < 1e-8) {
      out.set(1, 0, 0).addScaledVector(up, -up.x);
      if (out.lengthSq() < 1e-8) out.set(0, 0, 1).addScaledVector(up, -up.z);
    }
    return out.normalize();
  }

  /**
   * 人物模型正面为本地 +Z。把本地 +Y 对齐球面法线，本地 +Z 对齐行走方向。
   */
  function characterQuaternion(up, face, out) {
    const z = _qZ.copy(face).addScaledVector(up, -face.dot(up));
    if (z.lengthSq() < 1e-8) return null;
    z.normalize();
    _qX.crossVectors(up, z).normalize();
    _qMatrix.makeBasis(_qX, up, z);
    return out.setFromRotationMatrix(_qMatrix);
  }

  /** 本地 +Y 对齐 up，本地 +Z 对齐 forward 的基准（旗子 / 光圈用）。 */
  function upForwardQuaternion(up, forward, out) {
    const z = _qZ.copy(forward).addScaledVector(up, -forward.dot(up));
    if (z.lengthSq() < 1e-8) return null;
    z.normalize();
    _qX.crossVectors(up, z).normalize();
    _qMatrix.makeBasis(_qX, up, z);
    return out.setFromRotationMatrix(_qMatrix);
  }

  const _qX = new THREE.Vector3();
  const _qZ = new THREE.Vector3();
  const _qMatrix = new THREE.Matrix4();
  const _pivotQuat = new THREE.Quaternion();
  const _flagQuat = new THREE.Quaternion();

  /* ---------------------------------------------------------------- */
  /* 角色本体、柔和脚下阴影                                             */
  /* ---------------------------------------------------------------- */

  const characterPivot = new THREE.Group();
  characterPivot.name = 'character-pivot';
  planetRoot.add(characterPivot);
  const characterAnim = new THREE.Group();
  characterPivot.add(characterAnim);

  function makeSoftShadowTexture() {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(64, 64, 5, 64, 64, 62);
    g.addColorStop(0, 'rgba(28,45,32,0.78)');
    g.addColorStop(0.48, 'rgba(28,45,32,0.4)');
    g.addColorStop(1, 'rgba(28,45,32,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  const shadowMaterial = new THREE.MeshBasicMaterial({
    map: makeSoftShadowTexture(),
    transparent: true,
    depthWrite: false,
    toneMapped: false,
  });
  const characterShadow = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), shadowMaterial);
  characterShadow.name = 'character-soft-shadow';
  characterShadow.rotation.x = -Math.PI / 2;
  characterShadow.position.y = 0.003;
  characterShadow.scale.setScalar(CHARACTER_HEIGHT * 0.7);
  characterShadow.renderOrder = 2;
  characterPivot.add(characterShadow);

  /* ---------------------------------------------------------------- */
  /* 状态                                                             */
  /* ---------------------------------------------------------------- */

  const startDir = startDirection.clone().normalize();
  const state = {
    dir: startDir.clone(),
    face: new THREE.Vector3(),
    mode: 'idle',
    targetDir: null,
    walk: null,
    routeVersion: 0,
    dashCount: 0,
    walkPhase: 0,
    walkBlend: 0,
    routeStartDir: null,
    lastHeight: 0,
    arrived: false,
    arrival: null,
    arrivalCount: 0,
    dashAngles: null,
    dashHidden: null,
    dashVisibleCount: 0,
    footprints: new Array(FOOTPRINT_CAPACITY).fill(null),
    footprintCursor: 0,
    footprintLastStep: -1,
    footprintsActive: 0,
    footprintMinFade: 0,
    activeJump: null,
    jumpCount: 0,
    jumpLift: 0,
  };
  tangentFrom(state.dir, initialFaceHint, state.face);
  characterQuaternion(state.dir, state.face, characterPivot.quaternion);
  state.lastHeight = terrainHeightAt(state.dir);
  characterPivot.position
    .copy(state.dir)
    .multiplyScalar(planetRadius + state.lastHeight + FOOT_CLEARANCE);

  const metrics = {
    characterLoaded: false,
    characterError: null,
    characterSource: null,
    characterHeight: 0,
    characterRawHeight: 0,
    characterTrianglesBefore: 0,
    characterTrianglesAfter: 0,
    flagLoaded: false,
    flagError: null,
    flagSource: null,
    flagHeight: 0,
    flagRawHeight: 0,
    armWeightedVertices: 0,
    legWeightedVertices: 0,
    treeReference: referenceTreeSize,
  };
  const boyArmUniforms = [];

  /* ---------------------------------------------------------------- */
  /* 主题贴图                                                         */
  /* ---------------------------------------------------------------- */

  function makeDashTexture() {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 96;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.shadowColor = 'rgba(255, 247, 198, 0.95)';
    ctx.shadowBlur = 14;
    const grad = ctx.createLinearGradient(0, 0, 256, 0);
    grad.addColorStop(0, 'rgba(255, 246, 205, 0.94)');
    grad.addColorStop(0.5, 'rgba(255, 254, 232, 1)');
    grad.addColorStop(1, 'rgba(255, 246, 205, 0.94)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.roundRect(20, 30, 216, 36, 18);
    ctx.fill();
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
  }

  function makeRingTexture() {
    const c = document.createElement('canvas');
    c.width = c.height = 256;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, 256, 256);
    const g = ctx.createRadialGradient(128, 128, 46, 128, 128, 124);
    g.addColorStop(0.0, 'rgba(255, 244, 188, 0)');
    g.addColorStop(0.42, 'rgba(255, 244, 188, 0)');
    g.addColorStop(0.54, 'rgba(255, 248, 214, 0.22)');
    g.addColorStop(0.64, 'rgba(255, 246, 198, 0.6)');
    g.addColorStop(0.74, 'rgba(255, 235, 156, 0.12)');
    g.addColorStop(1.0, 'rgba(255, 244, 188, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 256);
    ctx.shadowColor = 'rgba(255, 247, 198, 0.95)';
    ctx.shadowBlur = 12;
    ctx.strokeStyle = 'rgba(255, 253, 238, 0.95)';
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.arc(128, 128, 78, 0, TAU);
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = 'rgba(255, 246, 205, 0.66)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(128, 128, 61, 0, TAU);
    ctx.stroke();
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
  }

  const dashGeometry = new THREE.PlaneGeometry(1, 1);
  const dashMaterial = new THREE.MeshBasicMaterial({
    map: makeDashTexture(),
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    toneMapped: false,
    color: 0xffffff,
  });
  const ringMaterial = new THREE.MeshBasicMaterial({
    map: makeRingTexture(),
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    toneMapped: false,
    opacity: 0.9,
    color: 0xffffff,
  });
  const ringMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), ringMaterial);
  ringMesh.name = 'navigation-target-ring';
  ringMesh.visible = false;
  ringMesh.renderOrder = 3;
  planetRoot.add(ringMesh);

  function makeFootprintTexture() {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, 128, 128);
    ctx.shadowColor = 'rgba(255, 246, 198, 0.95)';
    ctx.shadowBlur = 8;
    ctx.fillStyle = 'rgba(255, 248, 212, 0.96)';
    // 朝 +X（行进方向）的简化脚印：前掌大椭圆 + 后跟小椭圆。
    ctx.beginPath();
    ctx.ellipse(78, 64, 24, 19, 0, 0, TAU);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(35, 64, 16, 13, 0, 0, TAU);
    ctx.fill();
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
  }

  // 脚印拖尾：实例化平面 + 每实例 instanceFade 属性，随时间渐隐。
  const footprintGeometry = new THREE.PlaneGeometry(1, 1);
  const footprintFadeArray = new Float32Array(FOOTPRINT_CAPACITY);
  const footprintFadeAttribute = new THREE.InstancedBufferAttribute(footprintFadeArray, 1);
  footprintGeometry.setAttribute('instanceFade', footprintFadeAttribute);
  const footprintMaterial = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uMap: { value: makeFootprintTexture() },
      uColor: { value: new THREE.Color('#fff1be') },
    },
    vertexShader: [
      'attribute float instanceFade;',
      'varying float vFade;',
      'varying vec2 vUv;',
      'void main() {',
      '  vUv = uv;',
      '  vFade = instanceFade;',
      '  vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4(position, 1.0);',
      '  gl_Position = projectionMatrix * mvPosition;',
      '}',
    ].join('\n'),
    fragmentShader: [
      'uniform sampler2D uMap;',
      'uniform vec3 uColor;',
      'varying float vFade;',
      'varying vec2 vUv;',
      'void main() {',
      '  float alpha = texture2D(uMap, vUv).a * vFade * 0.94;',
      '  if (alpha < 0.01) discard;',
      '  gl_FragColor = vec4(uColor, alpha);',
      '  #include <colorspace_fragment>',
      '}',
    ].join('\n'),
  });
  const footprintMesh = new THREE.InstancedMesh(
    footprintGeometry,
    footprintMaterial,
    FOOTPRINT_CAPACITY,
  );
  footprintMesh.name = 'navigation-footprints';
  footprintMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  footprintMesh.frustumCulled = false;
  footprintMesh.renderOrder = 2;
  const footprintZero = new THREE.Matrix4().makeScale(0, 0, 0);
  for (let i = 0; i < FOOTPRINT_CAPACITY; i++) {
    footprintMesh.setMatrixAt(i, footprintZero);
  }
  footprintMesh.instanceMatrix.needsUpdate = true;
  planetRoot.add(footprintMesh);

  /* ---------------------------------------------------------------- */
  /* 地形贴合并对齐                                                   */
  /* ---------------------------------------------------------------- */

  function surfaceNormalAt(dir) {
    const eps = 0.018;
    const ref = Math.abs(dir.y) < 0.86 ? UP : new THREE.Vector3(1, 0, 0);
    const t1 = new THREE.Vector3().crossVectors(dir, ref).normalize();
    const t2 = new THREE.Vector3().crossVectors(dir, t1).normalize();
    const h0 = terrainHeightAt(dir);
    const hp1 = terrainHeightAt(dir.clone().addScaledVector(t1, eps).normalize());
    const hm1 = terrainHeightAt(dir.clone().addScaledVector(t1, -eps).normalize());
    const hp2 = terrainHeightAt(dir.clone().addScaledVector(t2, eps).normalize());
    const hm2 = terrainHeightAt(dir.clone().addScaledVector(t2, -eps).normalize());
    const s1 = (hp1 - hm1) / (2 * eps * planetRadius);
    const s2 = (hp2 - hm2) / (2 * eps * planetRadius);
    return dir
      .clone()
      .addScaledVector(t1, -s1)
      .addScaledVector(t2, -s2)
      .normalize();
  }

  function clearFootprints() {
    state.footprints.fill(null);
    state.footprintCursor = 0;
    state.footprintLastStep = -1;
    state.footprintsActive = 0;
    state.footprintMinFade = 0;
    footprintFadeArray.fill(0);
    footprintFadeAttribute.needsUpdate = true;
    for (let i = 0; i < FOOTPRINT_CAPACITY; i++) {
      footprintMesh.setMatrixAt(i, footprintZero);
    }
    footprintMesh.instanceMatrix.needsUpdate = true;
  }

  /** 在行走方向的后脚位置放下一枚朝向路线切线的脚印。 */
  function spawnFootprint(sideSign) {
    if (!state.walk) return;
    const normal = surfaceNormalAt(state.dir);
    const rawForward = new THREE.Vector3().crossVectors(state.walk.axis, state.dir);
    const forward = rawForward.addScaledVector(normal, -rawForward.dot(normal)).normalize();
    const side = new THREE.Vector3().crossVectors(normal, forward).normalize();
    const footDir = state.dir
      .clone()
      .addScaledVector(side, sideSign * 0.012)
      .normalize();
    const footNormal = surfaceNormalAt(footDir);
    const footForward = forward
      .clone()
      .addScaledVector(footNormal, -forward.dot(footNormal))
      .normalize();
    const footSide = new THREE.Vector3().crossVectors(footNormal, footForward).normalize();
    const position = footDir
      .clone()
      .multiplyScalar(planetRadius + terrainHeightAt(footDir) + 0.006);
    const quat = new THREE.Quaternion().setFromRotationMatrix(
      new THREE.Matrix4().makeBasis(footForward, footSide, footNormal),
    );
    const gaitScale = 0.86 + 0.14 * Math.abs(Math.sin(state.walkPhase));
    const matrix = new THREE.Matrix4().compose(
      position,
      quat,
      new THREE.Vector3(0.058 * gaitScale, 0.034 * gaitScale, 1),
    );
    const index = state.footprintCursor;
    state.footprintCursor = (index + 1) % FOOTPRINT_CAPACITY;
    state.footprints[index] = { age: 0 };
    footprintFadeArray[index] = 1;
    footprintFadeAttribute.needsUpdate = true;
    footprintMesh.setMatrixAt(index, matrix);
    footprintMesh.instanceMatrix.needsUpdate = true;
  }

  function updateFootprints(dt) {
    let active = 0;
    let minFade = 1;
    for (let i = 0; i < FOOTPRINT_CAPACITY; i++) {
      const footprint = state.footprints[i];
      if (!footprint) continue;
      footprint.age += dt;
      const fade = 1 - footprint.age / FOOTPRINT_LIFE;
      if (fade <= 0) {
        state.footprints[i] = null;
        footprintFadeArray[i] = 0;
      } else {
        footprintFadeArray[i] = fade;
        active += 1;
        minFade = Math.min(minFade, fade);
      }
    }
    state.footprintsActive = active;
    state.footprintMinFade = active ? minFade : 0;
    footprintFadeAttribute.needsUpdate = true;
  }

  /* ---------------------------------------------------------------- */
  /* 导航虚线 / 目标光圈                                              */
  /* ---------------------------------------------------------------- */

  let dashMesh = null;

  function clearDashes() {
    if (dashMesh) {
      planetRoot.remove(dashMesh);
      dashMesh.dispose();
      dashMesh = null;
    }
    state.dashCount = 0;
    state.dashAngles = null;
    state.dashHidden = null;
    state.dashVisibleCount = 0;
  }

  function buildDashes(start, target, axis, totalAngle, jumps = []) {
    clearDashes();
    const first = 0.045;
    const last = totalAngle - 0.04;
    if (last - first < 0.02) return;
    const count = Math.floor((last - first) / DASH_STEP) + 1;
    dashMesh = new THREE.InstancedMesh(dashGeometry, dashMaterial, count);
    dashMesh.name = 'navigation-dashes';
    dashMesh.frustumCulled = false;
    dashMesh.renderOrder = 2;
    const matrix = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const forward = new THREE.Vector3();
    const normal = new THREE.Vector3();
    const side = new THREE.Vector3();
    const dir = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3(DASH_LENGTH, DASH_WIDTH, 1);
    let used = 0;
    const angles = [];
    for (let i = 0; i < count; i++) {
      const a = first + i * DASH_STEP;
      dir.copy(start).applyAxisAngle(axis, a).normalize();
      normal.copy(surfaceNormalAt(dir));
      forward.copy(axis).cross(dir).normalize();
      forward.addScaledVector(normal, -forward.dot(normal));
      if (forward.lengthSq() < 1e-8) continue;
      forward.normalize();
      side.crossVectors(normal, forward).normalize();
      matrix.makeBasis(forward, side, normal);
      quat.setFromRotationMatrix(matrix);
      let lift = 0;
      let height = terrainHeightAt(dir);
      const span = jumpAtAngle(jumps, a);
      if (span) {
        const u = clamp((a - span.start) / Math.max(1e-6, span.end - span.start), 0, 1);
        const arcU = clamp(
          (u - JUMP_AIR_IN_START) / (JUMP_AIR_OUT_END - JUMP_AIR_IN_START),
          0,
          1,
        );
        lift = 4 * arcU * (1 - arcU) * JUMP_HEIGHT * 0.9;
        height = span.startHeight + (span.endHeight - span.startHeight) * u;
      } else if (riverAt) {
        const river = riverAt(dir);
        if (river.angle < river.halfWidth + RIVER_BANK_MARGIN) continue;
      }
      pos.copy(dir).multiplyScalar(planetRadius + height + DASH_LIFT + lift);
      matrix.compose(pos, quat, scale);
      dashMesh.setMatrixAt(used, matrix);
      angles.push(a);
      used += 1;
    }
    dashMesh.count = used;
    dashMesh.instanceMatrix.needsUpdate = true;
    planetRoot.add(dashMesh);
    state.dashCount = used;
    state.dashAngles = angles;
    state.dashHidden = new Uint8Array(used);
    state.dashVisibleCount = used;
  }

  const _dashHiddenMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
  function updateDashVisibility() {
    if (!dashMesh || !state.walk || !state.dashAngles) return;
    const cutoff = state.walk.angle + DASH_BEHIND_GAP;
    let visible = 0;
    let changed = false;
    for (let i = 0; i < state.dashAngles.length; i++) {
      if (!state.dashHidden[i] && state.dashAngles[i] < cutoff) {
        state.dashHidden[i] = 1;
        dashMesh.setMatrixAt(i, _dashHiddenMatrix);
        changed = true;
      }
      if (!state.dashHidden[i]) visible += 1;
    }
    state.dashVisibleCount = visible;
    if (changed) dashMesh.instanceMatrix.needsUpdate = true;
  }

  function positionRing() {
    if (!state.targetDir) {
      ringMesh.visible = false;
      return;
    }
    const h = terrainHeightAt(state.targetDir);
    const n = surfaceNormalAt(state.targetDir);
    ringMesh.visible = true;
    ringMesh.position
      .copy(state.targetDir)
      .multiplyScalar(planetRadius + h + 0.014);
    ringMesh.quaternion.setFromUnitVectors(Z_AXIS, n);
    ringMesh.scale.setScalar(RING_DIAMETER);
  }

  function clearDestination() {
    clearDashes();
    clearFootprints();
    state.arrival = null;
    state.mode = 'idle';
    state.targetDir = null;
    state.walk = null;
    state.routeStartDir = null;
    state.arrived = false;
    state.activeJump = null;
    state.jumpLift = 0;
    state.dashVisibleCount = 0;
    ringMesh.visible = false;
    flagPivot.visible = false;
    flagPivot.scale.setScalar(1);
    for (const material of flagMaterials) material.opacity = 1;
    state.routeVersion += 1;
  }

  function beginArrival() {
    clearDashes();
    clearFootprints();
    state.mode = 'idle';
    state.activeJump = null;
    state.jumpLift = 0;
    state.arrived = true;
    state.arrival = { elapsed: 0, duration: ARRIVAL_FEEDBACK_TIME };
    state.arrivalCount += 1;
    state.dashVisibleCount = 0;
  }

  function finishArrival() {
    clearDashes();
    clearFootprints();
    state.targetDir = null;
    state.walk = null;
    state.routeStartDir = null;
    state.arrival = null;
    state.mode = 'idle';
    state.activeJump = null;
    state.jumpLift = 0;
    state.arrived = true;
    state.dashVisibleCount = 0;
    ringMesh.visible = false;
    flagPivot.visible = false;
    flagPivot.scale.setScalar(1);
    for (const material of flagMaterials) material.opacity = 1;
  }

  /* ---------------------------------------------------------------- */
  /* 红旗                                                             */
  /* ---------------------------------------------------------------- */

  const flagPivot = new THREE.Group();
  flagPivot.name = 'navigation-flag';
  flagPivot.visible = false;
  planetRoot.add(flagPivot);
  let flagModel = null;
  const flagMaterials = new Set();
  const flagLoader = new GLTFLoader();

  function buildFallbackFlag() {
    const root = new THREE.Group();
    const poleMat = new THREE.MeshStandardMaterial({ color: '#8a5a33', roughness: 0.8 });
    const clothMat = new THREE.MeshBasicMaterial({
      color: '#ef7d4d',
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.015, 0.95, 8), poleMat);
    pole.position.y = 0.51;
    root.add(pole);
    const cloth = new THREE.Mesh(new THREE.PlaneGeometry(0.8, 0.44), clothMat);
    cloth.position.set(0.39, 0.7, 0.01);
    root.add(cloth);
    return root;
  }

  function normalizeLoadedModel(root, targetHeight) {
    root.updateMatrixWorld(true);
    let box = new THREE.Box3().setFromObject(root);
    const size = box.getSize(new THREE.Vector3());
    const rawHeight = size.y;
    if (!Number.isFinite(rawHeight) || rawHeight <= 0) throw new Error('模型包围盒高度无效');
    root.scale.multiplyScalar(targetHeight / rawHeight);
    root.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(root);
    const center = box.getCenter(new THREE.Vector3());
    root.position.x -= center.x;
    root.position.z -= center.z;
    root.position.y -= box.min.y;
    root.updateMatrixWorld(true);
    const finalBox = new THREE.Box3().setFromObject(root);
    return {
      rawHeight,
      height: finalBox.max.y - finalBox.min.y,
      width: finalBox.max.x - finalBox.min.x,
      depth: finalBox.max.z - finalBox.min.z,
    };
  }

  function simplifyCharacterGeometry(root) {
    let before = 0;
    let after = 0;
    const targetTriangles = compact ? 32000 : 50000;
    root.traverse((object) => {
      if (!object.isMesh || !object.geometry?.index) return;
      const geometry = object.geometry;
      const positions = geometry.attributes.position.array;
      if (!(positions instanceof Float32Array)) return;
      const indices = geometry.index.array;
      before += indices.length / 3;
      try {
        const [simplified] = MeshoptSimplifier.simplify(
          indices,
          positions,
          3,
          targetTriangles * 3,
          0.02,
          [],
        );
        if (simplified.length < indices.length) {
          geometry.setIndex(new THREE.BufferAttribute(simplified, 1));
          geometry.index.needsUpdate = true;
          after += simplified.length / 3;
        } else {
          after += indices.length / 3;
        }
      } catch (error) {
        console.warn('小人网格简化失败，继续使用原始网格：', error);
        after += indices.length / 3;
      }
    });
    metrics.characterTrianglesBefore = before;
    metrics.characterTrianglesAfter = after;
  }

  function attachBoy(root) {
    const metricsInfo = normalizeLoadedModel(root, CHARACTER_HEIGHT);
    root.traverse((object) => {
      if (object.isMesh) {
        object.castShadow = false;
        object.receiveShadow = false;
        object.frustumCulled = false;
        installArmSwing(object);
      }
    });
    characterAnim.add(root);
    metrics.characterLoaded = true;
    metrics.characterHeight = metricsInfo.height;
    metrics.characterRawHeight = metricsInfo.rawHeight;
  }

  /**
   * 原始 GLB 是融合在一起、没有骨骼的卡通小人。为了让躯干 / 背带裤保持刚性不变形：
   * - 先用网格连通性分离出左右手臂外壳（连同手），只让手臂绕肩侧枢轴摆动，不牵扯衣身；
   * - 腿部只作用于短裤裤脚以下（原始高度 h < ~0.23），裤身与躯干完全刚性；
   * - 小腿在裤脚下方绕膝关节弯折；髋 / 膝角度都控制在小人可承受范围内，避免任何软化拉伸。
   */
  function computeArmShellWeights(positions, index) {
    const count = positions.count;
    const side = new Float32Array(count);
    if (!index || index.length < 3) return { side, count: 0 };
    const px = new Float32Array(count);
    const py = new Float32Array(count);
    const pz = new Float32Array(count);
    const rep = new Int32Array(count);
    const welds = new Map();
    for (let i = 0; i < count; i++) {
      const x = positions.getX(i);
      const y = positions.getY(i);
      const z = positions.getZ(i);
      px[i] = x;
      py[i] = y;
      pz[i] = z;
      const key =
        ((Math.round(x * 1000) + 512) * 1024 + (Math.round(y * 1000) + 512)) * 4096 +
        (Math.round(z * 1000) + 1600);
      const prev = welds.get(key);
      if (prev === undefined) {
        welds.set(key, i);
        rep[i] = i;
      } else {
        rep[i] = prev;
      }
    }
    const parent = new Int32Array(count);
    for (let i = 0; i < count; i++) parent[i] = i;
    const find = (start) => {
      let a = start;
      while (parent[a] !== a) a = parent[a];
      let b = start;
      while (parent[b] !== b) {
        const next = parent[b];
        parent[b] = a;
        b = next;
      }
      return a;
    };
    const union = (a, b) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };
    const cand = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      if (rep[i] !== i) continue;
      const x = px[i];
      const y = py[i];
      const h = -pz[i];
      if (
        Math.abs(x) > 0.132 &&
        Math.abs(x) < 0.26 &&
        h > 0.225 &&
        h < 0.66 &&
        y > -0.11 &&
        y < 0.07
      ) {
        cand[i] = 1;
      }
    }
    for (let t = 0; t < index.length; t += 3) {
      const a = rep[index[t]];
      const b = rep[index[t + 1]];
      const c = rep[index[t + 2]];
      if (a !== b && cand[a] && cand[b]) union(a, b);
      if (b !== c && cand[b] && cand[c]) union(b, c);
      if (c !== a && cand[c] && cand[a]) union(c, a);
    }
    const compSize = new Map();
    for (let i = 0; i < count; i++) {
      if (rep[i] !== i || !cand[i]) continue;
      const root = find(i);
      compSize.set(root, (compSize.get(root) || 0) + 1);
    }
    const armRoots = new Set();
    for (const [root, size] of compSize) {
      if (size > 500) armRoots.add(root);
    }
    if (armRoots.size === 0) return { side, count: 0 };
    let weighted = 0;
    for (let i = 0; i < count; i++) {
      const root = find(rep[i]);
      if (!armRoots.has(root)) continue;
      const x = px[i];
      const h = -pz[i];
      // 肩部最上缘（与衣身融合处）与靠躯干的内侧收权，让形变集中在被遮挡的接缝里。
      const weight =
        (1 - smoothstep(0.6, 0.648, h)) * smoothstep(0.132, 0.158, Math.abs(x));
      if (weight > 0.001) {
        side[i] = Math.sign(x) * weight;
        weighted += 1;
      }
    }
    return { side, count: weighted };
  }

  function installArmSwing(object) {
    const geometry = object.geometry;
    const positions = geometry?.attributes?.position;
    if (!positions || geometry.attributes.armSide) return;
    const index = geometry.index?.array || null;
    const arm = computeArmShellWeights(positions, index);
    const side = arm.side;
    let legCount = 0;
    for (let i = 0; i < positions.count; i++) {
      if (-positions.getZ(i) < 0.228) legCount += 1;
    }
    metrics.armWeightedVertices += arm.count;
    metrics.legWeightedVertices += legCount;
    geometry.setAttribute('armSide', new THREE.BufferAttribute(side, 1));
    const uniforms = {
      uGaitPhase: { value: 0 },
      uGaitBlend: { value: 0 },
      uJumpPose: { value: 0 },
      uCrouch: { value: 0 },
      uArmCrouch: { value: 0 },
    };
    boyArmUniforms.push(uniforms);
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) {
      if (!material) continue;
      const previous = material.onBeforeCompile;
      material.onBeforeCompile = (shader, renderer) => {
        if (previous) previous(shader, renderer);
        Object.assign(shader.uniforms, uniforms);
        shader.vertexShader = shader.vertexShader
          .replace(
            '#include <common>',
            [
              '#include <common>',
              'attribute float armSide;',
              'uniform float uGaitPhase;',
              'uniform float uGaitBlend;',
              'uniform float uJumpPose;',
              'uniform float uCrouch;',
              'uniform float uArmCrouch;',
            ].join('\n'),
          )
          .replace(
            '#include <begin_vertex>',
            [
              '#include <begin_vertex>',
              // 手臂：只旋转已分离出的手臂外壳（模型原始坐标：+Y 朝前、-Z 朝上）。
              // 正角度绕 X 轴把下垂的肢体向前摆；左右臂由 armSide 的正负区分。
              'if (abs(armSide) > 0.0001) {',
              '  float armW = abs(armSide);',
              '  float armSwing = -sin(uGaitPhase) * 0.26 * uGaitBlend * (1.0 - uJumpPose) - 0.40 * uJumpPose;',
              '  float armAngle = armSide * armSwing + armW * uArmCrouch;',
              '  float armC = cos(armAngle);',
              '  float armS = sin(armAngle);',
              '  float armRy = position.y + 0.038;',
              '  float armRz = position.z + 0.648;',
              '  transformed.y = -0.038 + armRy * armC - armRz * armS;',
              '  transformed.z = -0.648 + armRy * armS + armRz * armC;',
              '}',
              // 腿：仅短裤下摆以下参与，裤身/躯干保持刚性。
              'float legH = -position.z;',
              'float legW = 1.0 - smoothstep(0.200, 0.228, legH);',
              'if (legW > 0.0001) {',
              '  float sideSign = sign(position.x);',
              '  float phaseS = sin(uGaitPhase);',
              '  float phaseC = cos(uGaitPhase);',
              // 步行：左右腿反相前后摆；抬腿向前摆动的半程屈膝（负角度 = 小腿向后收）。
              '  float hipWalk = sideSign * phaseS * 0.30 * uGaitBlend;',
              '  float swingDrive = max(0.0, sideSign * phaseC);',
              '  float kneeWalk = uGaitBlend * (0.05 + 0.62 * pow(swingDrive, 1.25));',
              // 小跳：右腿在前屈髋收起小腿，左腿在后屈膝后蹬。
              '  float hipJump = sideSign > 0.0 ? 0.44 : -0.30;',
              '  float kneeJump = sideSign > 0.0 ? 0.62 : 0.80;',
              '  float hipAngle = mix(hipWalk, hipJump, uJumpPose) + 0.20 * uCrouch;',
              '  float kneeAngle = -(mix(kneeWalk, kneeJump, uJumpPose) + 0.42 * uCrouch);',
              // 先绕膝关节转小腿，再绕短裤内部的髋枢轴转整条腿。
              '  float kneeW = 1.0 - smoothstep(0.150, 0.195, legH);',
              '  float ka = kneeAngle * kneeW;',
              '  float kc = cos(ka);',
              '  float ks = sin(ka);',
              '  float ky = position.y + 0.015;',
              '  float kz = position.z + 0.185;',
              '  vec3 p = position;',
              '  p.y = -0.015 + ky * kc - kz * ks;',
              '  p.z = -0.185 + ky * ks + kz * kc;',
              '  float hc = cos(hipAngle);',
              '  float hs = sin(hipAngle);',
              '  float hy = p.y + 0.015;',
              '  float hz = p.z + 0.33;',
              '  vec3 leg = p;',
              '  leg.y = -0.015 + hy * hc - hz * hs;',
              '  leg.z = -0.33 + hy * hs + hz * hc;',
              '  transformed = mix(transformed, leg, legW);',
              '}',
            ].join('\n'),
          );
      };
      material.customProgramCacheKey = () => 'boy-gait-v4';
      material.needsUpdate = true;
    }
  }

  function buildFallbackBoy() {
    const root = new THREE.Group();
    const skin = new THREE.MeshStandardMaterial({ color: '#f1c3a3', roughness: 0.82 });
    const cloth = new THREE.MeshStandardMaterial({ color: '#4d8dce', roughness: 0.84 });
    const light = new THREE.MeshStandardMaterial({ color: '#f4e1b5', roughness: 0.88 });
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.085, 0.28, 4, 10), cloth);
    body.position.y = 0.32;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.09, 16, 12), skin);
    head.position.y = 0.63;
    const cap = new THREE.Mesh(
      new THREE.SphereGeometry(0.098, 16, 8, 0, TAU, 0, Math.PI * 0.55),
      light,
    );
    cap.position.y = 0.66;
    root.add(body, head, cap);
    return root;
  }

  function attachFlag(root) {
    const info = normalizeLoadedModel(root, FLAG_HEIGHT);
    root.traverse((object) => {
      if (object.isMesh) {
        object.castShadow = false;
        object.receiveShadow = false;
        object.frustumCulled = false;
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) {
          if (!material) continue;
          material.transparent = true;
          material.opacity = 1;
          flagMaterials.add(material);
        }
      }
    });
    flagModel = root;
    flagPivot.add(root);
    metrics.flagLoaded = true;
    metrics.flagHeight = info.height;
    metrics.flagRawHeight = info.rawHeight;
  }

  function markCharacterError(error) {
    metrics.characterError = String(error?.message || error);
    console.error('小人 GLB 加载失败，使用占位小人：', error);
    attachBoy(buildFallbackBoy());
    metrics.characterSource = 'fallback';
  }

  function markFlagError(error) {
    metrics.flagError = String(error?.message || error);
    console.error('红旗 GLB 加载失败，使用占位红旗：', error);
    const root = buildFallbackFlag();
    const info = normalizeLoadedModel(root, FLAG_HEIGHT);
    flagPivot.add(root);
    flagModel = root;
    root.traverse((object) => {
      if (!object.isMesh) return;
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      for (const material of materials) {
        if (!material) continue;
        material.transparent = true;
        material.opacity = 1;
        flagMaterials.add(material);
      }
    });
    metrics.flagLoaded = true;
    metrics.flagSource = 'fallback';
    metrics.flagHeight = info.height;
    metrics.flagRawHeight = info.rawHeight;
  }

  const boyUrl = new URL('../模型/web/boy_character_final.glb', import.meta.url).href;
  const flagUrl = new URL('../模型/红色小旗.glb', import.meta.url).href;
  let modelsRequested = false;
  function startLoadingModels() {
    if (modelsRequested) return;
    modelsRequested = true;
    const boyLoader = new GLTFLoader();
    const flagLoader = new GLTFLoader();
    boyLoader.load(
      boyUrl,
      async (gltf) => {
        try {
          try {
            await MeshoptSimplifier.ready;
            simplifyCharacterGeometry(gltf.scene);
          } catch (error) {
            console.warn('meshoptimizer 未就绪，继续使用原始小人网格：', error);
          }
          metrics.characterSource = 'glb';
          attachBoy(gltf.scene);
        } catch (error) {
          markCharacterError(error);
        }
      },
      undefined,
      markCharacterError,
    );
    flagLoader.load(
      flagUrl,
      (gltf) => {
        try {
          metrics.flagSource = 'glb';
          attachFlag(gltf.scene);
        } catch (error) {
          markFlagError(error);
        }
      },
      undefined,
      markFlagError,
    );
  }
  if (!deferModelLoad) startLoadingModels();

  /* ---------------------------------------------------------------- */
  /* 点击 → 目标 → 球面 slerp 行走                                     */
  /* ---------------------------------------------------------------- */

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const _invRoot = new THREE.Matrix4();
  const _localPoint = new THREE.Vector3();

  function handleTap(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    planetRoot.updateMatrixWorld(true);
    camera.updateMatrixWorld(true);
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObject(planetMesh, false);
    if (hits.length === 0) return false;
    _invRoot.copy(planetRoot.matrixWorld).invert();
    _localPoint.copy(hits[0].point).applyMatrix4(_invRoot);
    return setDestination(_localPoint.normalize());
  }

  const _jumpDir = new THREE.Vector3();

  /** 路线（大圆弧）上与水边相交的区间，扩展成河岸外侧起跳 / 落地的跳跃段。 */
  function findRiverJumpSpans(startDir, axis, maxAngle) {
    if (!riverAt || !axis || maxAngle <= 0.02) return [];
    const stepAngle = 0.0035;
    const raw = [];
    let insideStart = null;
    let a = 0;
    while (a <= maxAngle + 1e-6) {
      const sampleA = Math.min(a, maxAngle);
      _jumpDir.copy(startDir).applyAxisAngle(axis, sampleA).normalize();
      const river = riverAt(_jumpDir);
      const inside = river.angle < river.halfWidth + RIVER_BANK_MARGIN;
      if (inside && insideStart === null) insideStart = sampleA;
      if (!inside && insideStart !== null) {
        raw.push({ start: insideStart, end: sampleA });
        insideStart = null;
      }
      if (sampleA >= maxAngle - 1e-6) break;
      a += stepAngle;
    }
    if (insideStart !== null) raw.push({ start: insideStart, end: maxAngle });

    const upperLimit = maxAngle - 0.003;
    const spans = raw
      .map(({ start, end }) => {
        let s = Math.max(0.006, start - RIVER_BANK_STANDOFF);
        let e = Math.min(upperLimit, end + RIVER_BANK_STANDOFF);
        if (e - s < RIVER_JUMP_MIN_LENGTH) {
          const mid = (s + e) * 0.5;
          s = Math.max(0.005, mid - RIVER_JUMP_MIN_LENGTH * 0.5);
          e = Math.min(upperLimit, mid + RIVER_JUMP_MIN_LENGTH * 0.5);
          if (e - s < RIVER_JUMP_MIN_LENGTH) {
            if (s <= 0.005 + 1e-6) e = Math.min(upperLimit, s + RIVER_JUMP_MIN_LENGTH);
            else s = Math.max(0.005, e - RIVER_JUMP_MIN_LENGTH);
          }
        }
        return { start: s, end: e };
      })
      .filter((span) => span.end - span.start > 0.012);

    spans.sort((left, right) => left.start - right.start);
    const merged = [];
    for (const span of spans) {
      const last = merged[merged.length - 1];
      if (last && span.start - last.end < RIVER_JUMP_MERGE_GAP) {
        last.end = Math.max(last.end, span.end);
      } else {
        merged.push({ start: span.start, end: span.end });
      }
    }
    for (const span of merged) {
      _jumpDir.copy(startDir).applyAxisAngle(axis, span.start).normalize();
      span.startHeight = terrainHeightAt(_jumpDir);
      span.startDir = _jumpDir.clone();
      _jumpDir.copy(startDir).applyAxisAngle(axis, span.end).normalize();
      span.endHeight = terrainHeightAt(_jumpDir);
      span.endDir = _jumpDir.clone();
    }
    return merged;
  }

  function jumpAtAngle(jumps, angle) {
    if (!jumps || jumps.length === 0) return null;
    for (let i = 0; i < jumps.length; i += 1) {
      if (angle >= jumps[i].start && angle <= jumps[i].end) return jumps[i];
    }
    return null;
  }

  function setDestination(direction) {
    if (state.arrival) return false;
    // 跳跃腾空途中不接受改道，避免从河面正上方开始规划路线。
    if (state.mode === 'walking' && state.activeJump) return false;
    const target = direction.clone().normalize();
    let total = angleBetween(state.dir, target);
    clearDashes();
    clearFootprints();
    state.routeStartDir = state.dir.clone();
    state.routeVersion += 1;
    state.arrived = false;
    state.activeJump = null;
    state.jumpLift = 0;

    let axis = null;
    if (total > 1e-6) {
      axis = new THREE.Vector3().crossVectors(state.dir, target);
      if (axis.lengthSq() < 1e-10) axis = null;
      else axis.normalize();
    }

    // 点在河里 / 水边时，把目标收到最近一侧的干燥河岸，避免「走进河里」。
    if (riverAt && axis) {
      let a = total;
      let pulled = false;
      for (; a >= 0; a -= 0.003) {
        _jumpDir.copy(state.dir).applyAxisAngle(axis, a).normalize();
        const river = riverAt(_jumpDir);
        if (river.angle >= river.halfWidth + RIVER_BANK_MARGIN) {
          target.copy(_jumpDir);
          total = a;
          pulled = true;
          break;
        }
      }
      if (pulled && total <= 1e-6) total = 0;
    }

    let jumps = [];
    let endAngle = 0;
    const immediate = total <= STOP_ANGLE || !axis;
    if (!immediate) {
      jumps = findRiverJumpSpans(state.dir, axis, total - 0.002);
      endAngle = Math.max(0, total - STOP_ANGLE);
      // 目标在对岸很近处时，正常停车点会落进河里：改为落在对岸再停。
      if (jumps.length > 0) {
        const blocking = jumps.find((span) => endAngle < span.end);
        if (blocking) endAngle = Math.min(total, blocking.end + 0.006);
      }
      endAngle = Math.min(endAngle, total);
    }

    state.targetDir = target;
    if (immediate) {
      state.walk = null;
      state.mode = 'idle';
    } else {
      state.walk = {
        startDir: state.dir.clone(),
        axis,
        total,
        endAngle,
        angle: 0,
        jumpSpans: jumps,
      };
      state.mode = 'walking';
      state.footprintLastStep = Math.floor(state.walkPhase / Math.PI);
    }
    positionRing();
    if (state.walk) {
      buildDashes(state.dir, target, axis, total, jumps);
      state.footprintLastStep = Math.floor(state.walkPhase / Math.PI);
    }
    flagPivot.visible = true;
    flagPivot.scale.setScalar(1);
    for (const material of flagMaterials) material.opacity = 1;
    if (state.targetDir) tangentFrom(state.dir, target, state.face);
    if (immediate) beginArrival();
    return true;
  }

  function setDestinationFromArray(array) {
    if (!Array.isArray(array) || array.length !== 3) return false;
    const v = new THREE.Vector3(array[0], array[1], array[2]);
    if (v.lengthSq() < 1e-8) return false;
    return setDestination(v);
  }

  const _tempFace = new THREE.Vector3();
  function updateFacing() {
    if (!state.targetDir) return;
    tangentFrom(state.dir, state.targetDir, _tempFace);
    if (_tempFace.lengthSq() > 1e-8) state.face.copy(_tempFace);
  }

  /* ---------------------------------------------------------------- */
  /* 每帧更新                                                         */
  /* ---------------------------------------------------------------- */

  const SHADOW_BASE_SCALE = CHARACTER_HEIGHT * 0.7;

  function update(dt, time) {
    const reduced = isReducedMotion ? isReducedMotion() : false;
    if (state.mode === 'walking' && state.walk) {
      const walk = state.walk;
      const step = WALK_ANGULAR_SPEED * (reduced ? 0.65 : 1) * dt;
      walk.angle = Math.min(walk.angle + step, walk.endAngle);
      state.dir.copy(walk.startDir).applyAxisAngle(walk.axis, walk.angle).normalize();
      if (walk.angle >= walk.endAngle - 1e-6) {
        beginArrival();
      }
    }

    let arrivalProgress = 0;
    if (state.arrival) {
      state.arrival.elapsed += dt;
      arrivalProgress = clamp(state.arrival.elapsed / state.arrival.duration, 0, 1);
      if (state.arrival.elapsed >= state.arrival.duration) {
        finishArrival();
        arrivalProgress = 0;
      }
    }
    updateFacing();

    // 当前是否处于某段过河跳跃区间（沿路线角度判断）。
    let activeJump = null;
    if (state.mode === 'walking' && state.walk) {
      const span = jumpAtAngle(state.walk.jumpSpans, state.walk.angle);
      if (span) {
        if (!state.activeJump || state.activeJump.span !== span) state.jumpCount += 1;
        activeJump = {
          span,
          u: clamp(
            (state.walk.angle - span.start) / Math.max(1e-6, span.end - span.start),
            0,
            1,
          ),
        };
      }
    }
    state.activeJump = activeJump;

    let jumpLift = 0;
    let jumpAir = 0;
    let jumpCrouch = 0;
    if (activeJump) {
      const u = activeJump.u;
      const span = activeJump.span;
      const arcU = clamp(
        (u - JUMP_AIR_IN_START) / (JUMP_AIR_OUT_END - JUMP_AIR_IN_START),
        0,
        1,
      );
      jumpLift = 4 * arcU * (1 - arcU) * JUMP_HEIGHT;
      jumpAir =
        smoothstep(JUMP_AIR_IN_START, JUMP_AIR_IN_END, u) *
        (1 - smoothstep(JUMP_AIR_OUT_START, JUMP_AIR_OUT_END, u));
      jumpCrouch = Math.max(
        1 - smoothstep(0, 0.13, u),
        smoothstep(0.85, 1, u) * 0.9,
      );
      // 腾空时用两岸高度线性过渡，避免跟着河道下切「掉进河里」。
      state.lastHeight = span.startHeight + (span.endHeight - span.startHeight) * u;
    } else {
      state.lastHeight = terrainHeightAt(state.dir);
    }
    state.jumpLift = jumpLift;

    characterPivot.position
      .copy(state.dir)
      .multiplyScalar(planetRadius + state.lastHeight + FOOT_CLEARANCE + jumpLift);

    if (characterQuaternion(state.dir, state.face, _pivotQuat)) {
      characterPivot.quaternion.slerp(_pivotQuat, 1 - Math.exp(-dt * 9));
    }

    const moving = state.mode === 'walking';
    state.walkBlend += ((moving ? 1 : 0) - state.walkBlend) * (1 - Math.exp(-dt * 10));
    if (moving) {
      // 速度 +10% 的同时步频也 +10%，步幅不变、节奏更轻快。
      state.walkPhase += dt * (reduced ? 6.9 : 11.55);
      const stepIndex = Math.floor(state.walkPhase / Math.PI);
      if (stepIndex !== state.footprintLastStep) {
        state.footprintLastStep = stepIndex;
        if (!activeJump) spawnFootprint(stepIndex % 2 === 0 ? 1 : -1);
      }
      updateDashVisibility();
    }
    const bob = reduced ? 0.25 : 1;
    const sinPhase = Math.sin(state.walkPhase);
    const cosPhase = Math.cos(state.walkPhase);
    // 步行时：双腿并拢经过身体下方时身体最高，前后跨开时略低。
    const groundBob =
      (0.002 + 0.004 * cosPhase * cosPhase) * state.walkBlend * bob * (1 - jumpAir);
    const hop = state.arrival ? Math.sin(arrivalProgress * Math.PI) : 0;
    const jumpU = activeJump ? activeJump.u : 0;
    const takeoffCrouch = activeJump ? 1 - smoothstep(0, 0.13, jumpU) : 0;
    const landingCrouch = activeJump ? smoothstep(0.85, 1, jumpU) : 0;
    characterAnim.position.y = groundBob - jumpCrouch * 0.03 + hop * 0.045;
    characterAnim.rotation.z =
      sinPhase * 0.032 * state.walkBlend * bob * (1 - jumpAir);
    characterAnim.rotation.x =
      Math.sin(state.walkPhase * 2) * 0.010 * state.walkBlend * bob * (1 - jumpAir) +
      jumpAir * 0.11 +
      jumpCrouch * 0.035 -
      hop * 0.03;
    // 整体轻微挤压 / 回弹（仅整体比例变化，不是顶点拉伸）：蓄力压扁、腾空轻拉、落地回弹。
    const crouchSquash = jumpCrouch * (reduced ? 0.6 : 1);
    const airStretch = jumpAir * (reduced ? 0.6 : 1);
    const scaleY = 1 - 0.045 * crouchSquash + 0.022 * airStretch + 0.02 * hop;
    const scaleXZ = 1 + 0.028 * crouchSquash - 0.012 * airStretch - 0.015 * hop;
    characterAnim.scale.set(scaleXZ, scaleY, scaleXZ);

    // 脚下软阴影留在真实地面上：角色腾空时阴影下移并缩小、变淡。
    characterShadow.position.y = 0.003 - jumpLift;
    characterShadow.scale.setScalar(SHADOW_BASE_SCALE * (1 - 0.28 * jumpAir));
    characterShadow.material.opacity =
      (0.92 - sinPhase * sinPhase * 0.08) * (1 - 0.32 * jumpAir);

    const gaitBlend = state.walkBlend * bob;
    const jumpPose = jumpAir * (reduced ? 0.75 : 1);
    const crouchPose = jumpCrouch * (reduced ? 0.65 : 1);
    // 起跳前手臂后摆蓄力（负值），落地时手臂前摆找平衡（正值）。
    const armCrouch = (0.15 * landingCrouch - 0.17 * takeoffCrouch) * bob;
    for (const uniforms of boyArmUniforms) {
      uniforms.uGaitPhase.value = state.walkPhase;
      uniforms.uGaitBlend.value = gaitBlend;
      uniforms.uJumpPose.value = jumpPose;
      uniforms.uCrouch.value = crouchPose;
      uniforms.uArmCrouch.value = armCrouch;
    }
    updateFootprints(dt);

    if (state.targetDir) {
      const pulse = 0.5 + 0.5 * Math.sin(time * (reduced ? 1.1 : 2.4));
      const s = RING_DIAMETER * (0.95 + 0.1 * pulse);
      ringMesh.scale.set(s, s, 1);
      ringMaterial.opacity = 0.66 + 0.3 * pulse;
      let flagScale = 1;
      if (state.arrival) {
        const ease = 1 - (1 - arrivalProgress) * (1 - arrivalProgress);
        ringMesh.scale.multiplyScalar(1 + 0.35 * ease);
        ringMaterial.opacity *= 1 - arrivalProgress;
        flagScale = 1 + 0.28 * ease;
        for (const material of flagMaterials) material.opacity = 1 - arrivalProgress;
      } else {
        for (const material of flagMaterials) material.opacity = 1;
      }
      flagPivot.scale.setScalar(flagScale);
      ringMesh.visible = true;
      flagPivot.visible = true;

      const camLocal = _camLocal.copy(camera.position);
      camLocal.applyQuaternion(_rootInvQuat.copy(planetRoot.quaternion).invert());
      camLocal.divideScalar(planetRoot.scale.x);
      const toCam = _toCam.copy(camLocal).addScaledVector(state.targetDir, -camLocal.dot(state.targetDir));
      if (toCam.lengthSq() < 1e-8) toCam.copy(state.face);
      toCam.normalize();
      if (upForwardQuaternion(state.targetDir, toCam, _flagQuat)) {
        flagPivot.quaternion.copy(_flagQuat);
      }
      flagPivot.position
        .copy(state.targetDir)
        .multiplyScalar(planetRadius + terrainHeightAt(state.targetDir) + 0.008);
    } else {
      ringMesh.visible = false;
      flagPivot.visible = false;
    }
  }

  const _camLocal = new THREE.Vector3();
  const _toCam = new THREE.Vector3();
  const _rootInvQuat = new THREE.Quaternion();

  function getState() {
    const upWorld = new THREE.Vector3(0, 1, 0).applyQuaternion(characterPivot.quaternion);
    const modelForward = new THREE.Vector3(0, 0, 1).applyQuaternion(characterPivot.quaternion);
    let facingDot = 1;
    let modelForwardDot = 1;
    if (state.targetDir) {
      const toward = new THREE.Vector3()
        .copy(state.targetDir)
        .addScaledVector(state.dir, -state.dir.dot(state.targetDir));
      if (toward.lengthSq() > 1e-8) {
        toward.normalize();
        facingDot = state.face.dot(toward);
        modelForwardDot = modelForward.dot(toward);
      }
    }
    return {
      ready: metrics.characterLoaded,
      loading: !metrics.characterLoaded && !metrics.characterError,
      characterSource: metrics.characterSource,
      characterError: metrics.characterError,
      characterHeight: metrics.characterHeight,
      characterRawHeight: metrics.characterRawHeight,
      characterTrianglesBefore: metrics.characterTrianglesBefore,
      characterTrianglesAfter: metrics.characterTrianglesAfter,
      armWeightedVertices: metrics.armWeightedVertices,
      legWeightedVertices: metrics.legWeightedVertices,
      treeReference: metrics.treeReference,
      flagReady: metrics.flagLoaded,
      flagSource: metrics.flagSource,
      flagError: metrics.flagError,
      flagHeight: metrics.flagHeight,
      mode: state.mode,
      walking: state.mode === 'walking',
      arrived: state.arrived,
      dir: state.dir.toArray(),
      faceDir: state.face.toArray(),
      targetDir: state.targetDir ? state.targetDir.toArray() : null,
      angleToTarget: state.targetDir ? angleBetween(state.dir, state.targetDir) : null,
      totalAngle: state.walk ? state.walk.total : null,
      walkEndAngle: state.walk ? state.walk.endAngle : null,
      walkedAngle: state.walk ? state.walk.angle : null,
      walkAngularSpeed: WALK_ANGULAR_SPEED,
      jumpSpans: state.walk
        ? state.walk.jumpSpans.map((span) => ({
            start: span.start,
            end: span.end,
            startHeight: span.startHeight,
            endHeight: span.endHeight,
          }))
        : [],
      jumping: Boolean(state.activeJump),
      jumpProgress: state.activeJump ? state.activeJump.u : 0,
      jumpLift: state.jumpLift,
      jumpCount: state.jumpCount,
      routeVersion: state.routeVersion,
      routeStartDir: state.routeStartDir ? state.routeStartDir.toArray() : null,
      dashCount: state.dashCount,
      dashMeshCount: dashMesh ? 1 : 0,
      stopAngle: STOP_ANGLE,
      hasRing: ringMesh.visible,
      ringOpacity: ringMesh.visible ? ringMaterial.opacity : 0,
      ringScale: ringMesh.visible ? ringMesh.scale.x : 0,
      flagVisible: flagPivot.visible,
      flagChildCount: flagPivot.children.length,
      flagScale: flagPivot.scale.x,
      uprightDot: upWorld.dot(state.dir),
      facingDot,
      modelForwardDot,
      footGap: characterPivot.position.length() -
        (planetRadius + terrainHeightAt(state.dir)),
      walkBlend: state.walkBlend,
      walkPhase: state.walkPhase,
      dashVisibleCount: state.dashVisibleCount,
      footprintsActive: state.footprintsActive,
      footprintMinFade: state.footprintMinFade,
      footprintCapacity: FOOTPRINT_CAPACITY,
      arrivalActive: Boolean(state.arrival),
      arrivalProgress: state.arrival
        ? clamp(state.arrival.elapsed / state.arrival.duration, 0, 1)
        : 0,
      arrivalDuration: ARRIVAL_FEEDBACK_TIME,
      arrivalCount: state.arrivalCount,
      gaitShaderActive: boyArmUniforms.length > 0,
    };
  }

  function screenPointForDirection(direction) {
    const d = direction.clone().normalize();
    const local = d.clone().multiplyScalar(planetRadius + terrainHeightAt(d));
    const world = local.applyMatrix4(planetRoot.matrixWorld);
    world.project(camera);
    const rect = canvas.getBoundingClientRect();
    return {
      x: rect.left + ((world.x + 1) / 2) * rect.width,
      y: rect.top + ((1 - world.y) / 2) * rect.height,
      ndc: [world.x, world.y, world.z],
    };
  }

  return {
    update,
    handleTap,
    setDestinationFromArray,
    clearDestination,
    getState,
    screenPointForDirection,
    startLoadingModels,
  };
}
