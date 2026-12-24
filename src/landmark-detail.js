import * as THREE from '../vendor/three.module.min.js';

/**
 * 点击地标建筑 → 相机平滑转到建筑正面 + 侧边详情面板。
 *
 * 只依赖 main.js 传入的现成对象：
 * - planetRoot / planetMesh / camera / canvas
 * - landmarkSystem（landmarks.js 提供 pick / getEntry / getObject）
 * - panelEl（index.html 里的详情面板骨架）
 *
 * 相机聚焦思路：相机保持在主场景里自由摆放（不旋转星球），
 * 以建筑世界包围盒中心为基点，沿建筑正面方向（本地 +Z）后退取景，
 * 并用 lerp/slerp 做缓动过渡；关闭时回到聚焦前的相机位姿。
 */

const ZONE_LABELS = {
  grass: '草地',
  desert: '沙漠',
  'desert-edge': '沙漠边缘',
  river: '河流',
};

const DEFAULT_DURATION_IN = 0.95;
const DEFAULT_DURATION_OUT = 0.8;
const DEFAULT_UP = new THREE.Vector3(0, 1, 0);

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

  /** 'idle' 未聚焦 | 'in' 正在转入 | 'focused' 已停在正面 | 'out' 正在转回 */
  let mode = 'idle';
  let currentId = null;
  let currentObject = null;
  let savedPose = null;

  let progress = 0;
  let duration = DEFAULT_DURATION_IN;
  const fromPos = new THREE.Vector3();
  const fromQuat = new THREE.Quaternion();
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
  /* 根据建筑计算"正面取景"的相机位姿                                   */
  /* ---------------------------------------------------------------- */

  function computePose(object) {
    planetRoot.updateMatrixWorld(true);
    object.updateMatrixWorld(true);

    _box.setFromObject(object);
    if (_box.isEmpty()) return false;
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

    _pos
      .copy(_center)
      .addScaledVector(_front, distance)
      .addScaledVector(_up, height * 0.22);

    _target
      .copy(_center)
      .addScaledVector(_up, height * 0.06);

    // 把画面里的建筑挪到面板以外的可视区域中心。
    if (narrow) {
      const shiftWorld = (panelHeight + 24) * 0.5 * ((2 * distance * tanV) / vh);
      _target.addScaledVector(_up, -shiftWorld);
    } else if (panelWidth > 0) {
      const shiftWorld = (panelWidth + 40) * 0.5 * ((2 * distance * tanV) / vh);
      _target.addScaledVector(_right, shiftWorld);
    }

    toPos.copy(_pos);
    _matrix.lookAt(_pos, _target, _up);
    toQuat.setFromRotationMatrix(_matrix);
    return true;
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

  function startFocus(hit, { keepSavedPose = false } = {}) {
    const { entry, object } = hit;
    if (!entry || !object) return false;

    if (!keepSavedPose) {
      savedPose = {
        position: camera.position.clone(),
        quaternion: camera.quaternion.clone(),
      };
    }

    if (!computePose(object)) return false;

    fromPos.copy(camera.position);
    fromQuat.copy(camera.quaternion);
    progress = 0;
    duration = reduceMotion ? 0.001 : DEFAULT_DURATION_IN;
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
    if (!savedPose) {
      mode = 'idle';
      currentId = null;
      currentObject = null;
      return true;
    }
    fromPos.copy(camera.position);
    fromQuat.copy(camera.quaternion);
    toPos.copy(savedPose.position);
    toQuat.copy(savedPose.quaternion);
    progress = 0;
    duration = reduceMotion ? 0.001 : DEFAULT_DURATION_OUT;
    mode = 'out';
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

  function update(dt) {
    if (mode === 'idle') return false;

    if (mode === 'focused') {
      camera.position.copy(toPos);
      camera.quaternion.copy(toQuat);
      return true;
    }

    progress = Math.min(1, progress + dt / Math.max(duration, 0.0001));
    const eased = easeInOutCubic(progress);
    camera.position.lerpVectors(fromPos, toPos, eased);
    camera.quaternion.slerpQuaternions(fromQuat, toQuat, eased);

    if (progress >= 1) {
      camera.position.copy(toPos);
      camera.quaternion.copy(toQuat);
      if (mode === 'in') {
        mode = 'focused';
      } else if (mode === 'out') {
        mode = 'idle';
        savedPose = null;
        currentId = null;
        currentObject = null;
      }
    }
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
    getState() {
      return {
        mode,
        id: currentId,
        hasObject: Boolean(currentObject),
        panelOpen: panelEl ? panelEl.classList.contains('is-open') : false,
      };
    },
  };
}