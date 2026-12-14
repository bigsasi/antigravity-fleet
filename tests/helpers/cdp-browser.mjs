import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Thrown when no Chromium-based browser binary can be located.
 */
export class BrowserUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BrowserUnavailableError';
  }
}

function isExecutableFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findInPath(names, env = process.env) {
  const pathVal = env.PATH || env.Path || '';
  if (!pathVal) return null;
  const dirs = pathVal.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
      : [''];

  for (const name of names) {
    for (const dir of dirs) {
      const direct = path.join(dir, name);
      if (isExecutableFile(direct)) return direct;
      if (process.platform === 'win32' && !path.extname(name)) {
        for (const ext of exts) {
          const withExt = path.join(dir, `${name}${ext}`);
          if (isExecutableFile(withExt)) return withExt;
        }
      }
    }
  }
  return null;
}

/**
 * Discover a local Chrome, Chromium, or Edge binary cleanly across Windows, Linux, and macOS.
 * Checks `CHROME_PATH` (and `CHROME_BIN`) first, then platform-standard installation paths and PATH.
 *
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, homeDir?: string }} [options]
 * @returns {string | null}
 */
export function findBrowserBinary({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
} = {}) {
  for (const envKey of ['CHROME_PATH', 'CHROME_BIN']) {
    const raw = env[envKey];
    if (typeof raw === 'string' && raw.trim()) {
      const candidate = raw.trim();
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  const candidates = [];

  if (platform === 'win32') {
    const roots = [
      env.ProgramFiles,
      env['ProgramFiles(x86)'],
      env.LOCALAPPDATA,
    ].filter((r) => typeof r === 'string' && r.trim().length > 0);

    const relPaths = [
      path.join('Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join('Chromium', 'Application', 'chrome.exe'),
      path.join('Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ];

    for (const rel of relPaths) {
      for (const root of roots) {
        candidates.push(path.join(root, rel));
      }
    }

    for (const candidate of candidates) {
      if (isExecutableFile(candidate)) return candidate;
    }

    return findInPath(['chrome.exe', 'chrome', 'chromium.exe', 'msedge.exe', 'msedge'], env);
  }

  if (platform === 'darwin') {
    const macApps = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      path.join(homeDir, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      path.join(homeDir, 'Applications', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      path.join(homeDir, 'Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'),
    ];
    for (const candidate of macApps) {
      if (isExecutableFile(candidate)) return candidate;
    }
    return findInPath(['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge'], env);
  }

  // Linux / BSD / other POSIX
  const linuxPaths = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
  ];
  for (const candidate of linuxPaths) {
    if (isExecutableFile(candidate)) return candidate;
  }

  return findInPath(
    [
      'google-chrome',
      'google-chrome-stable',
      'chromium',
      'chromium-browser',
      'microsoft-edge',
      'microsoft-edge-stable',
    ],
    env
  );
}

/**
 * Determine whether browser tests should skip when no browser binary is installed.
 * Returns `null` when a browser is available or when `E2E_REQUIRE_BROWSER=1` (so tests fail loudly).
 */
export function getBrowserSkipReason(options = {}) {
  const env = options.env || process.env;
  if (findBrowserBinary(options)) return null;
  if (env.E2E_REQUIRE_BROWSER === '1') return null;
  return 'No local Chrome/Chromium/Edge binary found (set CHROME_PATH or install Chrome; set E2E_REQUIRE_BROWSER=1 to require a browser)';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readDevToolsActivePort(userDataDir) {
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  try {
    if (!fs.existsSync(portFile)) return null;
    const lines = fs
      .readFileSync(portFile, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length >= 2 && /^\d+$/.test(lines[0])) {
      const port = Number(lines[0]);
      const wsPath = lines[1].startsWith('/') ? lines[1] : `/${lines[1]}`;
      return { host: '127.0.0.1', port, browserWsUrl: `ws://127.0.0.1:${port}${wsPath}` };
    }
  } catch {
    // Ignore partial write while Chrome is starting up
  }
  return null;
}

async function waitForDevToolsEndpoint(child, userDataDir, getStderr, timeoutMs) {
  const parseStderr = () => {
    const match = /DevTools listening on (ws:\/\/(\[[^\]]+\]|[^/\s:]+):(\d+)\/\S+)/i.exec(
      getStderr()
    );
    if (match) {
      return {
        browserWsUrl: match[1],
        host: match[2],
        port: Number(match[3]),
      };
    }
    return null;
  };

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const fromStderr = parseStderr();
    if (fromStderr) return fromStderr;
    const fromFile = readDevToolsActivePort(userDataDir);
    if (fromFile) return fromFile;
    if (child.exitCode !== null) {
      throw new Error(
        `Headless browser exited prematurely (code=${child.exitCode}) before DevTools opened.\nstderr:\n${getStderr()}`
      );
    }
    await sleep(40);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for headless browser DevTools endpoint.\nstderr:\n${getStderr()}`
  );
}

async function resolvePageTargetWsUrl(host, port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const baseHttpUrl = `http://${host}:${port}`;
  let createdNew = false;

  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseHttpUrl}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = Array.isArray(targets)
          ? targets.find((t) => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string')
          : null;
        if (page) {
          return page.webSocketDebuggerUrl;
        }
        if (!createdNew) {
          createdNew = true;
          try {
            const createRes = await fetch(`${baseHttpUrl}/json/new?about:blank`, {
              method: 'PUT',
            });
            if (createRes.ok) {
              const target = await createRes.json();
              if (target && typeof target.webSocketDebuggerUrl === 'string') {
                return target.webSocketDebuggerUrl;
              }
            }
          } catch {
            // Fall through to retry /json/list
          }
        }
      }
    } catch {
      // DevTools HTTP listener still warming up
    }
    await sleep(50);
  }

  throw new Error(`Timed out after ${timeoutMs}ms waiting for a CDP page target on ${baseHttpUrl}`);
}

function openWebSocket(wsUrl, timeoutMs) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error(`Timed out after ${timeoutMs}ms opening CDP WebSocket: ${wsUrl}`));
    }, timeoutMs);

    ws.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ws);
    });

    ws.addEventListener('error', (evt) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const msg = evt && evt.message ? evt.message : 'WebSocket connection failed';
      reject(new Error(`CDP WebSocket error (${wsUrl}): ${msg}`));
    });
  });
}

