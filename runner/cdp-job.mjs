// kitt browser lane — one Windows job carries a queue of tasks, each task gets its
// own browser process, its own profile directory and its own downloads directory.
//
// No npm dependencies: Node 22's built-in WebSocket + fetch, the browser already on
// the runner image.
//
// Input : env JOB = {
//   "tasks": [{"id":"t1","url":..., "steps":[...], "prompt":...}, ...],
//   "concurrency": 4,
//   "deadlineMs": 600000
// }
// (a single {"url":...,"steps":[...]} is read as one task with id "t1")
//
// Output: out/summary.json, out/tasks/<id>/{result.json,screenshots,data,downloads}
// Isolation: every task gets a fresh profile that is deleted when the task ends, so
// no profile is ever reused, for this customer or any other.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';

const OUT = process.env.OUT_DIR || 'out';
const TASKS_DIR = path.join(OUT, 'tasks');
const PROFILES = path.join(OUT, 'profiles');
fs.mkdirSync(TASKS_DIR, { recursive: true });
fs.mkdirSync(PROFILES, { recursive: true });

const t0 = Date.now();
const logLines = [];
function log(...args) {
  const line = `[${((Date.now() - t0) / 1000).toFixed(1)}s] ` + args.join(' ');
  console.log(line);
  logLines.push(line);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- job input

let raw = {};
try {
  const fileArg = process.argv.indexOf('--job-file');
  if (fileArg > -1 && process.argv[fileArg + 1]) {
    raw = JSON.parse(fs.readFileSync(process.argv[fileArg + 1], 'utf8'));
  } else {
    raw = JSON.parse(process.env.JOB || '{}');
  }
} catch {
  raw = {};
}

let tasks = Array.isArray(raw.tasks) && raw.tasks.length ? raw.tasks.slice() : null;
if (!tasks) {
  if (raw.url || raw.steps) tasks = [{ id: 't1', url: raw.url, steps: raw.steps, prompt: raw.prompt }];
}
if (!tasks || !tasks.length) {
  console.error('JOB must carry tasks[], or a url/steps pair');
  process.exit(2);
}
tasks = tasks.map((t, i) => ({ ...t, id: String(t.id || `t${i + 1}`) }));

const CONCURRENCY = Math.max(1, Math.min(Number(raw.concurrency || 4), 8));
const DEADLINE_MS = Math.max(60000, Math.min(Number(raw.deadlineMs || 600000), 780000));
const RESERVE_MS = 45000; // keep room to close browsers and upload artifacts

log(`queue: ${tasks.length} task(s), concurrency ${CONCURRENCY}, cap ${Math.round(DEADLINE_MS / 1000)}s`);

// ---------------------------------------------------------------- CDP client

class Conn {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    ws.addEventListener('message', async (ev) => {
      let data = ev.data;
      if (typeof data !== 'string') {
        try {
          data = typeof data.text === 'function' ? await data.text() : Buffer.from(data).toString('utf8');
        } catch {
          return;
        }
      }
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const l of this.listeners) {
          try {
            l(msg);
          } catch {}
        }
      }
    });
  }
  opened() {
    if (this.ws.readyState === 1) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('websocket error')), { once: true });
    });
  }
  send(method, params = {}, sessionId, timeoutMs = 60000) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }
  once(method, { predicate = () => true, timeoutMs = 30000, sessionId } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(h);
        reject(new Error(`event timeout: ${method}`));
      }, timeoutMs);
      const h = (msg) => {
        if (msg.method !== method) return;
        if (sessionId && msg.sessionId !== sessionId) return;
        if (!predicate(msg)) return;
        clearTimeout(timer);
        this.listeners.delete(h);
        resolve(msg);
      };
      this.listeners.add(h);
    });
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

// ------------------------------------------------------------ browser launch

