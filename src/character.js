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
  compact = false,
  referenceTreeSize = 0.46,
}) {
  const TAU = Math.PI * 2;
  const UP = new THREE.Vector3(0, 1, 0);
  const Z_AXIS = new THREE.Vector3(0, 0, 1);
  const CHARACTER_HEIGHT = 0.31;
  const FLAG_HEIGHT = 0.235;
  const FOOT_CLEARANCE = 0.008;
  const WALK_ANGULAR_SPEED = 0.18; // rad/s，沿球面弧长匀速
  const STOP_ANGLE = 0.075; // 在距目标红旗约半个身位处停下，避免与旗杆重叠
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

  function buildDashes(start, target, axis, totalAngle) {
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
      pos.copy(dir).multiplyScalar(planetRadius + terrainHeightAt(dir) + DASH_LIFT);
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
   * 原始 GLB 没有骨骼 / 动画。用顶点权重让两侧手臂在行走时反向前后摆动：
   * 只影响身体两侧、肩膀到手腕之间的顶点，肩部与躯干连接处权重平滑过渡。
   */
  function installArmSwing(object) {
    const geometry = object.geometry;
    const positions = geometry?.attributes?.position;
    if (!positions || geometry.attributes.armSide) return;
    const side = new Float32Array(positions.count);
    const legSide = new Float32Array(positions.count);
    let armCount = 0;
    let legCount = 0;
    for (let i = 0; i < positions.count; i++) {
      const x = positions.getX(i);
      const height = -positions.getZ(i);
      const weight =
        smoothstep(0.15, 0.225, Math.abs(x)) *
        smoothstep(0.2, 0.32, height) *
        (1 - smoothstep(0.77, 0.885, height));
      side[i] = Math.sign(x) * weight;
      const nx = Math.abs(x) * 0.175315533;
      const nh = height * 0.175315533;
      // 腿在腰部以下，脚掌处允许更宽；中央裤裆区域平滑收权，避免左右腿互相撕扯。
      const wideAllow = 1 - smoothstep(0.015, 0.035, nh);
      const xCap = 1 - smoothstep(0.024, 0.036, nx);
      const legWeight =
        (1 - smoothstep(0.095, 0.12, nh)) *
        (wideAllow + (1 - wideAllow) * xCap) *
        smoothstep(0.004, 0.018, nx) *
        (1 - Math.abs(side[i]));
      legSide[i] = Math.sign(x) * legWeight;
      if (weight > 0.01) armCount += 1;
      if (legWeight > 0.01) legCount += 1;
    }
    metrics.armWeightedVertices += armCount;
    metrics.legWeightedVertices += legCount;
    geometry.setAttribute('armSide', new THREE.BufferAttribute(side, 1));
    geometry.setAttribute('legSide', new THREE.BufferAttribute(legSide, 1));
    const uniform = { value: 0 };
    boyArmUniforms.push(uniform);
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) {
      if (!material) continue;
      const previous = material.onBeforeCompile;
      material.onBeforeCompile = (shader, renderer) => {
        if (previous) previous(shader, renderer);
        shader.uniforms.uWalkArm = uniform;
        shader.vertexShader = shader.vertexShader
          .replace(
            '#include <common>',
            '#include <common>\nattribute float armSide;\nattribute float legSide;\nuniform float uWalkArm;',
          )
          .replace(
            '#include <begin_vertex>',
            [
              '#include <begin_vertex>',
              'float swingAngle = uWalkArm * armSide;',
              'float swingC = cos(swingAngle);',
              'float swingS = sin(swingAngle);',
              'float armDepth = position.y;',
              'float armHeight = position.z + 0.78;',
              'transformed.y = armDepth * swingC - armHeight * swingS;',
              'transformed.z = -0.78 + armDepth * swingS + armHeight * swingC;',
              'if (abs(legSide) > 0.0001) {',
              '  float hipAngle = -uWalkArm * legSide;',
              '  float kneeWeight = 1.0 - smoothstep(0.24, 0.36, -position.z);',
              '  float kneeAngle = kneeWeight * max(uWalkArm * sign(legSide), 0.0) * 1.15;',
              '  float kneeC = cos(kneeAngle);',
              '  float kneeS = sin(kneeAngle);',
              '  float kneeZ = 0.32;',
              '  vec3 p = position;',
              '  p.y = position.y * kneeC - (position.z + kneeZ) * kneeS;',
              '  p.z = -kneeZ + position.y * kneeS + (position.z + kneeZ) * kneeC;',
              '  float hipZ = 0.6;',
              '  float hipC = cos(hipAngle);',
              '  float hipS = sin(hipAngle);',
              '  vec3 leg = p;',
              '  leg.y = p.y * hipC - (p.z + hipZ) * hipS;',
              '  leg.z = -hipZ + p.y * hipS + (p.z + hipZ) * hipC;',
              '  transformed = mix(transformed, leg, clamp(abs(legSide), 0.0, 1.0));',
              '}',
            ].join('\n'),
          );
      };
      material.customProgramCacheKey = () => 'boy-gait-v2';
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

  const boyLoader = new GLTFLoader();
  const boyUrl = new URL('../模型/小人3D模型/boy_character_final.glb', import.meta.url).href;
  const flagUrl = new URL('../模型/红色小旗.glb', import.meta.url).href;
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

  function setDestination(direction) {
    if (state.arrival) return false;
    const target = direction.clone().normalize();
    const total = angleBetween(state.dir, target);
    clearDashes();
    clearFootprints();
    state.targetDir = target;
    state.routeStartDir = state.dir.clone();
    state.routeVersion += 1;
    state.arrived = false;

    let axis = null;
    if (total > 1e-6) {
      axis = new THREE.Vector3().crossVectors(state.dir, target);
      if (axis.lengthSq() < 1e-10) axis = null;
      else axis.normalize();
    }
    const immediate = total <= STOP_ANGLE || !axis;
    if (immediate) {
      state.walk = null;
      state.mode = 'idle';
    } else {
      state.walk = {
        startDir: state.dir.clone(),
        axis,
        total,
        angle: 0,
      };
      state.mode = 'walking';
      state.footprintLastStep = Math.floor(state.walkPhase / Math.PI);
    }
    positionRing();
    if (state.walk) {
      buildDashes(state.dir, target, axis, total);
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

  function update(dt, time) {
    const reduced = isReducedMotion ? isReducedMotion() : false;
    if (state.mode === 'walking' && state.walk) {
      const walk = state.walk;
      const step = WALK_ANGULAR_SPEED * (reduced ? 0.65 : 1) * dt;
      walk.angle = Math.min(walk.angle + step, walk.total - STOP_ANGLE);
      state.dir.copy(walk.startDir).applyAxisAngle(walk.axis, walk.angle).normalize();
      if (walk.total - walk.angle <= STOP_ANGLE + 1e-6) {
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

    state.lastHeight = terrainHeightAt(state.dir);
    characterPivot.position
      .copy(state.dir)
      .multiplyScalar(planetRadius + state.lastHeight + FOOT_CLEARANCE);

    if (characterQuaternion(state.dir, state.face, _pivotQuat)) {
      characterPivot.quaternion.slerp(_pivotQuat, 1 - Math.exp(-dt * 9));
    }

    const moving = state.mode === 'walking';
    state.walkBlend += ((moving ? 1 : 0) - state.walkBlend) * (1 - Math.exp(-dt * 10));
    if (moving) {
      state.walkPhase += dt * (reduced ? 6.3 : 10.5);
      const stepIndex = Math.floor(state.walkPhase / Math.PI);
      if (stepIndex !== state.footprintLastStep) {
        state.footprintLastStep = stepIndex;
        spawnFootprint(stepIndex % 2 === 0 ? 1 : -1);
      }
      updateDashVisibility();
    }
    const bob = reduced ? 0.25 : 1;
    const hop = state.arrival ? Math.sin(arrivalProgress * Math.PI) : 0;
    characterAnim.position.y =
      Math.abs(Math.sin(state.walkPhase)) * 0.008 * state.walkBlend * bob + hop * 0.045;
    characterAnim.rotation.z =
      Math.sin(state.walkPhase) * 0.045 * state.walkBlend * bob;
    characterAnim.rotation.x =
      Math.sin(state.walkPhase * 2) * 0.012 * state.walkBlend * bob - hop * 0.035;
    characterShadow.material.opacity = 0.92 - Math.sin(state.walkPhase) ** 2 * 0.08;
    const armSwing = Math.sin(state.walkPhase) * 0.25 * state.walkBlend * bob;
    for (const uniform of boyArmUniforms) uniform.value = armSwing;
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
      walkedAngle: state.walk ? state.walk.angle : null,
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
  };
}