function formatRemoteObject(arg) {
  if (!arg || typeof arg !== 'object') return String(arg);
  if (typeof arg.description === 'string' && arg.description.length > 0) return arg.description;
  if ('value' in arg) {
    return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
  }
  return arg.type || 'unknown';
}

function buildEvalExpression(fnExpr) {
  const source = typeof fnExpr === 'function' ? fnExpr.toString() : String(fnExpr);
  return `(async () => { const __val = (${source}); return typeof __val === 'function' ? await __val() : await __val; })()`;
}

function terminateBrowserProcess(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
    } catch {
      // Process may already have exited
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Ignore if already dead
  }
}

async function waitForExit(child, timeoutMs) {
  if (!child || child.exitCode !== null) return true;
  return new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    child.once('exit', onExit);
  });
}

/**
 * Launch a real headless Chrome/Chromium/Edge browser with an isolated temp `--user-data-dir`
 * and an ephemeral `--remote-debugging-port=0`, returning a minimal zero-dependency CDP client.
 *
 * When no browser binary is found:
 * - Throws `BrowserUnavailableError` if `process.env.E2E_REQUIRE_BROWSER === '1'`.
 * - Otherwise, calls `testContext.skip(reason)` and returns `null` when `testContext` is provided,
 *   or throws `BrowserUnavailableError` if no `testContext` was supplied.
 *
 * @param {{
 *   testContext?: { skip: (message?: string) => void },
 *   width?: number,
 *   height?: number,
 *   launchTimeoutMs?: number,
 *   binaryPath?: string,
 * }} [options]
 */