function browserCandidates() {
  const pf = process.env.ProgramFiles || 'C:/Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)';
  const local = process.env.LOCALAPPDATA || '';
  return [
    process.env.CHROME_PATH,
    path.join(pf, 'Google/Chrome/Application/chrome.exe'),
    path.join(pf86, 'Google/Chrome/Application/chrome.exe'),
    local ? path.join(local, 'Google/Chrome/Application/chrome.exe') : null,
    path.join(pf86, 'Microsoft/Edge/Application/msedge.exe'),
    path.join(pf, 'Microsoft/Edge/Application/msedge.exe'),
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
}

let BROWSER_PATH = null;
function findBrowser() {
  if (BROWSER_PATH) return BROWSER_PATH;
  for (const c of browserCandidates()) {
    try {
      if (fs.existsSync(c)) {
        BROWSER_PATH = c;
        return c;
      }
    } catch {}
  }
  for (const name of ['chrome', 'msedge', 'google-chrome', 'chromium']) {
    try {
      const cmd = process.platform === 'win32' ? 'where' : 'which';
      const out = execFileSync(cmd, [name], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
      if (out && fs.existsSync(out)) {
        BROWSER_PATH = out;
        return out;
      }
    } catch {}
  }
  throw new Error('no Chrome or Edge binary found on this runner');
}

async function launchBrowser(port, profileDir) {
  const exe = findBrowser();
  const args = [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-features=Translate,MediaRouter,OptimizationHints,CalculateNativeWinOcclusion',
    '--window-size=1366,900',
    'about:blank',
  ];
  const proc = spawn(exe, args, { stdio: 'ignore', windowsHide: true });
  proc.on('error', (e) => log('browser spawn error: ' + e.message));

  const deadline = Date.now() + 60000;
  let version = null;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) {
        version = await r.json();
        break;
      }
    } catch {}
    await sleep(400);
  }
  if (!version) throw new Error('browser did not expose the DevTools endpoint');
  return { proc, version, exe };
}

function killBrowser(proc) {
  if (!proc || proc.killed) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      proc.kill('SIGKILL');
    }
  } catch {
    try {
      proc.kill();
    } catch {}
  }
}

// ------------------------------------------------------------------- helpers

const KEYMAP = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9, text: '\t' },
  Escape: { key: 'Escape', code: 'Escape', vk: 27, text: '' },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8, text: '' },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40, text: '' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38, text: '' },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34, text: '' },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
};

const TEXT_SEARCH = `
  (() => {
    const t = TEXT.toLowerCase();
    const nodes = Array.from(document.querySelectorAll(
      'a,button,input[type=submit],input[type=button],[role=button],[role=link],[role=tab],label,li,td,span,div,p,h1,h2,h3'
    ));
    const hits = nodes.filter((e) => {
      const s = (e.innerText || e.value || '').trim().toLowerCase();
      return s && s.includes(t);
    });
    if (!hits.length) return null;
    hits.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return ra.width * ra.height - rb.width * rb.height;
    });
    const el = hits[0];
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, tag: el.tagName };
  })()
`;

function safeName(name, fallback) {
  return String(name || fallback).replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 60);
}

// ------------------------------------------------------------------ one task

