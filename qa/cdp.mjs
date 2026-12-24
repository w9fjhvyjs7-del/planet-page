import { writeFile } from 'node:fs/promises';

export async function getPages(port = 9333) {
  const response = await fetch(`http://127.0.0.1:${port}/json`);
  return response.json();
}

export async function connectPage(urlPart = '127.0.0.1:4173', port = 9333) {
  const pages = await getPages(port);
  const page = pages.find((item) => item.type === 'page' && item.url.includes(urlPart));
  if (!page) throw new Error(`No page found matching ${urlPart}`);
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  const events = [];

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const item = pending.get(message.id);
      if (!item) return;
      pending.delete(message.id);
      if (message.error) item.reject(new Error(JSON.stringify(message.error)));
      else item.resolve(message.result);
      return;
    }
    events.push(message);
    const waiting = listeners.get(message.method);
    if (waiting?.length) {
      const resolve = waiting.shift();
      resolve(message.params);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });

  const waitForEvent = (method, timeout = 15000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), timeout);
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push((params) => {
        clearTimeout(timer);
        resolve(params);
      });
    });

  const evaluate = async (expression, returnByValue = true) => {
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue,
      awaitPromise: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        `Evaluate failed: ${result.exceptionDetails.text} ${JSON.stringify(result.exceptionDetails.exception)}`,
      );
    }
    return result.result?.value;
  };

  const waitForReady = async (timeout = 30000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      try {
        const ready = await evaluate('Boolean(window.__planetDebug && window.__planetDebug.ready)');
        if (ready) return true;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error('Planet did not become ready');
  };

  const setViewport = async (width, height, { mobile = false, dpr = 1 } = {}) => {
    await send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile,
      screenWidth: width,
      screenHeight: height,
    });
    await send('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: mobile ? 5 : 1 });
  };

  const reload = async () => {
    const loaded = waitForEvent('Page.loadEventFired');
    await send('Page.reload', { ignoreCache: true });
    await loaded;
    await waitForReady();
  };

  const navigate = async (url) => {
    const loaded = waitForEvent('Page.loadEventFired');
    await send('Page.navigate', { url });
    await loaded;
    await waitForReady();
  };

  const screenshot = async (path, options = {}) => {
    const params = { format: 'png', fromSurface: true, captureBeyondViewport: false };
    if (options.clip) params.clip = { ...options.clip, scale: options.clip.scale || 1 };
    const result = await send('Page.captureScreenshot', params);
    await writeFile(path, Buffer.from(result.data, 'base64'));
    return path;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Log.enable');

  return {
    page,
    send,
    evaluate,
    waitForReady,
    setViewport,
    reload,
    navigate,
    screenshot,
    waitForEvent,
    events,
    close: () => socket.close(),
  };
}

export async function mouseDrag(cdp, x1, y1, x2, y2, steps = 12, durationMs = 260) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: x1,
    y: y1,
    button: 'none',
    buttons: 0,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: x1,
    y: y1,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const x = x1 + (x2 - x1) * t;
    const y = y1 + (y2 - y1) * t;
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'left',
      buttons: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, durationMs / steps));
  }
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: x2,
    y: y2,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
}

export async function wheel(cdp, x, y, deltaY) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x,
    y,
    deltaX: 0,
    deltaY,
  });
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