export async function launchBrowser({
  testContext = null,
  width = 1280,
  height = 900,
  launchTimeoutMs = 30_000,
  binaryPath = null,
} = {}) {
  const binary = binaryPath || findBrowserBinary();
  if (!binary) {
    const requireBrowser = process.env.E2E_REQUIRE_BROWSER === '1';
    const message =
      'No Chrome, Chromium, or Edge binary found. Install Google Chrome/Chromium/Edge or set CHROME_PATH.';
    if (requireBrowser) {
      throw new BrowserUnavailableError(`${message} (E2E_REQUIRE_BROWSER=1)`);
    }
    if (testContext && typeof testContext.skip === 'function') {
      testContext.skip(`${message} (set E2E_REQUIRE_BROWSER=1 to fail instead of skip)`);
      return null;
    }
    throw new BrowserUnavailableError(message);
  }

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cdp-'));
  const chromeArgs = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    `--window-size=${width},${height}`,
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];

  const child = spawn(binary, chromeArgs, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });

  const stderrChunks = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrChunks.push(chunk);
  });
  const getStderr = () => stderrChunks.join('');

  let ws = null;
  let closed = false;

  async function cleanupOnError() {
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    terminateBrowserProcess(child);
    await waitForExit(child, 2000);
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
    } catch {
      // ignore cleanup failure on error path
    }
  }

  try {
    const { host, port } = await waitForDevToolsEndpoint(
      child,
      userDataDir,
      getStderr,
      launchTimeoutMs
    );
    const pageWsUrl = await resolvePageTargetWsUrl(host, port, launchTimeoutMs);
    ws = await openWebSocket(pageWsUrl, launchTimeoutMs);

    let nextId = 1;
    const pending = new Map();
    const eventListeners = new Map();

    const consoleErrors = [];
    const pageErrors = [];
    const httpErrors = [];
    const requestUrls = new Map();

    function onEvent(method, handler) {
      let set = eventListeners.get(method);
      if (!set) {
        set = new Set();
        eventListeners.set(method, set);
      }
      set.add(handler);
      return () => set.delete(handler);
    }

    ws.addEventListener('message', (evt) => {
      let msg;
      try {
        msg = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data));
      } catch {
        return;
      }

      if (msg.id !== undefined) {
        const entry = pending.get(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          pending.delete(msg.id);
          if (msg.error) {
            entry.reject(
              new Error(`CDP ${entry.method} error (${msg.error.code}): ${msg.error.message}`)
            );
          } else {
            entry.resolve(msg.result);
          }
        }
        return;
      }

      if (msg.method) {
        const listeners = eventListeners.get(msg.method);
        if (listeners) {
          for (const listener of [...listeners]) {
            listener(msg.params || {});
          }
        }
      }
    });

    ws.addEventListener('close', () => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`CDP WebSocket closed while waiting for ${entry.method}`));
      }
      pending.clear();
    });

    function send(method, params = {}, timeoutMs = 15_000) {
      if (closed || !ws || ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error(`Cannot send CDP ${method}: connection is not open`));
      }
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP command ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, { method, resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });
    }

    onEvent('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error' || params.type === 'assert') {
        const text = Array.isArray(params.args)
          ? params.args.map(formatRemoteObject).join(' ')
          : '';
        consoleErrors.push({
          source: 'console',
          type: params.type,
          text,
          timestamp: params.timestamp ?? Date.now(),
        });
      }
    });

    onEvent('Log.entryAdded', (params) => {
      const entry = params.entry;
      if (entry && entry.level === 'error') {
        consoleErrors.push({
          source: entry.source || 'log',
          type: 'error',
          text: entry.text || '',
          url: entry.url || null,
          timestamp: entry.timestamp ?? Date.now(),
        });
      }
    });

    onEvent('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails || {};
      const text =
        details.exception?.description ||
        details.exception?.value ||
        details.text ||
        'Uncaught page exception';
      pageErrors.push({
        text: String(text),
        url: details.url || null,
        lineNumber: details.lineNumber ?? null,
        columnNumber: details.columnNumber ?? null,
      });
    });

    onEvent('Network.requestWillBeSent', (params) => {
      if (params.requestId && params.request?.url) {
        requestUrls.set(params.requestId, params.request.url);
      }
    });

    onEvent('Network.responseReceived', (params) => {
      const resp = params.response;
      if (resp && typeof resp.status === 'number' && resp.status >= 400) {
        httpErrors.push({
          url: resp.url || requestUrls.get(params.requestId) || '',
          status: resp.status,
          statusText: resp.statusText || '',
          resourceType: params.type || '',
          errorText: null,
        });
      }
    });

    onEvent('Network.loadingFailed', (params) => {
      if (params.canceled) return;
      httpErrors.push({
        url: requestUrls.get(params.requestId) || params.requestId || '',
        status: 0,
        statusText: '',
        resourceType: params.type || '',
        errorText: params.errorText || 'Network loading failed',
      });
    });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Network.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    async function evaluate(fnExpr, { awaitPromise = true, timeoutMs = 10_000 } = {}) {
      const expression = buildEvalExpression(fnExpr);
      const res = await send(
        'Runtime.evaluate',
        {
          expression,
          returnByValue: true,
          awaitPromise,
        },
        timeoutMs
      );
      if (res?.exceptionDetails) {
        const desc =
          res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'Evaluation failed';
        throw new Error(`Page evaluate error: ${desc}`);
      }
      return res?.result?.value;
    }

    async function waitFor(fnExpr, timeoutMs = 10_000, pollIntervalMs = 50) {
      const deadline = Date.now() + timeoutMs;
      let lastError = null;
      while (Date.now() < deadline) {
        try {
          const val = await evaluate(fnExpr, { timeoutMs: Math.min(timeoutMs, 5000) });
          if (val) return val;
          lastError = null;
        } catch (err) {
          lastError = err;
        }
        await sleep(pollIntervalMs);
      }
      const exprText = String(fnExpr).replace(/\s+/g, ' ').slice(0, 140);
      throw new Error(
        `waitFor timed out after ${timeoutMs}ms for (${exprText})${lastError ? `; last error: ${lastError.message}` : ''}`
      );
    }

    async function navigate(url, { timeoutMs = 15_000 } = {}) {
      let loadResolve;
      const loadPromise = new Promise((resolve) => {
        loadResolve = resolve;
      });
      const offLoad = onEvent('Page.loadEventFired', () => loadResolve());

      try {
        const navRes = await send('Page.navigate', { url }, timeoutMs);
        if (navRes?.errorText) {
          throw new Error(`Navigation to ${url} failed: ${navRes.errorText}`);
        }
        await Promise.race([
          loadPromise,
          sleep(timeoutMs).then(() => {
            throw new Error(`Timed out after ${timeoutMs}ms waiting for Page.loadEventFired (${url})`);
          }),
        ]);
        await waitFor(() => document.readyState === 'complete', Math.min(timeoutMs, 5000));
      } finally {
        offLoad();
      }
    }

    async function click(selector, { timeoutMs = 10_000 } = {}) {
      const selectorJson = JSON.stringify(selector);
      const box = await waitFor(
        `async () => {
          const el = document.querySelector(${selectorJson});
          if (!el) return null;
          if (typeof el.scrollIntoView === 'function') {
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          }
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return null;
          return {
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
            width: rect.width,
            height: rect.height,
          };
        }`,
        timeoutMs
      );

      const x = Math.round(box.x);
      const y = Math.round(box.y);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        clickCount: 1,
      });
      await send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        clickCount: 1,
      });
    }

    async function setViewport(nextWidth, nextHeight, { mobile = false, deviceScaleFactor = 1 } = {}) {
      await send('Emulation.setDeviceMetricsOverride', {
        width: nextWidth,
        height: nextHeight,
        deviceScaleFactor,
        mobile,
      });
      // Ensure window resize listeners observe the updated viewport dimensions immediately.
      await evaluate(() => {
        window.dispatchEvent(new Event('resize'));
        return { innerWidth: window.innerWidth, innerHeight: window.innerHeight };
      });
    }

    function getErrors() {
      return {
        consoleErrors: [...consoleErrors],
        pageErrors: [...pageErrors],
        httpErrors: [...httpErrors],
      };
    }

    async function close() {
      if (closed) return;
      try {
        if (ws && ws.readyState === WebSocket.OPEN) {
          try {
            await Promise.race([
              send('Browser.close', {}, 800).catch(() => {}),
              sleep(800),
            ]);
          } catch {
            // ignore
          }
          closed = true;
          ws.close();
        } else {
          closed = true;
        }
      } catch {
        closed = true;
      }

      const exitedGracefully = await waitForExit(child, 1200);
      if (!exitedGracefully) {
        terminateBrowserProcess(child);
        await waitForExit(child, 3000);
      }

      try {
        fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
      } catch {
        // Best-effort cleanup if OS holds a transient lock
      }
    }

    return {
      binary,
      userDataDir,
      send,
      navigate,
      waitFor,
      click,
      evaluate,
      setViewport,
      getErrors,
      close,
    };
  } catch (err) {
    await cleanupOnError();
    throw err;
  }
}
