import * as THREE from '../vendor/three.module.min.js';

/**
 * 点击地标建筑 → 相机先转到建筑上方并拉近，再慢慢转到建筑正面 + 侧边详情面板。
 *
 * 只依赖 main.js 传入的现成对象：
 * - planetRoot / planetMesh / camera / canvas
 * - landmarkSystem（landmarks.js 提供 pick / getEntry / getObject）
 * - panelEl（index.html 里的详情面板骨架）
 *
 * 相机路径分三段：
 * 1. rise —— 从当前视角平滑移到建筑正上方，俯视建筑；
 * 2. zoom —— 在上方继续拉近（"放大"）；
 * 3. orbit —— 绕建筑中心沿球面弧线慢慢转到建筑正前方（本地 +Z）。
 * 关闭时用一段 lerp/slerp 平滑回到聚焦前的相机位姿。
 */

const ZONE_LABELS = {
  grass: '草地',
  desert: '沙漠',
  'desert-edge': '沙漠边缘',
  river: '河流',
};

const PHASE_DURATION = { rise: 0.8, zoom: 0.52, orbit: 1.3 };
const CLOSE_DURATION = 0.8;
/** 聚焦后拖动环绕建筑的灵敏度（弧度 / 像素）与俯仰限制 */
const ORBIT_DRAG_SPEED = 0.0062;
const ORBIT_MIN_ELEVATION = 0.035;
const ORBIT_MAX_ELEVATION = 1.2;

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function createLandmarkDetail({
  planetRoot,
  planetMesh,
  camera,
  canvas,
  landmarkSystem,
  panelEl,
  reduceMotion = false,
  onEngage = null,
  onViewUpdate = null,
}) {
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();

  const titleEl = panelEl ? panelEl.querySelector('[data-landmark-title]') : null;
  const zoneEl = panelEl ? panelEl.querySelector('[data-landmark-zone]') : null;
  const descEl = panelEl ? panelEl.querySelector('[data-landmark-desc]') : null;
  const imageEl = panelEl ? panelEl.querySelector('[data-landmark-image]') : null;
  const imagePlaceholderEl = panelEl
    ? panelEl.querySelector('[data-landmark-image-placeholder]')
    : null;
  const closeButtonEl = panelEl ? panelEl.querySelector('[data-landmark-close]') : null;

  /** 'idle' 未聚焦 | 'in' 正在飞入（上方→放大→绕到正面）| 'focused' 已停在正面 | 'out' 正在转回 */
  let mode = 'idle';
  let currentId = null;
  let currentObject = null;
  let savedPose = null;
  /** 聚焦建筑的世界中心与取景半径，用于通知外部隐藏挡在镜头前的树 */
  let currentFocusCenter = null;
  let currentFocusRadius = 0.3;
  /** 聚焦后环绕观察：相机绕建筑本地"上"轴旋转 yaw，并按 elevation 俯仰 */
  let currentOrbitView = null;
  let orbitYaw = 0;
  let orbitElevation = 0;

  /** 飞入路径的三段 */
  const legs = [];
  let legIndex = 0;
  let legProgress = 0;

  /** 回到原视角的过渡 */
  let outProgress = 0;
  let outDuration = CLOSE_DURATION;
  const outFromPos = new THREE.Vector3();
  const outFromQuat = new THREE.Quaternion();
  const outToPos = new THREE.Vector3();
  const outToQuat = new THREE.Quaternion();

  /** 最终正面机位 */
  const toPos = new THREE.Vector3();
  const toQuat = new THREE.Quaternion();

  const _box = new THREE.Box3();
  const _center = new THREE.Vector3();
  const _size = new THREE.Vector3();
  const _quat = new THREE.Quaternion();
  const _front = new THREE.Vector3();
  const _up = new THREE.Vector3();
  const _right = new THREE.Vector3();
  const _target = new THREE.Vector3();
  const _pos = new THREE.Vector3();
  const _matrix = new THREE.Matrix4();
  const _axisQuat = new THREE.Quaternion();
  const _dir = new THREE.Vector3();
  const _upRef = new THREE.Vector3();
  const _orbitDir = new THREE.Vector3();
  const _orbitPos = new THREE.Vector3();
  const _orbitTarget = new THREE.Vector3();
  const _lookForward = new THREE.Vector3();
  const _screenRight = new THREE.Vector3();

  function isEngaged() {
    return mode !== 'idle';
  }

  /* ---------------------------------------------------------------- */
  /* 射线拾取                                                          */
  /* ---------------------------------------------------------------- */

  function pickAt(clientX, clientY) {
    if (!landmarkSystem || !landmarkSystem.pick) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;

    planetRoot.updateMatrixWorld(true);
    camera.updateMatrixWorld(true);
    raycaster.setFromCamera(pointer, camera);

    const hits = landmarkSystem.pick(raycaster);
    if (!hits.length) return null;

    // 用星球表面做遮挡判断：星球表面明显更近时说明建筑在背面，不算点中。
    let planetDistance = Infinity;
    if (planetMesh) {
      const planetHits = raycaster.intersectObject(planetMesh, false);
      if (planetHits.length) planetDistance = planetHits[0].distance;
    }
    for (const hit of hits) {
      if (!Number.isFinite(planetDistance) || hit.distance < planetDistance - 0.001) {
        return hit;
      }
    }
    return null;
  }

  /* ---------------------------------------------------------------- */
  /* 根据建筑计算三个机位：正上方俯视 → 上方拉近 → 正前方               */
  /* ---------------------------------------------------------------- */

  function lookAtQuaternion(eye, target, upRef) {
    const matrix = new THREE.Matrix4().lookAt(eye, target, upRef);
    return new THREE.Quaternion().setFromRotationMatrix(matrix);
  }

  function computePoses(object) {
    planetRoot.updateMatrixWorld(true);
    object.updateMatrixWorld(true);

    _box.setFromObject(object);
    if (_box.isEmpty()) return null;
    _box.getCenter(_center);
    _box.getSize(_size);

    object.getWorldQuaternion(_quat);
    // 地标落位约定：本地 +Z 为建筑正面，本地 +Y 为球面法线（向上）。
    _front.set(0, 0, 1).applyQuaternion(_quat).normalize();
    _up.set(0, 1, 0).applyQuaternion(_quat).normalize();
    _right.crossVectors(_up, _front).normalize();

    const height = Math.max(_size.y, 0.08);
    const width = Math.max(_size.x, _size.z, 0.08);

    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    const narrow = vw <= 820;

    let panelWidth = 0;
    let panelHeight = 0;
    if (panelEl) {
      const panelRect = panelEl.getBoundingClientRect();
      panelWidth = panelRect.width || 0;
      panelHeight = panelRect.height || 0;
    }

    // 面板占掉的区域不参与取景：桌面右侧面板、窄屏底部抽屉。
    const usableWidth = narrow
      ? vw
      : Math.max(vw * 0.55, vw - panelWidth - 40);
    const usableHeight = narrow
      ? Math.max(vh * 0.45, vh - panelHeight - 24)
      : vh;
    const effectiveAspect = Math.max(0.2, usableWidth / usableHeight);

    const vFov = THREE.MathUtils.degToRad(camera.fov);
    const tanV = Math.tan(vFov * 0.5);
    const tanH = tanV * effectiveAspect;

    const fitHeight = (height * 0.5) / tanV;
    const fitWidth = (width * 0.5) / tanH;
    // 让建筑在可用区域里占大约 60% 的高度 / 宽度，留出呼吸感。
    const distance = clamp(Math.max(fitHeight, fitWidth) * 1.62, 1.05, 9);

    // ---- 最终正面机位 ----
    _pos
      .copy(_center)
      .addScaledVector(_front, distance)
      .addScaledVector(_up, height * 0.22);

    _target.copy(_center).addScaledVector(_up, height * 0.06);
    const targetUp = height * 0.06;

    // 把画面里的建筑挪到面板以外的可视区域中心。
    let panelShiftRight = 0;
    let panelShiftUp = 0;
    if (narrow) {
      const shiftWorld = (panelHeight + 24) * 0.5 * ((2 * distance * tanV) / vh);
      _target.addScaledVector(_up, -shiftWorld);
      panelShiftUp = -shiftWorld;
    } else if (panelWidth > 0) {
      const shiftWorld = (panelWidth + 40) * 0.5 * ((2 * distance * tanV) / vh);
      _target.addScaledVector(_right, shiftWorld);
      panelShiftRight = shiftWorld;
    }

    const frontPos = _pos.clone();
    const frontTarget = _target.clone();
    const frontQuat = lookAtQuaternion(_pos, _target, _up);

    // ---- 正面机位的球坐标参数：聚焦后拖动时绕建筑中心环绕观察 ----
    const frontElevationOffset = height * 0.22;
    const orbitRadius = Math.hypot(distance, frontElevationOffset);
    const baseElevation = Math.atan2(frontElevationOffset, distance);
    const orbitView = {
      center: _center.clone(),
      up: _up.clone(),
      right: _right.clone(),
      front: _front.clone(),
      radius: orbitRadius,
      baseElevation,
      targetUp,
      panelShiftRight,
      panelShiftUp,
    };

    // ---- 上方机位：沿建筑本地"上"方向抬高，略微偏向正面，俯视建筑 ----
    const overheadDir = _up.clone().addScaledVector(_front, 0.14).normalize();
    const overheadHeight = Math.max(distance * 1.72, 2.3);
    const overheadPos = _center.clone().addScaledVector(overheadDir, overheadHeight);

    // ---- 上方拉近机位（放大）：沿同一俯视方向再靠近 ----
    const r0 = overheadHeight * 0.52;
    const zoomPos = _center.clone().addScaledVector(overheadDir, r0);

    // 俯视 → 正前方的弧线：相机绕建筑中心沿 axis 旋转 angle 角。
    // 俯视时把"上"参考取成弧线起点对应的方向（约等于建筑背面方向），
    // 这样整个弧线过程中建筑始终保持在画面中心，且终点自然过渡到建筑正立视角。
    const endVec = new THREE.Vector3().subVectors(frontPos, _center);
    const r1 = endVec.length();
    const endDir = endVec.clone().normalize();
    const axis = new THREE.Vector3().crossVectors(overheadDir, endDir);
    const sin = axis.length();
    const angle = Math.acos(clamp(overheadDir.dot(endDir), -1, 1));
    if (sin < 1e-6) axis.set(1, 0, 0);
    else axis.normalize();
    const upStart = _up
      .clone()
      .applyQuaternion(new THREE.Quaternion().setFromAxisAngle(axis, -angle))
      .normalize();

    const overheadQuat = lookAtQuaternion(overheadPos, _center, upStart);
    const zoomQuat = lookAtQuaternion(zoomPos, _center, upStart);

    return {
      center: _center.clone(),
      focusRadius: Math.max(width, height) * 0.55,
      overheadPos,
      overheadQuat,
      zoomPos,
      zoomQuat,
      frontPos,
      frontQuat,
      orbitView,
      orbit: {
        center: _center.clone(),
        startDir: overheadDir,
        axis,
        angle,
        r0,
        r1,
        targetStart: _center.clone(),
        targetEnd: frontTarget,
        upStart,
      },
    };
  }

  /* ---------------------------------------------------------------- */
  /* 面板                                                              */
  /* ---------------------------------------------------------------- */

  function fillPanel(entry) {
    if (!panelEl) return;
    if (titleEl) titleEl.textContent = entry.name || '未命名地标';
    if (zoneEl) {
      const label = ZONE_LABELS[entry.zone] || entry.zone || '地标';
      zoneEl.textContent = label;
    }
    if (descEl) {
      const text = (entry.description || '').trim();
      descEl.textContent = text || '简介内容待补充';
      descEl.classList.toggle('is-placeholder', !text);
    }
    if (imageEl) {
      const src = (entry.image || '').trim();
      if (src) {
        imageEl.src = src;
        imageEl.alt = `${entry.name || '地标'}配图`;
        imageEl.hidden = false;
        imageEl.onerror = () => {
          imageEl.hidden = true;
          if (imagePlaceholderEl) imagePlaceholderEl.hidden = false;
        };
        if (imagePlaceholderEl) imagePlaceholderEl.hidden = true;
      } else {
        imageEl.hidden = true;
        imageEl.removeAttribute('src');
        if (imagePlaceholderEl) imagePlaceholderEl.hidden = false;
      }
    }
  }

  function openPanel(entry) {
    if (!panelEl) return;
    fillPanel(entry);
    panelEl.removeAttribute('inert');
    panelEl.classList.add('is-open');
    panelEl.setAttribute('aria-hidden', 'false');
    panelEl.dataset.landmarkId = entry.id || '';
  }

  function hidePanel() {
    if (!panelEl) return;
    if (document.activeElement && panelEl.contains(document.activeElement)) {
      document.activeElement.blur();
    }
    panelEl.classList.remove('is-open');
    panelEl.setAttribute('aria-hidden', 'true');
    panelEl.setAttribute('inert', '');
  }

  /* ---------------------------------------------------------------- */
  /* 聚焦 / 切换 / 关闭                                                 */
  /* ---------------------------------------------------------------- */

  function buildLegs(poses) {
    const fast = reduceMotion ? 0.001 : 1;
    legs.length = 0;

    const startPos = camera.position.clone();
    const startQuat = camera.quaternion.clone();

    // 第一段：当前视角 → 建筑正上方（俯视）
    legs.push({
      kind: 'lerp',
      fromPos: startPos,
      fromQuat: startQuat,
      toPos: poses.overheadPos.clone(),
      toQuat: poses.overheadQuat.clone(),
      duration: PHASE_DURATION.rise * fast,
    });

    // 第二段：在上方继续拉近（放大）
    legs.push({
      kind: 'lerp',
      fromPos: poses.overheadPos.clone(),
      fromQuat: poses.overheadQuat.clone(),
      toPos: poses.zoomPos.clone(),
      toQuat: poses.zoomQuat.clone(),
      duration: PHASE_DURATION.zoom * fast,
    });

    // 第三段：绕建筑中心从上方弧线转到正前方
    const orbit = poses.orbit;
    legs.push({
      kind: 'orbit',
      center: orbit.center.clone(),
      startDir: orbit.startDir.clone(),
      axis: orbit.axis.clone(),
      angle: orbit.angle,
      r0: orbit.r0,
      r1: orbit.r1,
      targetStart: orbit.targetStart.clone(),
      targetEnd: orbit.targetEnd.clone(),
      upStart: orbit.upStart.clone(),
      duration: PHASE_DURATION.orbit * fast,
    });

    legIndex = 0;
    legProgress = 0;
  }

  function startFocus(hit, { keepSavedPose = false } = {}) {
    const { entry, object } = hit;
    if (!entry || !object) return false;

    if (!keepSavedPose) {
      savedPose = {
        position: camera.position.clone(),
        quaternion: camera.quaternion.clone(),
      };
    }

    const poses = computePoses(object);
    if (!poses) return false;
    toPos.copy(poses.frontPos);
    toQuat.copy(poses.frontQuat);
    currentFocusCenter = poses.center.clone();
    currentFocusRadius = poses.focusRadius;
    currentOrbitView = poses.orbitView;
    orbitYaw = 0;
    orbitElevation = poses.orbitView.baseElevation;
    buildLegs(poses);

    mode = 'in';
    currentId = entry.id;
    currentObject = object;
    openPanel(entry);
    if (onEngage) onEngage(entry);
    return true;
  }

  function focusById(id) {
    if (!landmarkSystem) return false;
    const entry = landmarkSystem.getEntry(id);
    const object = landmarkSystem.getObject ? landmarkSystem.getObject(id) : null;
    if (!entry || !object) return false;
    const keepSavedPose = mode === 'in' || mode === 'focused';
    return startFocus({ entry, object }, { keepSavedPose });
  }

  function close() {
    if (mode === 'idle' || mode === 'out') return false;
    hidePanel();
    if (onViewUpdate) onViewUpdate(null, null, 0, false);
    currentFocusCenter = null;
    currentOrbitView = null;
    if (!savedPose) {
      mode = 'idle';
      currentId = null;
      currentObject = null;
      return true;
    }
    outFromPos.copy(camera.position);
    outFromQuat.copy(camera.quaternion);
    outToPos.copy(savedPose.position);
    outToQuat.copy(savedPose.quaternion);
    outProgress = 0;
    outDuration = reduceMotion ? 0.001 : CLOSE_DURATION;
    mode = 'out';
    legs.length = 0;
    return true;
  }

  /**
   * 画布点击入口：返回 true 表示这次点击已被"建筑聚焦 / 关闭详情"消费，
   * 调用方不要再把点击当成小人行走的目标点。
   */
  function handleTap(clientX, clientY) {
    if (mode === 'out') return true;

    const hit = pickAt(clientX, clientY);
    if (hit) {
      if (mode === 'idle') {
        return startFocus(hit);
      }
      if (hit.entry.id === currentId && mode !== 'idle') {
        return true;
      }
      // 聚焦状态下点到另一栋建筑：直接切换目标，保留原来的返回位姿。
      return startFocus(hit, { keepSavedPose: true });
    }

    if (mode === 'in' || mode === 'focused') {
      close();
      return true;
    }
    return false;
  }

  /* ---------------------------------------------------------------- */
  /* 每帧更新                                                          */
  /* ---------------------------------------------------------------- */

  function applyLeg(leg, t) {
    if (leg.kind === 'orbit') {
      _axisQuat.setFromAxisAngle(leg.axis, leg.angle * t);
      _dir.copy(leg.startDir).applyQuaternion(_axisQuat);
      camera.position
        .copy(leg.center)
        .addScaledVector(_dir, THREE.MathUtils.lerp(leg.r0, leg.r1, t));
      // 每帧用 lookAt 重建朝向：上方向随弧线一起旋转，目标从建筑中心
      // 平滑过渡到最终构图目标，保证整个旋转过程建筑始终在画面内。
      _target.lerpVectors(leg.targetStart, leg.targetEnd, t);
      _upRef.copy(leg.upStart).applyQuaternion(_axisQuat).normalize();
      _matrix.lookAt(camera.position, _target, _upRef);
      camera.quaternion.setFromRotationMatrix(_matrix);
      return;
    }
    camera.position.lerpVectors(leg.fromPos, leg.toPos, t);
    camera.quaternion.slerpQuaternions(leg.fromQuat, leg.toQuat, t);
  }

  /** 按当前环绕参数（yaw + 俯仰角）摆放相机，保持建筑居中并避让详情面板。 */
  function applyOrbitPose() {
    const o = currentOrbitView;
    if (!o) {
      camera.position.copy(toPos);
      camera.quaternion.copy(toQuat);
      return;
    }
    const elev = clamp(orbitElevation, ORBIT_MIN_ELEVATION, ORBIT_MAX_ELEVATION);
    _orbitDir
      .copy(o.front)
      .multiplyScalar(Math.cos(orbitYaw))
      .addScaledVector(o.right, Math.sin(orbitYaw));
    const cosE = Math.cos(elev);
    const sinE = Math.sin(elev);
    _orbitPos
      .copy(o.center)
      .addScaledVector(_orbitDir, o.radius * cosE)
      .addScaledVector(o.up, o.radius * sinE);

    _lookForward.copy(o.center).sub(_orbitPos).normalize();
    _screenRight.crossVectors(_lookForward, o.up);
    if (_screenRight.lengthSq() < 1e-8) _screenRight.copy(o.right);
    else _screenRight.normalize();
    _orbitTarget
      .copy(o.center)
      .addScaledVector(o.up, o.targetUp + o.panelShiftUp)
      .addScaledVector(_screenRight, o.panelShiftRight);

    camera.position.copy(_orbitPos);
    _matrix.lookAt(_orbitPos, _orbitTarget, o.up);
    camera.quaternion.setFromRotationMatrix(_matrix);
  }

  /** 聚焦后拖动：绕建筑旋转视角（dx 左右环绕，dy 上下俯仰）。 */
  function dragOrbit(dx, dy) {
    if (mode !== 'focused' || !currentOrbitView) return false;
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return false;
    orbitYaw -= dx * ORBIT_DRAG_SPEED;
    orbitElevation = clamp(
      orbitElevation + dy * ORBIT_DRAG_SPEED,
      ORBIT_MIN_ELEVATION,
      ORBIT_MAX_ELEVATION,
    );
    applyOrbitPose();
    return true;
  }

  /** 是否处于可拖动环绕的状态（飞入 / 回景动画期间不可拖）。 */
  function canOrbit() {
    return mode === 'focused' && Boolean(currentOrbitView);
  }

  /** 把当前镜头与建筑的位置同步给外部（用于隐藏/恢复挡镜头的树）。 */
  function syncViewOcclusion() {
    if (!onViewUpdate) return;
    if (!currentFocusCenter) {
      onViewUpdate(null, null, 0, false);
      return;
    }
    const dist = camera.position.distanceTo(currentFocusCenter);
    onViewUpdate(camera.position, currentFocusCenter, currentFocusRadius, dist < 9);
  }

  function update(dt) {
    if (mode === 'idle') return false;

    if (mode === 'focused') {
      applyOrbitPose();
      syncViewOcclusion();
      return true;
    }

    if (mode === 'out') {
      outProgress = Math.min(1, outProgress + dt / Math.max(outDuration, 0.0001));
      const eased = easeInOutCubic(outProgress);
      camera.position.lerpVectors(outFromPos, outToPos, eased);
      camera.quaternion.slerpQuaternions(outFromQuat, outToQuat, eased);
      if (outProgress >= 1) {
        camera.position.copy(outToPos);
        camera.quaternion.copy(outToQuat);
        mode = 'idle';
        savedPose = null;
        currentId = null;
        currentObject = null;
      }
      return true;
    }

    // mode === 'in'：依次播放"上方 → 放大 → 绕到正面"
    const leg = legs[legIndex];
    if (!leg) {
      camera.position.copy(toPos);
      camera.quaternion.copy(toQuat);
      mode = 'focused';
      syncViewOcclusion();
      return true;
    }

    legProgress = Math.min(1, legProgress + dt / Math.max(leg.duration, 0.0001));
    applyLeg(leg, easeInOutCubic(legProgress));

    if (legProgress >= 1) {
      if (legIndex < legs.length - 1) {
        legIndex += 1;
        legProgress = 0;
      } else {
        camera.position.copy(toPos);
        camera.quaternion.copy(toQuat);
        mode = 'focused';
      }
    }
    syncViewOcclusion();
    return true;
  }

  if (closeButtonEl) {
    closeButtonEl.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      close();
    });
  }
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && mode !== 'idle') close();
  });

  return {
    handleTap,
    pickAt,
    focusById,
    close,
    update,
    isEngaged,
    dragOrbit,
    canOrbit,
    getState() {
      return {
        mode,
        id: currentId,
        hasObject: Boolean(currentObject),
        panelOpen: panelEl ? panelEl.classList.contains('is-open') : false,
        leg: mode === 'in' ? legIndex : null,
        orbitYaw: mode === 'focused' ? +orbitYaw.toFixed(4) : null,
        orbitElevation:
          mode === 'focused' && currentOrbitView
            ? +orbitElevation.toFixed(4)
            : null,
        baseElevation:
          currentOrbitView ? +currentOrbitView.baseElevation.toFixed(4) : null,
      };
    },
  };
}