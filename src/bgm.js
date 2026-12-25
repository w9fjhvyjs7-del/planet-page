/**
 * 背景音乐（BGM）控制：
 * - 默认意图为开启；受浏览器自动播放策略限制时，首次点击 / 触控 / 按键会自动开始播放。
 * - 右侧喇叭按钮可随时开启或关闭；播放 / 关闭都带轻微音量渐变，循环播放。
 */
export function createBgm({
  audioEl,
  buttonEl,
  volume = 0.5,
  fadeInMs = 1400,
  fadeOutMs = 550,
}) {
  if (!audioEl || !buttonEl) return null;

  const baseVolume = Math.max(0, Math.min(1, Number(volume) || 0.5));
  audioEl.loop = true;
  audioEl.volume = 0;

  let enabled = true;
  let audible = false;
  let rafId = 0;
  let fadeToken = 0;
  let playPromise = null;
  const unlockListeners = [];

  function cancelFade() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    fadeToken += 1;
  }

  function fadeTo(target, duration, onDone) {
    cancelFade();
    const token = fadeToken;
    const from = audioEl.volume;
    const startedAt = performance.now();
    const step = (now) => {
      if (token !== fadeToken) return;
      const k = duration <= 0 ? 1 : Math.min(1, (now - startedAt) / duration);
      audioEl.volume = Math.max(0, Math.min(1, from + (target - from) * k));
      if (k < 1) {
        rafId = requestAnimationFrame(step);
      } else {
        rafId = 0;
        onDone?.();
      }
    };
    rafId = requestAnimationFrame(step);
  }

  function syncUI() {
    const playing = enabled && audible && !audioEl.paused;
    buttonEl.classList.toggle('is-playing', playing);
    buttonEl.classList.toggle('is-muted', !playing);
    buttonEl.setAttribute('aria-pressed', playing ? 'true' : 'false');
    const label = playing
      ? '关闭背景音乐（Minecraft Calm 1）'
      : '开启背景音乐（Minecraft Calm 1）';
    buttonEl.setAttribute('aria-label', label);
    const attribution = 'Minecraft Calm 1 · C418 · 来源：汽水音乐';
    buttonEl.title = `${playing ? '关闭' : '开启'}背景音乐（${attribution}）`;
    buttonEl.dataset.bgmState = playing ? 'playing' : enabled ? 'waiting' : 'muted';
  }

  function removeUnlockListeners() {
    for (const [type, handler] of unlockListeners) {
      window.removeEventListener(type, handler, true);
    }
    unlockListeners.length = 0;
  }

  function addUnlockListeners() {
    if (unlockListeners.length) return;
    const unlock = (event) => {
      if (!enabled || audible) return;
      const target = event.target;
      if (target && target.closest && target.closest('[data-bgm-toggle]')) return;
      attemptPlay();
    };
    for (const type of ['pointerdown', 'keydown', 'touchstart']) {
      window.addEventListener(type, unlock, { capture: true, passive: true });
      unlockListeners.push([type, unlock]);
    }
  }

  async function attemptPlay() {
    if (!enabled) return false;
    if (!audioEl.paused) {
      audible = true;
      syncUI();
      removeUnlockListeners();
      fadeTo(baseVolume, fadeInMs);
      return true;
    }
    if (playPromise) return playPromise;

    fadeToken += 1;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    audioEl.volume = 0.0001;

    try {
      playPromise = audioEl.play();
      await playPromise;
      playPromise = null;
      if (!enabled) {
        audioEl.pause();
        return false;
      }
      audible = true;
      syncUI();
      removeUnlockListeners();
      fadeTo(baseVolume, fadeInMs);
      return true;
    } catch (error) {
      playPromise = null;
      audible = false;
      audioEl.volume = 0;
      syncUI();
      addUnlockListeners();
      return false;
    }
  }

  function enable() {
    enabled = true;
    syncUI();
    attemptPlay();
    return true;
  }

  function disable() {
    enabled = false;
    audible = false;
    syncUI();
    if (audioEl.paused) {
      audioEl.volume = 0;
      return false;
    }
    fadeTo(0, fadeOutMs, () => {
      if (!enabled) {
        audioEl.pause();
        audioEl.volume = 0;
      }
    });
    return false;
  }

  function toggle() {
    if (enabled && audible && !audioEl.paused) return disable();
    return enable();
  }

  buttonEl.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    toggle();
  });

  audioEl.addEventListener('pause', () => {
    if (!audioEl.paused) return;
    if (enabled && !playPromise) {
      // 系统打断或用户通过其他方式暂停时，保持图标与真实播放状态一致。
      audible = false;
      syncUI();
    }
  });

  // 循环播放兜底：正常情况下 <audio loop> 会自动回到开头；
  // 个别浏览器或系统省电策略下会在曲末触发 ended，这里手动从头续播。
  audioEl.addEventListener('ended', () => {
    if (!enabled) return;
    audioEl.currentTime = 0;
    attemptPlay();
  });

  audioEl.addEventListener('error', () => {
    audible = false;
    syncUI();
    buttonEl.title = '背景音乐加载失败';
  });

  // 首屏先尝试自动播放；被浏览器拦截时，改为监听第一次用户手势。
  attemptPlay();
  syncUI();

  return {
    audioEl,
    buttonEl,
    enable,
    disable,
    toggle,
    getState() {
      return {
        enabled,
        audible,
        paused: audioEl.paused,
        loop: audioEl.loop,
        volume: Number(audioEl.volume.toFixed(3)),
        currentTime: Number((audioEl.currentTime || 0).toFixed(2)),
        duration: Number.isFinite(audioEl.duration) ? Number(audioEl.duration.toFixed(2)) : 0,
        readyState: audioEl.readyState,
        src: audioEl.currentSrc || audioEl.src,
        label: buttonEl.getAttribute('aria-label'),
        state: buttonEl.dataset.bgmState,
      };
    },
  };
}