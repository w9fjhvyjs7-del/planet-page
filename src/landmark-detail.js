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
  const descEl = panelEl ? panelEl.querySelector('[data-landmark-desc]') : null;
  const mediaEl = panelEl ? panelEl.querySelector('.landmark-panel__media') : null;
  const imageEl = panelEl ? panelEl.querySelector('[data-landmark-image]') : null;
  const imagePlaceholderEl = panelEl
    ? panelEl.querySelector('[data-landmark-image-placeholder]')
    : null;
  const closeButtonEl = panelEl ? panelEl.querySelector('[data-landmark-close]') : null;
  const tagsEl = panelEl ? panelEl.querySelector('[data-landmark-tags]') : null;
  const highlightsEl = panelEl ? panelEl.querySelector('[data-landmark-highlights]') : null;
  const counterEl = panelEl ? panelEl.querySelector('[data-landmark-counter]') : null;
  const prevButtonEl = panelEl ? panelEl.querySelector('[data-landmark-prev]') : null;
  const nextButtonEl = panelEl ? panelEl.querySelector('[data-landmark-next]') : null;

  // 图鉴顺序：15 处里 3 个防沙田字格是克隆体，上一处 / 下一处只在 13 个独立条目间循环。
  const catalogEntries = (landmarkSystem?.config || []).filter((spec) => !spec.cloneOf);
  function resolveCatalogId(id) {
    if (!id) return null;
    if (catalogEntries.some((spec) => spec.id === id)) return id;
    const spec = (landmarkSystem?.config || []).find((item) => item.id === id);
    return spec?.cloneOf || id;
  }

  /** 'idle' 未聚焦 | 'in' 正在飞入（上方→放大→绕到正面）| 'focused' 已停在正面 | 'out' 正在转回 */
  let mode = 'idle';
  let currentId = null;
  let currentObject = null;
  let savedPose = null;
  /** 聚焦建筑的世界中心与取景半径，用于通知外部隐藏挡在镜头前的树 */
  let currentFocusCenter = null;
  let currentFocusRadius = 0.3;
  let currentFocusMetrics = null;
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
  const _corner = new THREE.Vector3();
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

  /**
   * 沿建筑本地三轴（右 / 上 / 前）量取可见 Mesh 的有向包围盒。
   * 直接 setFromObject 得到的是世界轴对齐 AABB，球面上斜放的地标会被明显撑大，
   * 导致取景过远、建筑显得很小；有向包围盒才能得到真实的宽高。
   */
  function measureOrientedBounds(object, right, up, front) {
    object.updateWorldMatrix(true, true);
    let minR = Infinity;
    let maxR = -Infinity;
    let minU = Infinity;
    let maxU = -Infinity;
    let minF = Infinity;
    let maxF = -Infinity;
    let count = 0;
    object.traverse((child) => {
      if (!child.isMesh || !child.geometry) return;
      if (child.visible === false) return;
      // 跳过仍处于隐藏状态的占位 / 辅助网格。
      let node = child;
      let hidden = false;
      while (node && node !== object.parent) {
        if (node.visible === false) {
          hidden = true;
          break;
        }
        node = node.parent;
      }
      if (hidden) return;
      if (!child.geometry.boundingBox) child.geometry.computeBoundingBox();
      const geomBox = child.geometry.boundingBox;
      if (!geomBox || geomBox.isEmpty()) return;
      const { min, max } = geomBox;
      for (let ix = 0; ix < 2; ix += 1) {
        const x = ix ? max.x : min.x;
        for (let iy = 0; iy < 2; iy += 1) {
          const y = iy ? max.y : min.y;
          for (let iz = 0; iz < 2; iz += 1) {
            const z = iz ? max.z : min.z;
            _corner.set(x, y, z).applyMatrix4(child.matrixWorld);
            const pr = _corner.dot(right);
            const pu = _corner.dot(up);
            const pf = _corner.dot(front);
            if (pr < minR) minR = pr;
            if (pr > maxR) maxR = pr;
            if (pu < minU) minU = pu;
            if (pu > maxU) maxU = pu;
            if (pf < minF) minF = pf;
            if (pf > maxF) maxF = pf;
          }
        }
      }
      count += 1;
    });
    if (count === 0 || !Number.isFinite(minR) || !Number.isFinite(minU) || !Number.isFinite(minF)) {
      return null;
    }
    const center = new THREE.Vector3()
      .addScaledVector(right, (minR + maxR) * 0.5)
      .addScaledVector(up, (minU + maxU) * 0.5)
      .addScaledVector(front, (minF + maxF) * 0.5);
    return {
      center,
      width: Math.max(0.12, maxR - minR),
      height: Math.max(0.12, maxU - minU),
      depth: Math.max(0.12, maxF - minF),
    };
  }

  function computePoses(object) {
    planetRoot.updateMatrixWorld(true);
    object.updateMatrixWorld(true);
    object.getWorldQuaternion(_quat);
    // 地标落位约定：本地 +Z 为建筑正面，本地 +Y 为球面法线（向上）。
    _front.set(0, 0, 1).applyQuaternion(_quat).normalize();
    _up.set(0, 1, 0).applyQuaternion(_quat).normalize();
    _right.crossVectors(_up, _front).normalize();

    const oriented = measureOrientedBounds(object, _right, _up, _front);
    if (!oriented) return null;
    _center.copy(oriented.center);
    _box.setFromCenterAndSize(_center, new THREE.Vector3(oriented.width, oriented.height, oriented.depth));
    _size.set(oriented.width, oriented.height, oriented.depth);

    const height = _size.y;
    const width = _size.x;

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
    // 窄屏上方再留出品牌标题 / 季节条的高度，避免建筑贴到顶部文字后面。
    const topInset = narrow ? Math.min(72, vh * 0.1) : 0;
    const usableWidth = narrow
      ? vw
      : Math.max(vw * 0.55, vw - panelWidth - 40);
    const usableTop = topInset;
    const usableBottom = narrow
      ? Math.max(vh * 0.32, vh - panelHeight - 24)
      : vh;
    const usableHeight = Math.max(narrow ? vh * 0.3 : vh, usableBottom - usableTop);

    const vFov = THREE.MathUtils.degToRad(camera.fov);
    const tanV = Math.tan(vFov * 0.5);
    // 注意：距离必须按相机真实画幅（vw/vh）投影，再对齐面板外的"可用区域"，
    // 不能用 usableWidth/usableHeight 直接当画幅，否则窄屏会把建筑宽度算得过大、被裁切。
    const targetFill = narrow ? 0.68 : 0.62; // 建筑占"可用区域"约 62%–68%
    const scaleBase = vh / (2 * tanV * targetFill);
    const fitHeight = (height * scaleBase) / usableHeight;
    const fitWidth = (width * scaleBase) / usableWidth;
    // 让建筑在可用区域里占大约 55%–65%，留出呼吸感又不至于太小。
    const distance = clamp(Math.max(fitHeight, fitWidth), 0.95, 12);

    // ---- 最终正面机位 ----
    _pos
      .copy(_center)
      .addScaledVector(_front, distance)
      .addScaledVector(_up, height * 0.2);

    _target.copy(_center).addScaledVector(_up, height * 0.05);
    const targetUp = height * 0.05;

    // 把画面里的建筑挪到面板以外的可视区域中心。
    let panelShiftRight = 0;
    let panelShiftUp = 0;
    if (narrow) {
      const desiredCenterY = (usableTop + usableBottom) * 0.5;
      const shiftPixels = Math.max(0, vh * 0.5 - desiredCenterY);
      const shiftWorld = shiftPixels * ((2 * distance * tanV) / vh);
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
    const frontElevationOffset = height * 0.2;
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
      metrics: {
        distance: Number(distance.toFixed(3)),
        size: [Number(_size.x.toFixed(3)), Number(_size.y.toFixed(3)), Number(_size.z.toFixed(3))],
        panelWidth: Math.round(panelWidth),
        panelHeight: Math.round(panelHeight),
        usableWidth: Math.round(usableWidth),
        usableHeight: Math.round(usableHeight),
        narrow,
      },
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

    // 标签（地区 / 类型 / 荣誉）与图鉴序号
    if (tagsEl) {
      tagsEl.textContent = '';
      const tags = Array.isArray(entry.tags) ? entry.tags.filter(Boolean) : [];
      for (const tag of tags) {
        const chip = document.createElement('span');
        chip.className = 'landmark-panel__tag';
        chip.textContent = tag;
        tagsEl.appendChild(chip);
      }
      tagsEl.hidden = tags.length === 0;
    }
    if (counterEl) {
      const catalogId = resolveCatalogId(entry.id);
      const index = catalogEntries.findIndex((spec) => spec.id === catalogId);
      counterEl.textContent = index >= 0 ? `${index + 1} / ${catalogEntries.length}` : '';
    }

    // 三条看点
    if (highlightsEl) {
      highlightsEl.textContent = '';
      const highlights = Array.isArray(entry.highlights) ? entry.highlights : [];
      for (const line of highlights) {
        const li = document.createElement('li');
        li.textContent = line;
        highlightsEl.appendChild(li);
      }
      highlightsEl.hidden = highlights.length === 0;
    }

    if (descEl) {
      const text = (entry.description || '').trim();
      descEl.textContent = text || '简介内容待补充';
      descEl.classList.toggle('is-placeholder', !text);
    }
    if (imageEl) {
      const src = (entry.image || '').trim();
      const aspect = Number(entry.imageAspect);
      if (mediaEl) {
        // 预先用图片真实宽高比撑开媒体区域，避免图片加载完成后详情面板跳动。
        mediaEl.style.setProperty(
          '--landmark-image-ratio',
          Number.isFinite(aspect) && aspect > 0 ? String(aspect) : '16 / 10',
        );
        if (src) mediaEl.style.setProperty('--landmark-image-bg', `url("${src}")`);
        else mediaEl.style.removeProperty('--landmark-image-bg');
      }
      if (src) {
        imageEl.src = src;
        imageEl.alt = `${entry.name || '地标'}配图`;
        imageEl.hidden = false;
        imageEl.onerror = () => {
          imageEl.hidden = true;
          if (mediaEl) {
            mediaEl.style.setProperty('--landmark-image-ratio', '16 / 10');
            mediaEl.style.removeProperty('--landmark-image-bg');
          }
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

    // 先打开面板再量尺寸：面板高度由当前地标图文决定，窄屏按真实底部抽屉高度避让，
    // 避免用到上一个地标或空面板的高度把建筑顶到屏幕外。
    openPanel(entry);
    const poses = computePoses(object);
    if (!poses) {
      hidePanel();
      return false;
    }
    toPos.copy(poses.frontPos);
    toQuat.copy(poses.frontQuat);
    currentFocusCenter = poses.center.clone();
    currentFocusRadius = poses.focusRadius;
    currentFocusMetrics = poses.metrics || null;
    currentOrbitView = poses.orbitView;
    orbitYaw = 0;
    orbitElevation = poses.orbitView.baseElevation;
    buildLegs(poses);

    mode = 'in';
    currentId = entry.id;
    currentObject = object;
    if (onEngage) onEngage(entry);
    return true;
  }

  function focusById(id) {
    if (!landmarkSystem) return false;
    const entry = landmarkSystem.getEntry(id);
    const object = landmarkSystem.getObject ? landmarkSystem.getObject(id) : null;
    if (!entry || !object) return false;
    // 从已聚焦 / 正在飞入 / 正在飞回的状态切换到另一处时，都沿用最初保存的视角，
    // 避免把半路机位当成"返回点"。
    const keepSavedPose =
      Boolean(savedPose) && (mode === 'in' || mode === 'focused' || mode === 'out');
    return startFocus({ entry, object }, { keepSavedPose });
  }

  function close() {
    if (mode === 'idle' || mode === 'out') return false;
    hidePanel();
    if (onViewUpdate) onViewUpdate(null, null, 0, false);
    currentFocusCenter = null;
    currentFocusMetrics = null;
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

  /** 无头浏览器 QA 或极慢设备兜底：直接落到正面机位（仅调试接口调用）。 */
  function snapToFront() {
    if (mode !== 'in' && mode !== 'focused') return false;
    legs.length = 0;
    legIndex = 0;
    legProgress = 0;
    camera.position.copy(toPos);
    camera.quaternion.copy(toQuat);
    mode = 'focused';
    syncViewOcclusion();
    return true;
  }

  function stepCatalog(delta) {
    if (!currentId || !catalogEntries.length) return false;
    const catalogId = resolveCatalogId(currentId);
    const index = catalogEntries.findIndex((spec) => spec.id === catalogId);
    if (index < 0) return false;
    const next = catalogEntries[(index + delta + catalogEntries.length) % catalogEntries.length];
    return next ? focusById(next.id) : false;
  }

  if (closeButtonEl) {
    closeButtonEl.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      close();
    });
  }
  if (prevButtonEl) {
    prevButtonEl.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      stepCatalog(-1);
    });
  }
  if (nextButtonEl) {
    nextButtonEl.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      stepCatalog(1);
    });
  }
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && mode !== 'idle') close();
  });

  return {
    handleTap,
    pickAt,
    focusById,
    snapToFront,
    close,
    update,
    isEngaged,
    dragOrbit,
    canOrbit,
    getState() {
      let targetScreen = null;
      if (currentFocusCenter) {
        const vw = Math.max(1, window.innerWidth);
        const vh = Math.max(1, window.innerHeight);
        const projected = currentFocusCenter.clone().project(camera);
        const sx = (projected.x * 0.5 + 0.5) * vw;
        const sy = (-projected.y * 0.5 + 0.5) * vh;
        const rect = panelEl ? panelEl.getBoundingClientRect() : null;
        const narrow = vw <= 820;
        const panelLeft = rect && rect.width > 0 ? rect.left : vw;
        const panelTop = rect && rect.height > 0 ? rect.top : vh;
        const minX = 8;
        const maxX = narrow ? vw - 8 : panelLeft - 8;
        const minY = 8;
        const maxY = narrow ? panelTop - 8 : vh - 8;
        targetScreen = {
          x: Number(sx.toFixed(1)),
          y: Number(sy.toFixed(1)),
          onScreen: projected.z < 1 && sx >= 0 && sx <= vw && sy >= 0 && sy <= vh,
          inUsable: sx >= minX && sx <= maxX && sy >= minY && sy <= maxY,
          usable: [Math.round(minX), Math.round(minY), Math.round(maxX), Math.round(maxY)],
        };
      }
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
        metrics: currentFocusMetrics,
        targetScreen,
      };
    },
  };
}