async function runTask(task, index, deadlineAt) {
  const taskId = safeName(task.id, `t${index + 1}`);
  const dir = path.join(TASKS_DIR, taskId);
  const SHOTS = path.join(dir, 'screenshots');
  const DATA = path.join(dir, 'data');
  const DL = path.join(dir, 'downloads');
  for (const d of [dir, SHOTS, DATA, DL]) fs.mkdirSync(d, { recursive: true });

  // a fresh profile for this task and only this task, unless the caller restored one
  const inherited = process.env.CHROME_PROFILE;
  const profileDir = inherited && fs.existsSync(inherited)
    ? inherited
    : path.join(PROFILES, `${taskId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(profileDir, { recursive: true });

  const started = Date.now();
  const port = 9400 + (index % 40);
  let proc = null;
  let conn = null;
  const stepsReport = [];
  let consoleLines = [];

  const result = { id: taskId, ok: false, profile: 'deleted', startedAt: new Date().toISOString() };

  try {
    const { proc: p, version } = await launchBrowser(port, profileDir);
    proc = p;
    result.browser = version.Browser;

    conn = new Conn(new WebSocket(version.webSocketDebuggerUrl));
    await conn.opened();
    const { targetId } = await conn.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: S } = await conn.send('Target.attachToTarget', { targetId, flatten: true });

    await conn.send('Page.enable', {}, S);
    await conn.send('Runtime.enable', {}, S);
    await conn.send('Log.enable', {}, S).catch(() => {});

    const vp = task.viewport || raw.viewport || { width: 1366, height: 900 };
    await conn.send(
      'Emulation.setDeviceMetricsOverride',
      { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: false },
      S
    );
    await conn
      .send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: path.resolve(DL), eventsEnabled: true })
      .catch(async () => {
        await conn
          .send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: path.resolve(DL) }, S)
          .catch(() => {});
      });

    conn.listeners.add((msg) => {
      if (msg.method === 'Runtime.consoleAPICalled') {
        const args = (msg.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
        consoleLines.push(`[console.${msg.params.type}] ${args}`);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails || {};
        consoleLines.push(`[exception] ${d.text || ''} ${d.exception?.description || ''}`.trim());
      }
    });

    const evaluate = async (expression, { awaitPromise = false } = {}) => {
      const r = await conn.send(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise, userGesture: true },
        S
      );
      if (r.exceptionDetails) {
        throw new Error('page script error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
      }
      return r.result?.value;
    };

    const waitForExpression = async (expression, timeoutMs) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        try {
          const v = await evaluate(expression);
          if (v) return v;
        } catch {}
        await sleep(300);
      }
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    };

    const navigate = async (url, waitUntil = 'load', timeoutMs = 45000) => {
      const nav = conn.once('Page.frameNavigated', {
        predicate: (m) => !m.params.frame.parentId,
        timeoutMs,
        sessionId: S,
      });
      await conn.send('Page.navigate', { url }, S);
      await nav.catch(() => {});
      if (waitUntil === 'load') {
        await conn.once('Page.loadEventFired', { timeoutMs: Math.min(timeoutMs, 20000), sessionId: S }).catch(() => {});
      }
      await sleep(400);
      return evaluate('location.href');
    };

    const locate = async (step) => {
      let expr;
      if (step.selector) {
        expr = `
          (() => {
            const el = document.querySelector(${JSON.stringify(step.selector)});
            if (!el) return null;
            el.scrollIntoView({ block: 'center', inline: 'center' });
            const r = el.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, tag: el.tagName };
          })()`;
      } else if (step.text) {
        expr = `(() => { const TEXT = ${JSON.stringify(step.text)}; return ${TEXT_SEARCH}; })()`;
      } else {
        throw new Error('step needs selector or text');
      }
      const box = await evaluate(expr);
      if (!box) throw new Error(`element not found: ${step.selector || 'text=' + step.text}`);
      return box;
    };

    const mouseClick = async (x, y) => {
      const base = { x, y, button: 'left', clickCount: 1, buttons: 1 };
      await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }, S);
      await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base }, S);
      await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, buttons: 0 }, S);
    };

    const pressKey = async (name) => {
      const k = KEYMAP[name] || { key: name, code: name, vk: 0, text: '' };
      const common = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
      await conn.send('Input.dispatchKeyEvent', { type: 'keyDown', ...common, text: k.text || undefined }, S);
      if (k.text) await conn.send('Input.dispatchKeyEvent', { type: 'char', ...common, text: k.text }, S);
      await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common }, S);
    };

    const takeScreenshot = async (name, fullPage) => {
      const safe = safeName(name, `shot-${Date.now()}`);
      let params = { format: 'png' };
      if (fullPage) {
        const metrics = await conn.send('Page.getLayoutMetrics', {}, S);
        const size = metrics.cssContentSize || metrics.contentSize;
        const height = Math.min(Math.ceil(size.height), 8000);
        const width = Math.min(Math.ceil(size.width), 2000);
        params = { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } };
      }
      const shot = await conn.send('Page.captureScreenshot', params, S);
      const file = path.join(SHOTS, `${safe}.png`);
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      return `${safe}.png`;
    };

    const runJs = async (js) => evaluate(`(async () => { ${js} })()`, { awaitPromise: true });

    const waitForDownload = async (timeoutMs = 90000) => {
      const end = Date.now() + timeoutMs;
      let stable = 0;
      let lastSize = -1;
      while (Date.now() < end) {
        const files = fs.readdirSync(DL).filter((f) => !f.endsWith('.crdownload'));
        const partial = fs.readdirSync(DL).some((f) => f.endsWith('.crdownload'));
        const size = files.reduce((a, f) => a + fs.statSync(path.join(DL, f)).size, 0);
        if (files.length && !partial && size === lastSize && size > 0) {
          stable += 1;
          if (stable >= 2) return files;
        } else {
          stable = 0;
        }
        lastSize = size;
        await sleep(700);
      }
      const files = fs.readdirSync(DL);
      if (files.length) return files;
      throw new Error('download did not produce a file');
    };

    const plan =
      Array.isArray(task.steps) && task.steps.length
        ? task.steps
        : [
            { op: 'goto', url: task.url },
            { op: 'screenshot', name: 'page', fullPage: true },
            {
              op: 'extract',
              name: 'page-text',
              js: 'return {url: location.href, title: document.title, text: (document.body && document.body.innerText || "").slice(0, 20000)};',
            },
          ];

    for (let i = 0; i < plan.length; i++) {
      const step = plan[i];
      const stepStart = Date.now();
      const label = `${i + 1}. ${step.op}${step.name ? ' ' + step.name : ''}`;
      switch (step.op) {
        case 'goto':
          await navigate(step.url || task.url, step.waitUntil || 'load', step.timeoutMs || 45000);
          break;
        case 'waitFor':
          await waitForExpression(
            step.js
              ? `(async () => { ${step.js} })()`
              : step.selector
              ? `!!document.querySelector(${JSON.stringify(step.selector)})`
              : `document.body && document.body.innerText.toLowerCase().includes(${JSON.stringify((step.text || '').toLowerCase())})`,
            step.timeoutMs || 20000
          );
          break;
        case 'click': {
          const box = await locate(step);
          await mouseClick(box.x, box.y);
          if (step.waitForNavigation) {
            await conn
              .once('Page.frameNavigated', { predicate: (m) => !m.params.frame.parentId, timeoutMs: 30000, sessionId: S })
              .catch(() => {});
          }
          break;
        }
        case 'type': {
          if (step.selector || step.text) {
            const box = await locate(step);
            await mouseClick(box.x, box.y);
          }
          if (step.clear) {
            await evaluate(
              `(() => { const el = document.activeElement; if (el && 'value' in el) { el.value=''; el.dispatchEvent(new Event('input',{bubbles:true})); } })()`
            );
          }
          if (step.mode === 'keys') {
            for (const ch of step.value || '') {
              await conn.send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch }, S);
              await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch }, S);
            }
          } else {
            await conn.send('Input.insertText', { text: step.value || '' }, S);
          }
          if (step.submit) {
            await pressKey('Enter');
            await conn
              .once('Page.frameNavigated', { predicate: (m) => !m.params.frame.parentId, timeoutMs: 30000, sessionId: S })
              .catch(() => {});
          }
          break;
        }
        case 'press':
          await pressKey(step.key || 'Enter');
          break;
        case 'sleep':
          await sleep(step.ms || 1000);
          break;
        case 'scroll':
          await evaluate(`window.scrollBy(${step.x || 0}, ${step.y || 0})`);
          await sleep(400);
          break;
        case 'screenshot':
          await takeScreenshot(step.name, step.fullPage !== false);
          break;
        case 'extract': {
          const safe = safeName(step.name, `data-${i + 1}`);
          const value = await runJs(step.js || 'return null;');
          fs.writeFileSync(path.join(DATA, `${safe}.json`), JSON.stringify(value, null, 2));
          break;
        }
        case 'download': {
          const box = await locate(step);
          await mouseClick(box.x, box.y);
          await waitForDownload(step.timeoutMs || 90000);
          break;
        }
        case 'upload': {
          const doc = await conn.send('DOM.getDocument', {}, S);
          const node = await conn.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: step.selector }, S);
          if (!node.nodeId) throw new Error('file input not found: ' + step.selector);
          await conn.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [path.resolve(step.file)] }, S);
          break;
        }
        default:
          throw new Error(`unknown op: ${step.op}`);
      }
      stepsReport.push({ step: label, ok: true, ms: Date.now() - stepStart });
    }

    result.ok = true;
    result.finalUrl = await evaluate('location.href').catch(() => '');
    result.title = await evaluate('document.title').catch(() => '');
  } catch (e) {
    result.ok = false;
    result.error = String((e && e.message) || e).slice(0, 300);
    stepsReport.push({ step: 'failed', ok: false, error: result.error });
  } finally {
    try {
      if (conn) conn.close();
    } catch {}
    killBrowser(proc);
    await sleep(300);
    // hard isolation: this task's profile never survives the task, unless it was restored on purpose
    if (inherited && fs.existsSync(inherited)) {
      result.profile = 'kept';
    } else {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
        result.profile = fs.existsSync(profileDir) ? 'left-behind' : 'deleted';
      } catch {
        result.profile = 'delete-failed';
      }
    }
    result.steps = stepsReport;
    result.wallMs = Date.now() - started;
    result.screenshots = fs.existsSync(SHOTS) ? fs.readdirSync(SHOTS) : [];
    result.dataFiles = fs.existsSync(DATA) ? fs.readdirSync(DATA) : [];
    result.downloads = fs.existsSync(DL) ? fs.readdirSync(DL) : [];
    fs.writeFileSync(path.join(dir, 'console.log'), consoleLines.join('\n'));
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2));
    log(`task ${taskId}: ${result.ok ? 'ok' : 'failed'} in ${result.wallMs}ms${result.error ? ' — ' + result.error : ''} (profile ${result.profile})`);
  }
  return result;
}

// --------------------------------------------------------------------- main

async function main() {
  const deadlineAt = t0 + DEADLINE_MS - RESERVE_MS;
  const results = [];
  const queue = tasks.slice();
  let running = 0;
  let peak = 0;

  const summary = {
    concurrency: CONCURRENCY,
    taskCount: tasks.length,
    deadlineMs: DEADLINE_MS,
    browser: null,
    tasks: results,
    ok: false,
  };

  await new Promise((resolve) => {
    const pump = () => {
      if (!queue.length && running === 0) return resolve();
      while (queue.length && running < CONCURRENCY) {
        if (Date.now() > deadlineAt) {
          while (queue.length) {
            const t = queue.shift();
            results.push({ id: t.id, ok: false, skipped: 'time_cap', wallMs: 0 });
            log(`task ${t.id}: skipped, time cap reached`);
          }
          break;
        }
        const task = queue.shift();
        running += 1;
        peak = Math.max(peak, running);
        runTask(task, results.length, deadlineAt)
          .then((r) => results.push(r))
          .catch((e) => results.push({ id: task.id, ok: false, error: String((e && e.message) || e) }))
          .finally(() => {
            running -= 1;
            pump();
          });
      }
    };
    pump();
  });

  // nothing should be left running or left on disk
  try {
    for (const d of fs.readdirSync(PROFILES)) fs.rmSync(path.join(PROFILES, d), { recursive: true, force: true });
    fs.rmSync(PROFILES, { recursive: true, force: true });
  } catch {}

  const first = results.find((r) => r.browser) || {};
  summary.browser = first.browser || null;
  summary.peakConcurrency = peak;
  summary.ok = results.length > 0 && results.every((r) => r.ok);
  summary.totalMs = Date.now() - t0;
  summary.finishedAt = new Date().toISOString();
  summary.wallMsByTask = Object.fromEntries(results.map((r) => [r.id, r.wallMs ?? null]));
  summary.slowestMs = Math.max(...results.map((r) => r.wallMs || 0));

  // keep the single-task shape the dispatcher and clients already read
  if (results.length === 1) {
    const only = results[0];
    fs.writeFileSync(
      path.join(OUT, 'result.json'),
      JSON.stringify(
        { ok: only.ok, finalUrl: only.finalUrl, title: only.title, steps: only.steps, totalMs: only.wallMs, browser: only.browser, error: only.error },
        null,
        2
      )
    );
  }
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
  log(`done: ${results.filter((r) => r.ok).length}/${results.length} ok, peak ${peak}, slowest ${summary.slowestMs}ms, total ${summary.totalMs}ms`);

  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [
      '### kitt browser lane',
      '',
      `- tasks: ${results.length} (concurrency ${CONCURRENCY}, peak ${peak})`,
      `- slowest task: ${(summary.slowestMs / 1000).toFixed(1)}s`,
      `- total: ${(summary.totalMs / 1000).toFixed(1)}s`,
      `- browser: ${summary.browser || 'n/a'}`,
      '',
      '| task | ok | wall | profile |',
      '| --- | --- | --- | --- |',
      ...results.map((r) => `| ${r.id} | ${r.ok ? 'yes' : 'no'} | ${((r.wallMs || 0) / 1000).toFixed(1)}s | ${r.profile || 'n/a'} |`),
      '',
    ].join('\n');
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  }

  if (!summary.ok) process.exitCode = 1;
}

main().catch((e) => {
  log('FATAL: ' + (e && e.message ? e.message : String(e)));
  fs.writeFileSync(
    path.join(OUT, 'summary.json'),
    JSON.stringify({ ok: false, error: (e && e.message) || String(e), log: logLines, totalMs: Date.now() - t0 }, null, 2)
  );
  process.exitCode = 1;
});
