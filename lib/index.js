// dsh-desktop-sidecar — 原生 Windows 桌面控制工具（窗口枚举 / 截图 / OCR / 点击 / 输入 / 按键）
//
// 设计原则（都是踩坑换来的）：
//  - 截图走 in-process GDI BitBlt（8ms），不用驱动截图（会返回旧帧），也不起子进程
//  - 点击前必须先把窗口带到前台：发一次裸 ALT 解锁 Windows 前台锁，再 SetForegroundWindow
//  - 点击后必须用截图比对验证，没变化就重点一次，仍无变化就如实返回失败
//  - 文字输入走剪贴板 + 真实 Ctrl+V，绕开中文 IME
//  - OCR 复用 Windows.Media.Ocr（PowerShell 脚本，短生命周期，不阻塞 spawn）
import { writeFileSync, mkdirSync, readdirSync, statSync, unlinkSync, existsSync, readFileSync } from 'node:fs';
import { spawn as spawnProcess, execSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, isAbsolute, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as win32 from './win32.mjs';
import { grabPng, grabScreen, grabWindowPng, downscale as downscaleImg } from './capture.mjs';
import { decodePng, crop, encodePng } from './png.mjs';
import { ocrBuffer, findLine, sweepOcrTemps } from './ocr.mjs';
import { uiaTree, uiaAct, findControl, uiaText, uiaSetValue, focusInfo, uiaParseCheck, uiaHealth, uiaPoint, uiaPage } from './uia.mjs';
import { resolveAppTarget } from './apps.mjs';
import { waitUserIdle, markOwnInput, userActive, idleMs } from './idle.mjs';
import { normLabel, matchLabel, rowsFromLines, interpolateRow } from './pick.mjs';
import { classifyHit, worthRetry } from './hit.mjs';
import { ensureSteerFile, readSteer, pollSteer, clearSteer, openSteer, steerPath, writeSteer, recordConsumed, readConsumed } from './steer.mjs';
import { parseKeyChord } from './keys.mjs';
import { courseTick } from './course.mjs';
import { initDpi, dpiForWindow, virtualScreen, monitors } from './dpi.mjs';
import { powershellPath, powershellVersion } from './ps.mjs';
import { webBrowser, _resetWeb, assertWebUrl } from './web.mjs';
import { drawRuler } from './ruler.mjs';
import { annotate } from './marks.mjs';
import { runSequence } from './sequence.mjs';
import { pulse, settle, hideNow, consumeEsc, escPending, activeInfo as activityInfo, markWork, beginWork, endWork, beginCall, endCall } from './activity.mjs';
import { panelDecision, PANEL_DEFAULTS } from './panel.mjs';
import { explain as explainFailure, shortNotice } from './humanize.mjs';
import { screenDigest, verdict, poorTree, DIGEST_TTL } from './screen.mjs';
import { envProfile, tuning, learn, channelFor, learnedChannels } from './env.mjs';
import { logTool } from './activity.mjs';
import { refusalFor, secureDesktop } from './guard.mjs';
import { readLog, clearLog, logStatus } from './actions-log.mjs';

export const inject = ['tools', 'attachments'];

// 启动外部程序的唯一入口：兜住 ENOENT/EACCES，别让宿主进程因为一个错误路径就崩掉
const spawnSafe = (cmd, argv, opts) => {
  const c = spawnProcess(cmd, argv, opts);
  c.on('error', () => {});
  c.unref();
  return c;
};
export const name = 'dsh-desktop-sidecar';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


/** 截图临时目录：启动清理 1 小时前的旧文件，避免长期占盘 */
const SHOT_DIR = join(tmpdir(), 'dsh-sidecar');
try {
  mkdirSync(SHOT_DIR, { recursive: true });
  const now = Date.now();
  for (const f of readdirSync(SHOT_DIR)) {
    const p = join(SHOT_DIR, f);
    try { if (now - statSync(p).mtimeMs > 3600_000) unlinkSync(p); } catch {}
  }
} catch {}

/** 输出必须是 lossless JSON：BigInt/undefined 都会让宿主校验失败 */
function plain(value) {
  return JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? Number(v) : v === undefined ? null : v)));
}

/** 把作者 DSL 编译成原始 JSON Schema（宿主 register 需要的就是这个形状） */
function compileParameters(spec) {
  const properties = {};
  const required = [];
  for (const [key, prop] of Object.entries(spec)) {
    if (prop?.required === true) required.push(key);
    const node = {};
    if (typeof prop?.type === 'string') node.type = prop.type;
    if (typeof prop?.description === 'string') node.description = prop.description;
    properties[key] = node;
  }
  return { type: 'object', properties, ...(required.length > 0 ? { required } : {}) };
}

/** 会动鼠标键盘的工具，统一多出“别抢用户”的三个参数。 */
function withYieldParams(schema, isInputTool) {
  if (!isInputTool) return schema;
  schema.properties = schema.properties || {};
  schema.properties.yieldToUser = { type: 'boolean', description: 'Default true: if the user is moving the mouse or typing right now, wait for them to stop before acting. Pass false to act anyway.' };
  schema.properties.quietMs = { type: 'number', description: 'How long the user must be quiet before acting (default 1500 ms).' };
  schema.properties.maxWaitMs = { type: 'number', description: 'How long to wait for the user to stop (default 5000 ms; 0 = do not wait).' };
  return schema;
}

/** 没给 window 时用前台窗口（对新手最常用的"就操作我现在看到的"） */
// issue #5：写进「用户正在编辑的文档」是数据事故。调用方可以钉死目标窗口的身份，
// 这样即使窗口标题/句柄在这一步里变了，也不会默默写到别处去。
function assertExpected(w, expectTitle, expectPid) {
  if (expectTitle != null && String(expectTitle) !== '') {
    const want = String(expectTitle);
    if (!String(w.title || '').includes(want)) {
      throw new Error('refused: the target window is "' + (w.title || '') + '", which does not contain "' + want + '" — nothing was done');
    }
  }
  if (expectPid != null && expectPid !== '') {
    const want = Number(expectPid);
    if (!Number.isFinite(want) || w.pid !== want) {
      throw new Error('refused: the target window belongs to pid ' + w.pid + ', not ' + expectPid + ' — nothing was done');
    }
  }
}
function resolveWindowDefault(spec) {
  if (spec !== undefined && spec !== null && spec !== '') return resolveWindow(spec);
  const fg = win32.foregroundWindow();
  const ws = win32.listWindows({ scan: true });
  const w = ws.find((x) => Number(x.hwnd) === Number(fg));
  if (w) return w;
  const big = ws.filter((x) => x.visible && x.bounds.width > 400 && x.bounds.height > 300)
    .sort((a, b) => b.bounds.width * b.bounds.height - a.bounds.width * a.bounds.height)[0];
  if (big) return big;
  throw new Error('no window to operate on: pass window (hwnd or a title substring)');
}

let LAST_AMBIG = null;
// 记住“这个 hwnd 长什么样”。Windows 的句柄会变（重启/重开窗口），
// 记下来才能在句柄失效时自动找回那个窗口，而不是让调用方再猜一次。
const WIN_CACHE = new Map();
function rememberWindow(w) {
  if (!w || !w.hwnd) return w;
  WIN_CACHE.set(Number(w.hwnd), { title: String(w.title || ''), app: String(w.app || ''), at: Date.now() });
  if (WIN_CACHE.size > 300) { const first = WIN_CACHE.keys().next().value; WIN_CACHE.delete(first); }
  return w;
}
// 最近一次“按文字点到浏览器里某个位置”，留给紧接着的 desktop_type 当输入焦点用
let LAST_FIELD = null;
// 最近一次点击的落点：紧跟着的 desktop_type 用它把焦点放回同一处（浏览器里没有可读的输入框节点）
let LAST_CLICK = null;

// 中文习惯叫法和窗口真实标题经常对不上（记事本 → Notepad），按这张小表兜一下
// 启动用：中文/口语名 → 真正能 spawn 的命令。没有这张表时 `start 计算器` 会静默什么都不做。
// 有的 exe 只是启动器，真正出窗口的是另一个进程（calc.exe 起的是 CalculatorApp.exe），
// 只按 exe 名去比窗口进程会永远匹配不上。
// 键盘焦点落在这些角色上时，打字一定是发到空气里：直接拒绝，别假装成功。
// 同理 Window / Pane / Document / Custom 这类（Qt/Electron/自绘界面）必须放行——
// 微信就是整窗一个 Window，以前按“editable:false”一刀切，连字都打不进去。
const APP_HINT_KEYS = new Set(['微信', 'weixin', 'wechat', 'qq', 'tim', '钉钉', 'dingtalk', '飞书', 'feishu', '企业微信', '网易云音乐', 'steam', 'obs', 'vscode', 'code', 'word', 'excel', 'ppt', 'wps']);
const NON_TEXT_ROLES = new Set(['button', 'listitem', 'menuitem', 'checkbox', 'radiobutton', 'tabitem', 'menubar', 'toolbar', 'splitbutton', 'scrollbar']);
function focusBlocksText(fi) {
  if (!fi || fi.ok === false) return null;
  if (fi.editable === true) return null;
  const role = String(fi.role || '').trim().toLowerCase();
  if (!role) return null;
  return NON_TEXT_ROLES.has(role) ? fi : null;
}

// 点完别急着比像素：很多界面要 100~300ms 才画出来，早看就是“没变化”（假阴性）。
// 等到画面稳定再认账：稳定且变了立刻返回，比死等 430ms 更快也更准。
async function settleHash(probe, beforeHash, { quietMs = 90, timeoutMs = 560 } = {}) {
  const grab = () => hash(grabPng(probe.x, probe.y, probe.w, probe.h).png);
  const t0 = Date.now();
  let prev = grab();
  while (Date.now() - t0 < timeoutMs) {
    await sleep(quietMs);
    const cur = grab();
    if (cur === prev) {
      if (cur !== beforeHash) return cur;
      if (Date.now() - t0 > 240) return cur;
    }
    prev = cur;
  }
  return prev;
}

const APP_FOR_EXE = { 'calc.exe': 'calculator', 'notepad.exe': 'notepad', 'mspaint.exe': 'mspaint', 'write.exe': 'wordpad', 'wt.exe': 'windowsterminal', 'explorer.exe': 'explorer' };

const LAUNCH_ALIASES = {
  '记事本': 'notepad.exe', '计算器': 'calc.exe', '画图': 'mspaint.exe', '写字板': 'write.exe',
  '资源管理器': 'explorer.exe', '任务管理器': 'taskmgr.exe', '控制面板': 'control.exe',
  '终端': 'wt.exe', '命令提示符': 'cmd.exe', '注册表': 'regedit.exe', '服务': 'services.msc',
  '设备管理器': 'devmgmt.msc', '磁盘管理': 'diskmgmt.msc', '截图': 'snippingtool.exe',
  '设置': 'ms-settings:', '微信': 'WeChat.exe',
};
const WINDOW_ALIASES = [
  ['记事本', 'notepad'],
  ['计算器', 'calculator', 'calc'],
  ['画图', 'mspaint', 'paint'],
  ['资源管理器', 'explorer', '文件资源管理器'],
  ['任务管理器', 'taskmgr'],
  ['设置', 'settings'],
  ['终端', 'terminal', 'windowsterminal', 'powershell', 'cmd'],
  ['命令提示符', 'cmd', '命令提示符'],
  ['微信', 'wechat', 'weixin'],
  ['浏览器', 'msedge', 'chrome', 'firefox', 'edge'],
  ['解压', 'winrar', '7zfm', 'bandizip'],
  ['录屏', 'obs'],
];
function aliasNeedles(spec) {
  const q = String(spec).toLowerCase();
  const out = [];
  for (const row of WINDOW_ALIASES) {
    if (row.some((t) => t.toLowerCase() === q || String(spec).includes(t))) {
      for (const t of row) if (!out.includes(t.toLowerCase())) out.push(t.toLowerCase());
    }
  }
  return out.filter((x) => x !== q);
}

/** 按 hwnd / 标题子串解析目标窗口 */
function resolveWindow(spec) {
  let ws = win32.listWindows();
  // 网格扫描要 50ms 左右，只在普通枚举找不到目标时才做一次
  const rescan = () => { try { ws = win32.listWindows({ scan: true }); } catch {} };
  if (spec === undefined || spec === null || spec === '') return null;
  if (typeof spec === 'number' || /^\d+$/.test(String(spec))) {
    const h = Number(spec);
    let found = ws.find((w) => Number(w.hwnd) === h);
    if (!found) { rescan(); found = ws.find((w) => Number(w.hwnd) === h); }
    // 句柄新鲜度：Windows 会回收 hwnd。如果这个数字现在属于另一个进程，宁可报错也不能去点别人的窗口。
    if (found) {
      const memo = WIN_CACHE.get(h);
      const sameApp = memo && String(memo.app || '') && String(found.app || '') === String(memo.app || '');
      if (memo && !sameApp && memo.pid && found.pid && Number(memo.pid) !== Number(found.pid)) {
        // 句柄被系统回收、现在指向另一个程序：绝对不能点。同程序的新实例（关掉又重开）允许，
        // 否则用户/测试每次重开窗口都会被自己的保护拦住。
        throw new Error('window handle ' + h + ' now belongs to a different program (' + String(found.app || found.pid) + '), not the one you looked at (' + String(memo.app || memo.pid) + ') — it was recycled. Call desktop_look again to get a fresh handle.');
      }
    }
    if (!found) {
      // 句柄失效：按之前见到的“标题 + 进程名”把它找回来，别让调用方为一个数字重来一遍
      const memo = WIN_CACHE.get(h);
      if (memo && memo.title) {
        const again = ws.find((w) => String(w.title || '') === memo.title && String(w.app || '') === memo.app);
        if (again) return rememberWindow({ ...again, recoveredFrom: h, recoveredNote: 'window handle ' + h + ' is stale; the same window is now ' + again.hwnd });
      }
      throw new Error('window handle ' + h + ' is not available any more (it was closed or the number is stale) — call desktop_look to get a fresh handle');
    }
    return rememberWindow(found);
  }
  const needle = String(spec).toLowerCase();
  const label = (w) => String(w.title || (w.protectedWin ? '系统对话框' : ''));
  const matchBy = (n) => ws.filter((w) => (label(w).toLowerCase().includes(n) || String(w.app || '').toLowerCase().includes(n)) && w.bounds.width > 0);
  let hit = matchBy(needle);
  if (!hit.length) { rescan(); hit = matchBy(needle); }
  let usedAlias = null;
  if (!hit.length) {
    for (const alt of aliasNeedles(spec)) {
      const got = matchBy(alt);
      if (got.length) { hit = got; usedAlias = alt; break; }
    }
  }
  if (!hit.length) {
    // 把当前可见窗口标题回给模型，便于它改用正确名字重试（而不是让用户猜）
    const hint = ws
      .filter((w) => (w.title || w.protectedWin) && w.bounds.width > 200 && w.bounds.height > 120)
      .sort((a, b) => b.bounds.width * b.bounds.height - a.bounds.width * a.bounds.height)
      .slice(0, 8)
      .map((w) => '  - ' + (w.title || '系统对话框 (' + w.app + ')'))
      .join('\n');
    throw new Error('no window matching "' + spec + '". Visible windows:\n' + (hint || '  (none)'));
  }
  // 打分挑窗口：进程名匹配 > 标题全等 > 标题开头 > 标题包含；同等分数再看前台与面积。
  // 为什么要打分：`window:"DeepSeek Harness"` 既命中真正的 DSH 窗口（标题以它结尾），
  // 也命中浏览器里正好开着“deepseek harness 插件”的标签页，只按面积排就会操作错窗口。
  const fgHwnd = Number(win32.foregroundWindow());
  const score = (w) => {
    const ti = String(w.title || '').toLowerCase();
    const ap = String(w.app || '').toLowerCase().replace(/\.exe$/, '');
    const flat = ap.replace(/[\s_-]/g, '');
    const nflat = needle.replace(/[\s_-]/g, '');
    let sc = 0;
    if (ap && (ap.includes(needle) || (nflat && flat.includes(nflat)))) sc += 60;
    if (ti === needle) sc += 100;
    else if (ti.startsWith(needle)) sc += 40;
    else if (ti.includes(needle)) sc += 20;
    if (Number(w.hwnd) === fgHwnd) sc += 15;
    if (w.iconic) sc -= 5;
    return sc;
  };
  hit.sort((a, b) => (score(b) - score(a)) || (b.bounds.width * b.bounds.height - a.bounds.width * a.bounds.height));
  if (usedAlias) hit[0] = { ...hit[0], matchedByAlias: usedAlias };
  rememberWindow(hit[0]);
  // 只把「真正看得见」的窗口当作歧义来源：后台隐藏窗口（很多应用会留一堆）不该淹没提示
  const seen = hit.filter((w) => w.visible);
  if (seen.length > 1) {
    // 同一个名字命中多个可见窗口：仍然按最靠前的用，但把这件事告诉调用方，避免默默操作错窗口
    LAST_AMBIG = {
      spec: String(spec),
      count: seen.length,
      used: { hwnd: hit[0].hwnd, title: hit[0].title },
      candidates: seen.slice(0, 6).map((w) => ({ hwnd: w.hwnd, title: String(w.title || '').slice(0, 60) })),
    };
  }
  return hit[0];
}

/** 记住一条操作的摘要（不含大字段），写进 actions.jsonl。 */
function brief(o) {
  if (!o || typeof o !== 'object') return o;
  const keys = ['window', 'title', 'text', 'matched', 'at', 'via', 'changed', 'retried', 'key', 'typed', 'ok', 'error', 'steps', 'executed', 'failed', 'ambiguous', 'name', 'control'];
  const out = {};
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) out[k] = o[k];
  return out;
}

// 用户的窗口状态是圣旨：最小化的不去弹、最大化的不去缩、全屏的不去退。
// 需要“叫起来”的场景一律显式要用户/模型点名（restoreWindow:true 或 desktop_window{action:"restore"}）。
function minimizedGuard(w, allowRestore, what) {
  if (!w) return null;
  let min = false;
  try { min = !!win32.windowState(w.hwnd).minimized; } catch { return null; }
  if (!min) return null;
  if (allowRestore === true) {
    try { win32.windowAction(w.hwnd, 'restore'); return null; } catch {}
  }
  return {
    ok: false, minimized: true, hwnd: w.hwnd, app: w.app, title: w.title,
    error: 'window "' + String(w.title || w.hwnd) + '" is minimized, so ' + (what || 'this') + ' cannot happen without bringing it up — and I do not change your window state.',
    hint: '问一下用户要不要打开它；同意了再调 desktop_window{action:"restore"}，或者把这次调用加上 restoreWindow:true。',
  };
}

function ensureForeground(hwnd) {
  // 铁律：不改变用户的窗口状态。不放大小、不弹出最小化的窗口、不退出全屏。
  // 最小化的窗口就是叫不到前台，返回 false，让调用方走“后台消息”或直接告诉用户。
  try { if (win32.windowState(hwnd).minimized) return false; } catch {}
  for (let i = 0; i < 6; i++) {
    win32.focusWindowForce(hwnd);
    if (win32.foregroundWindow() === hwnd) {
      // 前台是它了，但键盘焦点可能还没落到输入框上——这时发字符会丢掉开头几个。
      // 等焦点就位（最多几百毫秒），后续按键/输入才不会丢字。
      try { win32.waitFocusReady(hwnd, 500); } catch {}
      return true;
    }
  }
  return win32.foregroundWindow() === hwnd;
}

function windowClientRect(w) {
  const info = win32.clientInfo(w.hwnd);
  return { x: info.clientOrigin.x, y: info.clientOrigin.y, w: info.client.width, h: info.client.height };
}

const hash = (buf) => { let s = 0; for (let i = 0; i < buf.length; i += 37) s = (s * 31 + buf[i]) >>> 0; return s + ':' + buf.length; };
const clamp01 = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5; };

// 读字要“看清楚”：窗口截下来是一整张 1200x800 的图，直接 OCR 小字会糊。
// 这里把它横着切成几条、每条放大 2 倍多再识别，最后把行拼回去（y 加回偏移）。
function readWindowText(w, opts = {}) {
  const tn = tuning();
  const bands = Number(opts.bands) || (tn.ocr && tn.ocr.bands) || 4;
  const scale = Number(opts.scale) || (tn.ocr && tn.ocr.scale) || 2.6;
  const maxDim = Number(opts.maxDim) || 0;
  const t0 = Date.now();
  // 前台窗口优先从屏幕抓（PrintWindow 在 WinUI3/Chromium 上会给旧帧），被盖住时才让窗口自己画。
  const printed = grabForegroundWindowPng(w, maxDim) || (() => { try { return grabWindowPng(w.hwnd, maxDim); } catch { return null; } })();
  let img = null, rect = null, rectKind = 'client';
  if (printed && printed.png) {
    const dec = decodePng(printed.png);
    const rgb = Buffer.alloc(dec.width * dec.height * 3);
    if (dec.channels === 3) dec.data.copy(rgb);
    else for (let i = 0, j = 0; i < dec.data.length; i += 4, j += 3) { rgb[j] = dec.data[i]; rgb[j + 1] = dec.data[i + 1]; rgb[j + 2] = dec.data[i + 2]; }
    img = { width: dec.width, height: dec.height, rgb };
    rect = printed.rect;
    // PrintWindow 拍的是整个窗口（含标题栏／标签栏），坐标是“窗口内”而不是“页面内”
    rectKind = 'window';
  } else {
    const cr = windowClientRect(w);
    if (cr.w <= 0 || cr.h <= 0) return { text: '', lines: [], rect: cr, ms: Date.now() - t0 };
    const g = grabScreen(cr.x, cr.y, cr.w, cr.h);
    img = { width: g.width, height: g.height, rgb: g.rgb };
    rect = cr;
  }
  const n = Math.max(1, Math.min(6, Number(bands) || 3));
  const lines = [];
  for (let i = 0; i < n; i++) {
    const y0 = Math.floor((img.height * i) / n);
    const y1 = Math.floor((img.height * (i + 1)) / n);
    const h = y1 - y0;
    if (h < 24) continue;
    const band = Buffer.alloc(img.width * h * 3);
    img.rgb.copy(band, 0, y0 * img.width * 3, y1 * img.width * 3);
    let res = null;
    try { res = ocrBuffer(encodePng(img.width, h, band), { scale, prep: true }); } catch {}
    for (const l of (res && res.lines) || []) lines.push({ text: l.text, x: l.x, y: l.y + y0, w: l.w, h: l.h });
  }
  // OCR 行坐标 -> “rect 内像素”：抓图如果被 maxDim 缩小过（img.width != rect.w），
  // 也要乘回去，否则所有行都会挤在左上角，按它点击必然偏（issue #10 的同一类错误）。
  const kx = rect && rect.w ? rect.w / img.width : 1;
  const ky = rect && rect.h ? rect.h / img.height : 1;
  const norm = lines.map((l) => ({
    text: l.text,
    x: Math.round(l.x * kx), y: Math.round(l.y * ky),
    w: Math.round(l.w * kx), h: Math.round(l.h * ky),
  }));
  return { text: norm.map((l) => l.text).join(String.fromCharCode(10)), lines: norm, rect, rectKind, scale, bands: n,
    imageWidth: img.width, imageHeight: img.height, imageScale: { x: kx, y: ky }, ms: Date.now() - t0 };
}

// 结果核对：把窗口当前文字读一遍，看有没有期望的那一段。
// 读字本身有误差，所以先比完整串，再比“字命中率”，最后给出屏幕上的节选让人自己判断。
function Strings(v) { return String(v == null ? '' : v); }
function normText(v) { return Strings(v).replace(/[\s　]+/g, ''); }
function charHit(flat, needle) {
  if (!needle.length) return 1;
  const seen = new Set(flat);
  let hit = 0;
  for (const ch of new Set(needle)) if (seen.has(ch)) hit += 1;
  return hit / new Set(needle).size;
}
function windowRectOf(hwnd) {
  try {
    const hit = win32.listWindows({ minW: 0, minH: 0 }).find((x) => x.hwnd === Number(hwnd));
    return hit ? hit.bounds : null;
  } catch { return null; }
}
/**
 * 结果核对：动手之后，屏幕上到底有没有出现期望的东西。
 *
 * 为什么要这么麻烦：工具自己的返回值只能说“我把点击发出去了”，说不了“事情成了”。
 * 读屏又天生会认错字（Windows 离线 OCR 对小字中文很弱），所以这里做三件事：
 * 1) 只读关心的那一块（region），别让整屏别的字来捣乱；
 * 2) 两种放大倍率各读一次，小字常常要更细的那次才认得出；
 * 3) 先比完整串，再比“字命中率”，并且把屏幕上的原文交回去，让人自己判断。
 */
/**
 * 把“某一套坐标”说清楚：它是相对谁的、放大倍数多少、怎么换算成屏幕坐标。
 * 每次返回都带上它，就不再需要使用者猜（反馈报告里连续按错两次都是猜出来的）。
 */
function mappingOf(w, read) {
  const rect = (read && read.rect) || null;
  const kind = (read && read.rectKind) || 'client';
  let client = null;
  try { client = w && w.hwnd ? windowClientRect(w) : null; } catch { client = null; }
  const out = {
    rect,
    rectKind: kind,
    scale: read && read.scale != null ? read.scale : null,
    bands: read && read.bands != null ? read.bands : null,
    clientOriginScreen: client ? { x: client.x, y: client.y } : null,
    clientSize: client ? { w: client.w, h: client.h } : null,
    formula: 'screenX = rect.x + line.x, screenY = rect.y + line.y (line.x/line.y are already in window pixels, the OCR zoom is undone for you)',
  };
  out.note = kind === 'window'
    ? 'The boxes are pixels inside the WINDOW frame (title bar/tab strip included), which is what the screenshot covers. The page content starts at clientOriginScreen.'
    : 'The boxes are pixels inside the client (page) area, and rect is the screen position of that area.';
  if (kind === 'window' && client && rect) {
    out.clientOffsetInRect = { x: client.x - rect.x, y: client.y - rect.y };
    out.clientFormula = 'clientX = line.x - clientOffsetInRect.x, clientY = line.y - clientOffsetInRect.y';
  }
  return out;
}

// 这条结果是怎么得出来的：读控件文字（UIA）、截图识字（OCR）、还是看图定坐标。
// 用户最怕的是“说成功其实没动”，把依据摆出来他就能自己判断该不该信。
function evidenceOf(out, toolName) {
  const via = Strings(out.via || '');
  const src = Strings(out.source || '');
  const rd = (out.readBack && typeof out.readBack === 'object') ? Strings(out.readBack.text || '') : '';
  if (via.indexOf('uia-name') >= 0) return { channel: 'uia', how: '按控件名字精确点中（无障碍接口，不是看图猜的）', trusted: 'high' };
  if (via.indexOf('uia') >= 0) return { channel: 'uia', how: '无障碍接口命中', trusted: 'high' };
  if (via.indexOf('ocr') >= 0) return { channel: 'ocr', how: '截图识字定位（图片像素里的字）', trusted: 'medium' };
  if (via.indexOf('value') >= 0) return { channel: 'uia', how: '直接写入输入框的值（不模拟按键）', trusted: 'high' };
  if (via.indexOf('unicode') >= 0) return { channel: 'keys', how: '逐字发真按键（不碰剪贴板）', trusted: 'high' };
  if (via.indexOf('wm_paste') >= 0 || via.indexOf('clipboard') >= 0) return { channel: 'clipboard', how: '走剪贴板粘贴', trusted: 'medium' };
  if (src === 'printwindow') return { channel: 'printwindow', how: '窗口自己渲染一份画面（被别的窗口挡住也拍得准）', trusted: 'high' };
  if (src === 'screen') return { channel: 'screen', how: '抓的屏幕像素（窗口被挡住时可能拍到别人）', trusted: 'low' };
  if (src.indexOf('uia') >= 0) return { channel: 'uia', how: '无障碍接口读到的真文字', trusted: 'high' };
  if (src === 'ocr') return { channel: 'ocr', how: '截图识字（可能有错字）', trusted: 'medium' };
  if (rd) return { channel: 'readback', how: '打完读回控件文字核对', trusted: 'high' };
  if (via === 'coords') return { channel: 'pixels', how: '按坐标点击，点完比对画面有没有变化', trusted: 'medium' };
  if (toolName === 'desktop_windows' || toolName === 'desktop_look') return { channel: 'win32', how: '系统窗口信息（原生枚举）', trusted: 'high' };
  return null;
}

function verifyOutcome(out, want, opts = {}) {
  const hwnd = Number(out.hwnd || (out.window && Number(out.window)) || 0);
  if (!hwnd) return { ok: false, reason: 'no-window', snippet: '' };
  const wants = (Array.isArray(want) ? want : [want]).map(normText).filter(Boolean);
  if (!wants.length) return { ok: true, reason: 'empty-expect', snippet: '' };

  // region 用屏幕坐标写（和 desktop_look 里的 rect 一致），内部换算成窗口内坐标。
  let region = null;
  if (opts.region && typeof opts.region === 'object') {
    const r = opts.region;
    const bx = Number(r.x), by = Number(r.y), bw = Number(r.w != null ? r.w : r.width), bh = Number(r.h != null ? r.h : r.height);
    if ([bx, by, bw, bh].every((n) => Number.isFinite(n)) && bw > 0 && bh > 0) {
      const wr = windowRectOf(hwnd);
      region = wr ? { x: bx - wr.x, y: by - wr.y, w: bw, h: bh } : { x: bx, y: by, w: bw, h: bh };
      // 夹到窗口内：给了窗口外的坐标不能变成“整窗都能匹配”，那样校验就形同虚设。
      // 只要有一半跑出窗口，就当作坐标写错了：绝不能悄悄退化成“整窗都能匹配”。
      if (wr && (region.x < 0 || region.y < 0 || region.x + region.w > wr.w + 1 || region.y + region.h > wr.h + 1)) {
        return { ok: false, reason: 'region-outside-window', region, attempts: [], snippet: '', note: 'expectRegion 完全落在窗口外面，没法核对：检查坐标是不是屏幕坐标、窗口是否被移动过。' };
      }
    }
  }

  const attempts = [];
  let best = { ratio: 0, text: '', reason: 'missing' };
  for (const [bands, scale] of [[4, 2.6], [8, 3.2]]) {
    let lines = [];
    try { lines = readWindowText({ hwnd, title: out.title || '', app: '' }, { bands, scale }).lines || []; }
    catch { attempts.push({ bands, scale, error: 'read-failed' }); continue; }
    if (region) {
      lines = lines.filter((l) => l.x + l.w > region.x && l.x < region.x + region.w && l.y + l.h > region.y && l.y < region.y + region.h);
    }
    const text = lines.map((l) => l.text).join(String.fromCharCode(10));
    const flat = normText(text);
    attempts.push({ bands, scale, chars: flat.length });
    for (const needle of wants) {
      if (flat.includes(needle)) {
        return { ok: true, reason: 'exact', matched: needle, region, attempts, snippet: text.slice(0, 160) };
      }
      const ratio = charHit(flat, needle);
      if (ratio > best.ratio) best = { ratio, text, reason: ratio >= 0.92 ? 'fuzzy' : 'missing' };
    }
  }
  return {
    ok: best.reason === 'fuzzy',
    reason: best.ok === false && best.ratio === 0 && !best.text ? 'missing' : best.reason,
    ratio: Number(best.ratio.toFixed(2)),
    region,
    attempts,
    snippet: best.text.slice(0, 200),
  };
}

// 打完字之后核对一次：系统在焦点刚切换时偶尔会吞掉开头几个字符（实测记事本丢过 "AB"）。
// 这里读回控件文字，缺什么补什么，并把真实读回值交给调用方——不靠“我发出去了”当成功。
async function reconcileTyped(hwnd, want) {
  const flat = (v) => String(v || '').replace(/[\s　]+/g, '');
  const flatWant = flat(want);
  // UIA 读记事本偶发返回空串或半截（同一瞬间读到中间态），单次读会误判“字没进去”。
  // 连读几次取最长的那次，宁可慢 200ms，也不要冤枉自己。
  const read = async () => {
    let best = '';
    for (let i = 0; i < 3; i += 1) {
      try { const ux = uiaText(hwnd, { match: '' }); const t = String((ux && ux.text) || ''); if (t.length > best.length) best = t; } catch {}
      if (i < 2) await sleep(120);
    }
    return best;
  };
  const got = await read();
  // 读回来是空的，或者读到的内容跟刚打的字毫无关系（误读了别的控件），都不能算“失败”，
  // 只能说“这次读不回来”。否则会把已经成功的输入报成失败，比不校验还糟。
  const unknown = (t) => {
    const f = flat(t);
    if (!f) return true;
    const fw = flatWant;
    if (!fw) return false;
    let hit = 0;
    for (const ch of new Set(fw)) if (f.includes(ch)) hit += 1;
    return hit / new Set(fw).size < 0.34;
  };
  if (!got || unknown(got)) {
    return { readBack: got ? got.slice(-200) : null, retried: false, landed: null, unreadable: true };
  }
  if (flat(got).includes(flatWant)) return { readBack: got.slice(-200), retried: false, landed: true };

  // 逐字符发真按键偶尔会丢开头（焦点/输入队列来不及），补发前缀又会让字跑到末尾，
  // 所以重试改成“清空 + 剪贴板粘贴”：粘贴是一次性落地，不会丢字，剪贴板用完还回去。
  try {
    win32.waitFocusReady(hwnd, 700);
    await sleep(120);
    win32.pressCombo(0x41, true); // ctrl+a 全选
    await sleep(70);
    win32.pressCombo(0x2e);       // delete
    await sleep(110);
    let prev = '';
    try { prev = win32.getClipboardText() || ''; } catch {}
    win32.setClipboardText(String(want));
    await sleep(160);
    win32.pressCombo(0x56, true); // ctrl+v
    await sleep(260);
    try { win32.setClipboardText(prev); } catch {}
  } catch { return { readBack: got.slice(-200), retried: true, landed: false, mode: 'clipboard-retry' }; }
  const got2 = await read();
  return {
    readBack: (got2 || got).slice(-200),
    retried: true,
    mode: 'clipboard-retry',
    landed: flat(got2).includes(flatWant),
  };
}

function captureWindow(w, maxDim) {
  // 最小化窗口的客户区在屏幕外（-32000,-32000），截出来是黑的或直接报越界，
  // 与其把这种内部错误抛给调用方，不如说清楚下一步怎么做。
  try {
    const st = w && w.hwnd ? win32.windowState(w.hwnd) : null;
    if (st && st.minimized) {
      throw Object.assign(new Error('window "' + String(w.title || w.hwnd) + '" is minimized, so it cannot be captured. Restore it first: desktop_window{action:"restore"}.'), { friendly: true });
    }
  } catch (e) { if (e && e.friendly) throw e; }
  // 优先让窗口自己画一份（PrintWindow）：
  // 屏幕抓取只能拿到“那一刻屏幕上这一块”的画面——窗口被别的程序盖住时，
  // 截到的是盖在它上面的那个窗口，后面的 OCR/点击就会全错。
  const fromScreen = grabForegroundWindowPng(w, maxDim);
  if (fromScreen) return fromScreen;
  try {
    const pw = grabWindowPng(w.hwnd, maxDim);
    if (pw && pw.png && pw.rect && pw.rect.w > 0) {
      return { ...pw, rect: pw.rect, source: 'printwindow' };
    }
  } catch {}
  const r = windowClientRect(w);
  if (r.w <= 0 || r.h <= 0) throw new Error('window has no client area (minimized?)');
  const out = grabPng(r.x, r.y, r.w, r.h, maxDim);
  return { ...out, rect: r, source: 'screen' };
}

// 前台窗口直接从屏幕抓：WinUI3（Win11 记事本）/ Chromium 的 PrintWindow 经常返回旧帧，
// 读到的是上一次的画面（表现为“窗口里明明有字，OCR 说 0 个字符”）。
// 目标窗口不是“前台 hwnd”但像素确实摊在屏幕上（WinUI3 的前台声明有时落在别的 hwnd 上，
// 例如输入法/组合窗口）时也算可见：取窗口矩形里三个点问系统“这一点属于谁”，
// 多数属于它就说明它没被盖住，可以直接从屏幕抓。
function targetPixelsVisible(w) {
  try {
    const ci = win32.clientInfo(w.hwnd);
    const r = ci.window;
    if (!r || r.width <= 0 || r.height <= 0) return false;
    const pts = [
      [r.x + Math.round(r.width * 0.5), r.y + Math.min(Math.round(r.height * 0.5), 60)],
      [r.x + Math.round(r.width * 0.5), r.y + Math.round(r.height * 0.5)],
      [r.x + Math.round(r.width * 0.25), r.y + Math.round(r.height * 0.6)],
    ];
    let own = 0, seen = 0;
    for (const [x, y] of pts) {
      try {
        const o = win32.pointOwner(x, y);
        seen += 1;
        if (o && Number(o.root) === Number(w.hwnd)) own += 1;
      } catch {}
    }
    return seen > 0 && own * 2 > seen;
  } catch {
    return false;
  }
}
function grabForegroundWindowPng(w, maxDim) {
  try {
    const fg = win32.foregroundWindow();
    const sameHwnd = fg && Number(fg) === Number(w.hwnd);
    if (!sameHwnd && !targetPixelsVisible(w)) return null;
    const ci = win32.clientInfo(w.hwnd);
    const r = ci.window;
    if (!r || r.width <= 0 || r.height <= 0) return null;
    const out = grabPng(r.x, r.y, r.width, r.height, maxDim);
    if (!out || !out.png) return null;
    return { ...out, rect: { x: r.x, y: r.y, w: r.width, h: r.height }, source: 'screen' };
  } catch {
    return null;
  }
}

// 最近一次 desktop_look 的控件表：让 desktop_click{ref:'e7'} 免掉又一次树读取。
const LAST_LOOK = { hwnd: null, at: 0, controls: [] };
function rememberLook(hwnd, controls) {
  LAST_LOOK.hwnd = hwnd;
  LAST_LOOK.at = Date.now();
  LAST_LOOK.controls = controls.map((c) => ({ ref: c.ref, n: c.n, role: c.role, name: c.name, rect: c.rect, pats: c.pats }));
}
function lookupRef(hwnd, ref) {
  const id = String(ref || '').trim().toLowerCase();
  if (!id) return null;
  if (!LAST_LOOK.controls.length) return { error: 'no refs yet: run desktop_look first, then click by the ref it printed' };
  if (LAST_LOOK.hwnd && hwnd && LAST_LOOK.hwnd !== hwnd) {
    return { error: 'those refs belong to another window; run desktop_look on this window again' };
  }
  const hit = LAST_LOOK.controls.find((c) => c.ref === id || String(c.n) === id);
  if (!hit) return { error: 'ref ' + ref + ' is not in the last desktop_look result (it listed ' + LAST_LOOK.controls.length + ' controls)' };
  return { hit };
}
const BROWSER_RX = /^(msedge|chrome|brave|firefox|opera|vivaldi|360se|qqbrowser|sogouexplorer|librewolf)/i;
function isBrowserApp(app) { return BROWSER_RX.test(String(app || '')); }

/** 等一个新窗口的控件树稳定下来：刚出现的窗口常常先给半棵树，过 200~600ms 才补齐。 */
async function waitTreeReady(hwnd, { timeoutMs = 1600, need = 6 } = {}) {
  const t0 = Date.now();
  let prev = -1;
  while (Date.now() - t0 < timeoutMs) {
    let n = 0;
    try { n = (uiaTree(hwnd, { depth: 4, max: 200 }).elements || []).length; } catch { n = 0; }
    if (n >= need && n === prev) return { ready: true, count: n, ms: Date.now() - t0 };
    prev = n;
    await sleep(140);
  }
  return { ready: false, count: prev > 0 ? prev : 0, ms: Date.now() - t0 };
}

// 每个窗口上一次 desktop_look 的快照：同一窗口再看不重复整份，只回变化。
const LAST_SCREEN = new Map();

function treeSignature(hwnd) {
  try {
    const t = uiaTree(hwnd, { depth: 4, max: 400 });
    const els = t.elements || [];
    let h = 5381;
    for (const e of els) {
      const line = e.role + '|' + (e.name || '') + '|' + e.x + ',' + e.y + ',' + e.w + ',' + e.h;
      for (let i = 0; i < line.length; i++) h = ((h * 33) ^ line.charCodeAt(i)) >>> 0;
    }
    return els.length + ':' + h.toString(16);
  } catch { return null; }
}

function targetFile(path, ext = '.png') {
  if (path && isAbsolute(path)) return path;
  const dir = join(tmpdir(), 'dsh-sidecar');
  mkdirSync(dir, { recursive: true });
  return join(dir, (path ? String(path).replace(/[^\w.-]+/g, '_') : 'shot-' + Date.now()) + (path && path.endsWith(ext) ? '' : ext));
}

const BUSY = { kind: null, since: 0 };

/** 同一时间只让一个桌面动作跑，避免两个对话抢鼠标键盘。 */
async function withBusy(kind, fn) {
  if (BUSY.kind) {
    return {
      ok: false, blocked: 'busy', busyWith: BUSY.kind, busyMs: Date.now() - BUSY.since,
      hint: 'Another desktop action is already running. Wait for it to finish, or ask the user to press Esc to stop it.',
    };
  }
  BUSY.kind = kind; BUSY.since = Date.now();
  try { return await fn(); } finally { BUSY.kind = null; BUSY.since = 0; }
}

/**
 * 给界面面板（lib/composer.js 的「指挥台」）开的 HTTP 路由。
 * 面板在页面里 fetch 它，把用户写的一句话落到 steer.txt —— 与 desktop_steer 同一条通道。
 */
function mountSteerRoute(ctx, readSteerFn, writeSteerFn) {
  try {
    ctx.inject(['webServer'], (scoped) => {
      scoped.webServer.register({
        kind: 'exact',
        path: '/dsh-sidecar/steer',
        handler: (req, res) => {
          const send = (code, obj) => {
            res.statusCode = code;
            res.setHeader('content-type', 'application/json; charset=utf-8');
            res.end(JSON.stringify(obj));
          };
          const method = String((req && req.method) || 'GET').toUpperCase();
          const site = String(((req && req.headers) || {})['sec-fetch-site'] || '').toLowerCase();
          if (site === 'cross-site') return send(403, { ok: false, error: 'cross-site request refused' });
          if (method === 'GET' || method === 'HEAD') {
            const r = readSteerFn();
            let consumed = null;
            try { consumed = readConsumed(); } catch { consumed = null; }
            return send(200, { ok: !!r.ok, path: r.path, command: r.command || '', consumed });
          }
          if (method !== 'POST') return send(405, { ok: false, error: 'method not allowed' });
          let body = '';
          req.on('data', (c) => { body += c; if (body.length > 8000) req.destroy(); });
          req.on('end', () => {
            let parsed = {};
            try { parsed = JSON.parse(body || '{}'); } catch {}
            const r = writeSteerFn(parsed && parsed.command);
            let working = false;
            try { working = !!activityInfo().active; } catch {}
            send(r.ok ? 200 : 400, r.ok
              ? { ok: true, path: r.path, command: r.command, at: Date.now(), working }
              : { ok: false, error: r.error || 'write failed' });
          });
        },
      });
    });
  } catch {}
}

/**
 * 面板用来问「现在是不是正在操作电脑」——是的话就自动把「指挥台」标签页打开，
 * 停了就自动关掉。只读、无需鉴权（同源 fetch 才允许）。
 */
function mountActiveRoute(ctx) {
  try {
    ctx.inject(['webServer'], (scoped) => {
      scoped.webServer.register({
        kind: 'exact',
        path: '/dsh-sidecar/active',
        handler: (req, res) => {
          const site = String(((req && req.headers) || {})['sec-fetch-site'] || '').toLowerCase();
          let info = site === 'cross-site' ? { active: false } : activityInfo();
          // 指挥台该开还是该收由服务端统一算：客户端只上报“开着、开了多久、连续空了几次”，
          // 两边各写一份判断迟早会不一致（这正是之前一闪一收的原因之一）。
          try {
            const q = new URL(String((req && req.url) || '/'), 'http://x').searchParams;
            const decision = panelDecision({
              open: q.get('open') === '1',
              active: !!info.active,
              idleMs: Number(info.idleMs),
              openedAt: Number(q.get('openedAt')) || undefined,
              absentPolls: Number(q.get('absent')) || 0,
            });
            info = { ...info, action: decision.action, reason: decision.reason, policy: PANEL_DEFAULTS };
          } catch {}
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.setHeader('cache-control', 'no-store');
          res.end(JSON.stringify(info));
        },
      });
    });
  } catch {}
}

export function apply(ctx) {
  // 环境探测放到后台做：第一次工具调用时已经有调参结果，又不拖慢启动。
  setTimeout(() => { try { envProfile(); } catch {} }, 1200);
  mountSteerRoute(ctx, readSteer, writeSteer);
  mountActiveRoute(ctx);
  // 服务必须通过 inject 拿：宿主在服务还没挂载时直接读 ctx.tools 会让整行挂掉。
  // 宿主已经挂好工具时直接注册（最快、行为最稳）；还没挂好就走 inject 等它。
  let ready = null;
  try { if (ctx.tools && typeof ctx.tools.register === 'function') ready = ctx; } catch {}
  if (ready) mountTools(ready);
  else if (typeof ctx.inject === 'function') ctx.inject(['tools', 'attachments'], (scoped) => mountTools(scoped));
  else mountTools(ctx);
}

// 第一次真正上手时提示一次「怎么叫停」——新用户最需要的其实是这个，而不是参数表。
// 只出现一次：标记写在 %LOCALAPPDATA%\dsh-sidecar\firstrun.json，删掉它就会再提示一次。
function firstRunNotice() {
  try {
    const dir = join(process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '.', 'AppData', 'Local'), 'dsh-sidecar');
    const file = join(dir, 'firstrun.json');
    if (existsSync(file)) return;
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), version: '0.10.2' }));
    setTimeout(() => {
      try { pulse('已就绪 · 按 Esc 可随时叫停', { tone: 'info' }); } catch {}
    }, 350);
  } catch {}
}

function mountTools(ctx) {

  const outSchema = { type: 'object', additionalProperties: true };
  const textOutput = {
    schema: outSchema,
    render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  };
  const LITE = String(process.env.DSH_SIDECAR_TOOLS || '').toLowerCase();
  const LITE_ALLOW = new Set(['desktop_windows', 'desktop_look', 'desktop_capture', 'desktop_click', 'desktop_type', 'desktop_key', 'desktop_read', 'desktop_wait', 'desktop_launch', 'desktop_doctor', 'desktop_log']);
  // 会动鼠标/键盘的工具：动手前先看用户是不是正在操作，别去抢。
  const INPUT_TOOLS = new Set(['desktop_click', 'desktop_pick', 'desktop_type', 'desktop_key', 'desktop_scroll', 'desktop_drag', 'desktop_invoke', 'desktop_sequence', 'desktop_course']);
  let LAST_YIELD_WAITED = 0;
  // DSH 自己的窗口（用户正在打字的地方）。
  // 只认「前台是 DSH 窗口 + 刚有键击」：用户把 DSH 放前台只是看结果时，不会被误判成打字。
  function hostForegroundTyping() {
    try {
      const fg = win32.foregroundWindow();
      if (!fg) return null;
      const list = win32.listWindows({}) || [];
      const hit = list.find((x) => Number(x.hwnd) === Number(fg));
      if (!hit) return null;
      const looksHost = Number(hit.pid) === Number(process.pid) || /deepseek harness/i.test(String(hit.app || '') + ' ' + String(hit.title || ''));
      if (!looksHost) return null;
      if (idleMs() > 3500) return null;
      return hit;
    } catch { return null; }
  }

  async function yieldGate(name, args) {
    LAST_YIELD_WAITED = 0;
    if (!INPUT_TOOLS.has(name)) return null;
    if (args && args.yieldToUser === false) return null;
    const quietMs = Number(args && args.quietMs) > 0 ? Number(args.quietMs) : 1500;
    const maxWaitMs = Number(args && args.maxWaitMs) >= 0 ? Number(args.maxWaitMs) : 20000;
    if (maxWaitMs === 0) return null;
    // 两种“人正在用电脑”：在动鼠标键盘，以及在 DSH 里打字（指挥台）。
    // 后者以前完全没检测，所以用户字还没打完就被抢走鼠标 —— 这是用户最反感的一条。
    const busy = () => {
      try { if (userActive(quietMs).active) return 'user-active'; } catch {}
      if (hostForegroundTyping()) return 'user-typing';
      return null;
    };
    const since = Date.now();
    let announced = false;
    let reason = busy();
    while (reason && Date.now() - since < maxWaitMs) {
      try {
        pulse(reason === 'user-typing' ? '你在打字，我先等' : '你在用鼠标/键盘，我先等', { tone: 'wait', sub: '你停下来我再继续' });
        announced = true;
      } catch {}
      await sleep(210);
      reason = busy();
    }
    if (!reason) {
      LAST_YIELD_WAITED = announced ? Date.now() - since : 0;
      if (announced) { try { hideNow(); } catch {} }
      return null;
    }
    return {
      ok: false,
      blocked: reason,
      idleMs: (() => { try { return idleMs(); } catch { return null; } })(),
      waited: Date.now() - since,
      error: reason === 'user-typing'
        ? 'you are typing into DeepSeek Harness right now, so I did not take over the keyboard'
        : 'you are using the mouse or keyboard right now, so I did not take over',
      hint: 'Nothing was done. Finish typing and sending first; I act on your next call. Pass yieldToUser:false only when the user explicitly told you to keep going.',
    };
  }

  /**
   * 指挥台（侧栏那个输入框）里写的话会落到 steer.txt，但之前只有 sequence / course
   * 这种长循环才会去读它 —— 普通的一步一步操作里，用户写的指令就永远躺在那儿，
   * 表现就是“我在指挥台输的题漏了、它也不去补”。现在每一步收尾都看一次。
   */
  function attachSteer(out, toolName) {
    try {
      if (!out || typeof out !== 'object') return out;
      // desktop_steer 本来就是“去读指挥台”，再叠一层会把刚读到的指令立刻清掉。
      if (toolName === 'desktop_steer') return out;
      // 中断路径（sequence / course 被指挥台打断）里的指令已经塞进返回值了，这里不能再叠一条，
      // 但**回执和清空必须做**：以前直接 return，面板永远显示“还躺着”，用户以为没人看见（issue #9）。
      if (out.steer && out.steer.command) {
        try { recordConsumed(out.steer.command); } catch {}
        try { clearSteer(); } catch {}
        return out;
      }
      const pending = pollSteer({ stableMs: 0 });
      if (!pending || !pending.command) return out;
      out.steer = { command: pending.command, path: pending.path, ageMs: pending.ageMs };
      const note = '用户在指挥台给了新指令：「' + String(pending.command).slice(0, 80) + '」—— 先照这个改，再继续原来的事。';
      out.hint = out.hint ? out.hint + ' | ' + note : note;
      try { pulse('收到你的指令', { sub: String(pending.command).slice(0, 30) }); } catch {}
      try { recordConsumed(pending.command); } catch {}
      try { clearSteer(); } catch {}
    } catch {}
    return out;
  }

  /** 日志里只留短而看得懂的参数（绝不写截图那种大块内容）。 */
  function briefArgs(a) {
    const o = {};
    const keep = ['window', 'control', 'ref', 'name', 'role', 'x', 'y', 'fx', 'fy', 'text', 'key', 'action', 'path', 'target', 'title', 'url', 'mode', 'query', 'submit', 'replace', 'dryRun', 'force', 'expectTitle'];
    for (const k of keep) {
      if (a && a[k] !== undefined && a[k] !== null) {
        const v = a[k];
        o[k] = typeof v === 'string' && v.length > 60 ? v.slice(0, 60) + '…' : v;
      }
    }
    return o;
  }

  const HUMAN_VERB = {
    desktop_windows: '看有哪些窗口', desktop_capture: '看屏幕', desktop_read: '读屏幕上的字',
    desktop_click: '点一下', desktop_type: '打字', desktop_key: '按键', desktop_launch: '打开程序',
    desktop_wait: '等窗口出现', desktop_text: '读窗口文字', desktop_look: '看窗口', desktop_tree: '看窗口结构',
    desktop_invoke: '按控件', desktop_sequence: '连续操作', desktop_scroll: '滚动', desktop_drag: '拖动',
    desktop_window: '调整窗口', desktop_steer: '看指挥台', desktop_log: '看操作记录', desktop_doctor: '自检',
    desktop_course: '盯网课', desktop_web: '开网页', desktop_pick: '点选项',
  };

  const reg = (t) => {
    if (LITE === 'lite' && !LITE_ALLOW.has(t.name)) return null;
    return ctx.tools.register({
      ...t,
      parameters: withYieldParams(compileParameters(t.parameters || {}), INPUT_TOOLS.has(t.name)),
      output: t.output || textOutput,
      execute: async (...args) => {
        LAST_AMBIG = null;
        const t0 = Date.now();
        const a0 = (args[0] && typeof args[0] === 'object') ? args[0] : {};
        // 这一轮只要碰了这台电脑就算“在用”：指挥台要靠这个信号才会自动出现。
        // 用 markWork 而不是 pulse —— 读屏这类动作不该让状态条一直闪。
        try { markWork(); } catch {}
        // 状态条从“这一步开始”就亮着，而不是只在某个具体动作那一瞬间闪一下：
        // 读屏、等窗口这类慢动作中间不会黑着，用户才看得见它在干活。
        try { beginWork('正在' + (HUMAN_VERB[t.name] || '操作电脑')); } catch {}
        // 这次调用里的零散日志先攒着，收尾时合成一条（一次操作 = 一行日志）。
        try { beginCall(t.name); } catch {}
        const blockedByUser = await yieldGate(t.name, a0);
        if (blockedByUser) {
          LAST_AMBIG = null;
          try { endCall({ tool: t.name, ok: false, blocked: 'user', ms: Date.now() - t0, args: briefArgs(a0) }); } catch {}
          try { endWork(); } catch {}
          return attachSteer(blockedByUser);
        }
        let out;
        try {
          const value = await (t.lock ? withBusy(t.name, () => t.execute(...args)) : t.execute(...args));
          if (INPUT_TOOLS.has(t.name)) { try { markOwnInput(); } catch {} }
          // plain() 是一次 JSON 往返：工具要是返回了 undefined 或者函数，这里会抛，
          // 宿主那侧只会看到 “value must be an object”，根本不知道是哪个工具出了什么事。
          out = plain(value);
        } catch (e) {
          out = { ok: false, error: 'internal error in ' + t.name + ': ' + String((e && e.message) || e) };
        }
        if (!out || typeof out !== 'object' || Array.isArray(out)) {
          const raw = out;
          out = { ok: raw !== undefined && raw !== null, tool: t.name };
          if (raw !== undefined && raw !== null) out.result = typeof raw === 'string' ? raw : String(raw);
          else out.error = 'internal: ' + t.name + ' returned no value';
        }
        // 第一次动手时提示一次怎么叫停（只在第一次，标记存在 firstrun.json）。
        if (INPUT_TOOLS.has(t.name)) firstRunNotice();
        // 让用户能核查：这次是靠控件文字（UIA）、靠截图识字（OCR）、还是靠看图定坐标。
        if (out && typeof out === 'object' && LAST_YIELD_WAITED > 120) { out.yielded = { waitedMs: LAST_YIELD_WAITED, note: '我等你停手之后才动手的' }; }
        // 失败/被拦时，附一段“发生了什么 + 为什么 + 你该做什么”，并在状态条上直接说要做的事。
        if (out && typeof out === 'object' && (out.ok === false || out.blocked || out.verifyFailed) && !out.explain) {
          const ex = explainFailure(out);
          if (ex) {
            out.explain = ex;
            if (ex.needFromUser) out.needFromUser = ex.needFromUser;
            try { pulse(shortNotice(ex) || ex.title, { tone: 'need-help', sub: ex.todo.slice(0, 30) }); } catch {}
            try { logTool(t.name, { ok: false, why: ex.title, needFromUser: ex.needFromUser || null }); } catch {}
          }
        }
        if (out && typeof out === 'object' && out.evidence === undefined) {
          const ev = evidenceOf(out, t.name);
          if (ev) out.evidence = ev;
        }
        // expect：动手之后必须“看见”结果才算成功。
        // 没有这一步，工具会说 ok:true 而屏幕上什么都没发生——测试全绿、实际没做事。
        const want = args[0] && args[0].expect;
        if (want && out && typeof out === 'object' && out.ok !== false && t.name !== 'desktop_read') {
          const v = verifyOutcome(out, want, { region: args[0].expectRegion });
          out.verify = v;
          if (!v.ok) {
            out.ok = false;
            out.verifyFailed = true;
            out.error = 'the action ran, but the expected text "' + (Array.isArray(want) ? want.join(' / ') : Strings(want)) + '" is not on screen afterwards';
            out.hint = '现在窗口上是这些字（节选）：' + Strings(v.snippet) + '。如果这是对的，说明你的 expect 写错了；如果不对，说明这一步没生效。想只看某个区域就把 expectRegion 写成 {x,y,w,h}（屏幕坐标）。';
          }
        }
        if (LAST_AMBIG && out && typeof out === 'object' && out.ok !== false) {
          out.windowAmbiguous = LAST_AMBIG.candidates;
          out.windowUsed = LAST_AMBIG.used;
          const note = LAST_AMBIG.count + ' windows match "' + LAST_AMBIG.spec + '"; used hwnd ' + LAST_AMBIG.used.hwnd + ' (' + LAST_AMBIG.used.title + '). Pass an exact hwnd to target another one.';
          out.hint = out.hint ? out.hint + ' | ' + note : note;
          LAST_AMBIG = null;
        }
        // 统一收一条操作日志：这次调用里各分支记的明细并进 steps，一次操作只写一行。
        try {
          const entry = endCall({ tool: t.name, ok: out.ok !== false, ms: Date.now() - t0, args: briefArgs(a0), at: out.at || null });
          if (entry && entry.logged === false) out.logError = entry.logError;
        } catch {}
        try { endWork(); } catch {}
        return attachSteer(out, t.name);
      },
    });
  };

  // DPI 感知必须在任何截图 / 坐标计算之前执行，否则 125%/150% 缩放下坐标全偏
  const dpiState = initDpi();
  // 启动时清掉旧版本泄漏的 OCR 临时目录（issue #2），只删 1 小时前的
  try { sweepOcrTemps(3600_000); } catch {}

  /** 把 PNG 交给宿主 attachments：render 里用 { type:'image', attachment } 让模型直接看到图，省一次 read_image */
  const attach = async (png, name) => {
    try {
      if (!ctx.attachments || typeof ctx.attachments.saveImage !== 'function') return null;
      const ref = await ctx.attachments.saveImage({ data: png, mediaType: 'image/png', name: name || 'desktop-' + Date.now() + '.png' });
      return { attachmentId: ref.attachmentId, mediaType: ref.mediaType || 'image/png', bytes: ref.bytes, width: ref.width, height: ref.height };
    } catch { return null; }
  };
  const imageOutput = {
    schema: outSchema,
    render: (_a, v) => {
      const parts = [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }];
      if (v && v.image) parts.push({ type: 'image', attachment: v.image });
      return parts;
    },
  };
  /** 上一帧哈希：同一窗口画面没变就不重复发图，省 token */
  const lastFrame = new Map();

  reg({
    name: 'desktop_windows',
    description: 'List top-level Windows desktop windows with hwnd, pid, title, bounds and visibility. Use it to discover the exact window to capture, read, click or type into. Filter by title substring and/or restrict to on-screen windows.',
    parameters: {
      filter: { type: 'string', description: 'Only windows whose title contains this text (case-insensitive).' },
      onScreenOnly: { type: 'boolean', description: 'Only windows that are both on screen and visible (default: list every window that sits on a monitor, which is what you can actually act on).' },
      minWidth: { type: 'number', description: 'Only windows at least this wide (default 0).' },
      limit: { type: 'number', description: 'Maximum rows to return (default 40).' },
      protected: { type: 'boolean', description: 'Also find system dialogs that cannot be enumerated normally (「打开方式」等)。默认关，因为要网格扫描，慢 3-5 倍。' },
    },
    async execute({ filter, onScreenOnly, minWidth, limit, protected: wantProtected }) {
      const vs0 = virtualScreen();
      const all = win32.listWindows(wantProtected === true
        ? { minW: Math.max(minWidth || 0, 60), scan: true, screenW: vs0.w, screenH: vs0.h }
        : { minW: Math.max(minWidth || 0, 60) });
      const vs = virtualScreen();
      const onScreen = (w) => w.bounds.x < vs.w && w.bounds.x + w.bounds.width > 0 && w.bounds.y < vs.h && w.bounds.y + w.bounds.height > 0;
      const f = filter ? String(filter).toLowerCase() : '';
      const seen = new Set();
      const SHELL = /^(TextInputHost|LockApp|NVIDIA Overlay|SearchHost|StartMenuExperienceHost|ShellExperienceHost|explorer|TabTip|ArmouryCrate\.UserSessionHelper)\.exe$/i;
      // 各家硬件/输入法留下的隐形辅助窗口，标题里常带这些词
      const NOISE_TITLE = /(hidden window|shell handwriting|gpu mode|msctfime|default ime|IME|SysShadow|Program Manager$)/i;
      const dupTitles = new Set();
      const rows = all
        .filter((w) => (!f || (w.title || '').toLowerCase().includes(f)) && (String(w.title || '').trim() !== '' || w.protectedWin) && w.bounds.width >= Math.max(minWidth || 0, 60) && w.bounds.height >= 40 && !SHELL.test(w.app || '') && !NOISE_TITLE.test(w.title || '') && (w.iconic || onScreen(w)) && (onScreenOnly === true ? w.visible : true) && w.visible && !seen.has(w.hwnd) && seen.add(w.hwnd))
        // 最小化的窗口排在后面：它们还开着（可以被 restore），但眼下看不见
        .sort((a, b) => (a.iconic ? 1 : 0) - (b.iconic ? 1 : 0) || (b.title ? 1 : 0) - (a.title ? 1 : 0) || b.bounds.width * b.bounds.height - a.bounds.width * a.bounds.height)
        .slice(0, (limit || 40) * 3)
        .sort((a, b) => {
          // 同一个标题常出现两条：ApplicationFrameHost 的壳 + 真正应用。留更“实”的那条。
          const ka = (a.app === 'ApplicationFrameHost.exe' ? 1 : 0) + (a.iconic ? 1 : 0);
          const kb = (b.app === 'ApplicationFrameHost.exe' ? 1 : 0) + (b.iconic ? 1 : 0);
          return ka - kb || b.bounds.width * b.bounds.height - a.bounds.width * a.bounds.height;
        })
        .filter((w) => {
          const k = (w.title || '').trim().toLowerCase();
          if (!k) return true;
          if (dupTitles.has(k)) return false;
          dupTitles.add(k);
          return true;
        })
        .slice(0, limit || 40)
        .map((w) => ({ hwnd: w.hwnd, pid: w.pid, app: w.app, title: w.title || (w.protectedWin ? '系统对话框' : ''), bounds: w.bounds, visible: w.visible, z: w.z, foreground: !!w.foreground, ...(w.protectedWin ? { protected: true, hint: '系统保护的对话框：读不到标题。直接用 window 传这个 hwnd、或 window:"系统对话框"、或它的进程名，就能截图/读字/点击' } : {}), ...(w.iconic ? { minimized: true, hint: 'minimized — desktop_window{action:"restore"} to bring it back' } : {}) }));
      const browsers = rows.filter((w) => isBrowserApp(w.app)).map((w) => ({ hwnd: w.hwnd, app: w.app, title: w.title }));
      const out = { ok: true, count: rows.length, windows: rows };
      if (browsers.length) {
        out.browsers = browsers;
        out.browserHint = 'Browsers are open. For web pages use the built-in browser tools (dsh_browser_*) instead of clicking pixels: they read the page structure, keep working while the window is in the background, and do not steal the mouse. Drive the browser UI itself with desktop_* only when the built-in tools cannot (download dialogs, extensions, bookmarks).';
      }
      return out;
    },
  });

  reg({
    name: 'desktop_capture',
    description: 'Capture a window (or a screen region) with in-process GDI BitBlt and RETURN THE PICTURE ITSELF as an image block, with a coordinate ruler drawn on it (top edge = x, left edge = y). Read the numbers straight off the picture. rectKind says whose pixels they are: "window" (title bar included, the usual window capture), "client" (page only) or "screen"; note gives the exact formula to a screen point, and clientOriginScreen/clientOffsetInRect make desktop_click client coordinates easy. Also returns the image-to-client scale (and a file path only when you ask for one). A repeated capture of an unchanged window returns unchanged=true and skips the image to save tokens.',
    output: imageOutput,
    parameters: {
      window: { type: 'string', description: 'Target window: hwnd (number as string) or a title substring. Omit to capture the whole desktop (all monitors) or the region given by x/y/width/height. Region parameters apply only when no window is named.' },
      desktop: { type: 'boolean', description: 'Capture the whole desktop (all monitors). This is the default when window is omitted and width/height are not given.' },
      path: { type: 'string', description: 'Optional absolute PNG output path. Nothing is written unless you pass path or saveFile:true.' },
      saveFile: { type: 'boolean', description: 'Write the PNG into the temp folder and return its path (default false).' },
      maxDim: { type: 'number', description: 'Downscale so the longest side is at most this many pixels (default 1400; pass 0 for full resolution).' },
      ruler: { type: 'boolean', description: 'Draw the coordinate ruler (default true).' },
      raw: { type: 'boolean', description: 'Skip the ruler and return the picture exactly as captured — use this for material you keep (avatars, previews, screenshots to hand over). Same as ruler:false.' },
      image: { type: 'boolean', description: 'Attach the picture to the reply (default true).' },
      force: { type: 'boolean', description: 'Return the image even when the frame is identical to the previous capture of this window.' },
      x: { type: 'number', description: 'Region left in screen pixels. Only used for a region capture: ignored when window is given or desktop=true.' },
      y: { type: 'number', description: 'Region top in screen pixels. Ignored when window is given or desktop=true.' },
      width: { type: 'number', description: 'Region width in screen pixels. Ignored when window is given or desktop=true — a window capture always covers the whole window client area.' },
      height: { type: 'number', description: 'Region height in screen pixels. Ignored when window is given; use maxDim/desktop cropping on your side for a sub-region.' },
    },
    async execute({ window, desktop, path, saveFile, maxDim, ruler, raw, image, force, x, y, width, height }) {
      let img, rect, key, hwndW = 0, rectKind = 'screen';
      if (window === undefined || window === null || window === '') {
        const w = Number(width || 0), h = Number(height || 0);
        if (desktop === true || (!w && !h)) {
          // 整块桌面（多屏虚拟屏）——最常见的“不开窗先看一眼”用法，不应报错
          const vs = virtualScreen();
          if (!vs.w || !vs.h) throw new Error('desktop_capture: could not read the virtual screen size');
          img = grabScreen(vs.x, vs.y, vs.w, vs.h);
          rect = { x: vs.x, y: vs.y, w: vs.w, h: vs.h };
          key = 'screen:' + [vs.x, vs.y, vs.w, vs.h].join(',');
        } else {
          if (!w || !h) throw new Error('desktop_capture needs a window, or width and height for a region');
          img = grabScreen(Number(x || 0), Number(y || 0), w, h);
          rect = { x: Number(x || 0), y: Number(y || 0), w, h };
          key = 'region:' + [rect.x, rect.y, rect.w, rect.h].join(',');
        }
      } else {
        const w = resolveWindowDefault(window);
        if (!w) throw new Error('window not found: ' + window);
        hwndW = Number(w.hwnd);
        const st0 = win32.windowState(w.hwnd);
        if (st0 && st0.minimized) {
          throw new Error('window "' + String(w.title || w.hwnd) + '" is minimized, so it cannot be captured. Restore it first: desktop_window{action:"restore"}.');
        }
        // 先让窗口自己画一份：屏幕抓取在被别的窗口盖住时会截到“别人”，
        // 之后的读字/点坐标就全错位了——这是最容易让人以为“插件抽风”的地方。
        let printed = null;
        try { printed = grabWindowPng(w.hwnd, 0); } catch {}
        if (printed && printed.png) {
          rect = printed.rect || windowClientRect(w);
          rectKind = 'window';
          const dec = decodePng(printed.png);
          // decodePng 给的是 RGBA 的 data，绘制标尺用的是 RGB 的 rgb，这里转一下
          const rgb = Buffer.alloc(dec.width * dec.height * 3);
          if (dec.channels === 3) { dec.data.copy(rgb); }
          else { for (let i = 0, j = 0; i < dec.data.length; i += 4, j += 3) { rgb[j] = dec.data[i]; rgb[j + 1] = dec.data[i + 1]; rgb[j + 2] = dec.data[i + 2]; } }
          img = { width: dec.width, height: dec.height, rgb };
          key = 'hwnd:' + hwndW;
        } else {
          rect = windowClientRect(w);
          rectKind = 'client';
          if (rect.w <= 0 || rect.h <= 0) throw new Error('window has no client area (minimized?)');
          img = grabScreen(rect.x, rect.y, rect.w, rect.h);
          key = 'hwnd:' + hwndW;
        }
      }
      const cap = Number(maxDim === undefined ? 1400 : maxDim) || 0;
      let out = img;
      if (cap && Math.max(img.width, img.height) > cap) {
        const s = cap / Math.max(img.width, img.height);
        out = downscaleImg(img, Math.max(1, Math.round(img.width * s)), Math.max(1, Math.round(img.height * s)));
      }
      const scaleX = out.width > 0 ? rect.w / out.width : 1;
      const scaleY = out.height > 0 ? rect.h / out.height : 1;
      if (ruler !== false && raw !== true) drawRuler(out, { scaleX, scaleY });
      const png = encodePng(out.width, out.height, out.rgb);
      const frameHash = hash(png);
      const same = !force && lastFrame.get(key) === frameHash;
      lastFrame.set(key, frameHash);
      // 只有明确要文件（path 或 saveFile:true）才落盘；否则一直往 %TEMP% 堆 png，用久了会占满盘
      let file = null;
      if (path || saveFile === true) {
        file = targetFile(path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, png);
      }
      // 一套坐标，一个说法：图像像素 → 除以 scale → 加上 rect 原点 = 屏幕坐标。
      // rectKind 说明 rect 是“窗口框”（含标题栏）还是“客户区”，以前统一写“CLIENT pixels”
      // 而实际拿到的是窗口框，于是按提示算出来的点整体偏上（浏览器约偏 96px）。
      const clientR = hwndW ? (() => { try { return windowClientRect({ hwnd: hwndW }); } catch { return null; } })() : null;
      const note = rectKind === 'window'
        ? 'Ruler numbers are WINDOW pixels (the title bar / tab strip is included, that is what was captured). Screen point = rect.x + imageX * scale.x, rect.y + imageY * scale.y (scale = window pixels per image pixel). For desktop_click x/y (which are CLIENT pixels) subtract clientOffsetInRect.'
        : rectKind === 'client'
          ? 'Ruler numbers are CLIENT pixels; rect is where that client area sits on screen. Screen point = rect.x + imageX * scale.x, rect.y + imageY * scale.y (scale = client pixels per image pixel).'
          : 'Ruler numbers are SCREEN pixels: rect is the captured area itself. Screen point = rect.x + imageX * scale.x, rect.y + imageY * scale.y (scale = screen pixels per image pixel).';
      const res = {
        ...(file ? { path: file } : {}), bytes: png.length, width: out.width, height: out.height,
        rect, rectKind, scale: { x: Number(scaleX.toFixed(4)), y: Number(scaleY.toFixed(4)) },
        ...(clientR && rectKind === 'window' ? {
          clientOriginScreen: { x: clientR.x, y: clientR.y },
          clientSize: { w: clientR.w, h: clientR.h },
          clientOffsetInRect: { x: clientR.x - rect.x, y: clientR.y - rect.y },
        } : hwndW && rectKind === 'client' ? { clientOriginScreen: { x: rect.x, y: rect.y }, clientSize: { w: rect.w, h: rect.h } } : {}),
        frameHash, unchanged: same,
        dpi: hwndW ? dpiForWindow(hwndW) : 96,
        displays: (() => { try { return monitors(); } catch { return undefined; } })(),
        note,
      };
      if (image !== false && !same) {
        const ref = await attach(png, 'desktop-' + Date.now() + '.png');
        if (ref) res.image = ref;
      }
      if (same) res.hint = 'Frame identical to the previous capture (unchanged=true) so the image was skipped; pass force:true to see it again.';
      return res;
    },
  });

  reg({
    name: 'desktop_read',
    description: 'Read the text of a window via Windows built-in OCR (Windows.Media.Ocr, offline) and return lines with their boxes. Optionally pass query to also return the best matching line — matching tolerates OCR confusions (形近字/繁体/漏字). Use the returned x/y/w/h with desktop_click to click precisely.',
    parameters: {
      window: { type: 'string', required: true, description: 'Target window: hwnd or a title substring.' },
      query: { type: 'string', description: 'Optional text to locate inside the OCR result; the response then includes match.' },
      maxDim: { type: 'number', description: 'Downscale before OCR to speed it up (default 1400).' },
      limit: { type: 'number', description: 'Maximum lines returned (default 80).' },
    },
    async execute({ window, query, maxDim, limit }) {
      const w = resolveWindowDefault(window);
      if (!w) throw new Error('window not found: ' + window);
      // 读字不需要抢前台：窗口内容用 PrintWindow 单独渲染（被盖住也能读到），
      // 抢前台会让用户正在看的界面突然跳走。
      try { readWindowText(w, { bands: 1 }); } catch {
        if (!ensureForeground(w.hwnd)) throw new Error('cannot read window "' + (w.title || w.hwnd) + '": it is not reachable and its content could not be rendered');
        await sleep(120);
      }
      const read = readWindowText(w, { bands: 4, maxDim: maxDim === undefined ? 1400 : Number(maxDim) || 0 });
      const lines = (read.lines || []).slice(0, limit || 80);
      // 坐标只有一套口径：每行的 x/y 都是“rect 内的像素”，屏幕坐标 = rect.x + x。
      // 以前只给 lines 不给 rect 的来源和放大倍数，使用者按截图尺寸换算就必然错（736x900 vs 1936x1048）。
      const crd = mappingOf(w, read);
      const out = { ok: true, window: w.hwnd, title: w.title, rect: read.rect, count: lines.length, ocrMs: read.ms, lines,
        coordinates: crd,
        evidence: { channel: 'ocr', how: '截图 + 系统自带离线 OCR', trusted: 'medium', note: '小字号中文可能认错字；要精确字符优先用 desktop_text' } };
      if (read.imageWidth && read.imageWidth < 1000) {
        out.warning = 'The image this OCR ran on is only ' + read.imageWidth + ' px wide, so small Chinese characters can be misread (形近字). If the text looks wrong, read a 1:1 region (desktop_capture with x/y/width/height) or use desktop_text.';
      }
      if (query) {
        const q = String(query).toLowerCase();
        const hit = lines.find((l) => String(l.text || '').toLowerCase().includes(q));
        out.match = hit || null;
      }
      return out;
    },
  });

  reg({
    name: 'desktop_click',
    description: 'Click inside a window. Target by ref (the number desktop_look printed — cheapest and least error-prone), by name (exact accessibility name, re-located live), by control=N (index from desktop_tree), by text (OCR locates it), or by pixel/fractional coordinates. The window is focused first, a bare ALT unlocks the Windows foreground lock, and the click is verified by screenshot comparison (retried once). Returns changed=false with a hint when the UI did not react.',
    parameters: {
      window: { type: 'string', description: 'Target window: hwnd or a title substring. Omit it and pass screenX/screenY to click an absolute screen point that belongs to no window — the taskbar, a tray icon, a floating widget.' },
      screenX: { type: 'number', description: 'Absolute screen X in pixels (taskbar, tray, anywhere). Use together with screenY and WITHOUT window.' },
      screenY: { type: 'number', description: 'Absolute screen Y in pixels. Use together with screenX and WITHOUT window.' },
      control: { type: 'number', description: 'Index from desktop_tree. Fast but goes stale when the tree changes; prefer ref or name.' },
      ref: { type: 'string', description: 'Control ref printed by the last desktop_look (e.g. "e7"). Cheapest and newest-aware: no extra tree read.' },
      name: { type: 'string', description: 'Exact UIA control name to click (case-insensitive). The control is located again at click time, so it does not go stale like control=N.' },
      role: { type: 'string', description: 'Optional control type filter for name, e.g. "Button", "MenuItem", "ListItem".' },
      match: { type: 'string', description: 'Name matching for name: exact (default) | substring.' },
      expect: { type: 'object', description: 'Optional identity guard for control: {role, name}. The click is refused when the control at that index no longer matches.' },
      text: { type: 'string', description: 'Text to locate via OCR and click its centre.' },
      x: { type: 'number', description: 'Client-area x in pixels, 0 = the left edge of the page/content (below the title bar), NOT the screen and NOT the window frame (alternative to text). The reply echoes at / clientRelative / clientOriginScreen so you can check the arithmetic.' },
      y: { type: 'number', description: 'Client-area y in pixels, 0 = the top edge of the page/content.' },
      fx: { type: 'number', description: 'Fractional x in 0..1 of the client area (alternative to x).' },
      fy: { type: 'number', description: 'Fractional y in 0..1 of the client area.' },
      dryRun: { type: 'boolean', description: 'Only compute and return where the click would land (at / clientRelative / windowRelative / hit), do not touch the mouse. Use it when a click missed and you want to check the coordinate maths first.' },
      snap: { type: 'string', enum: ['auto', 'off'], description: 'Coordinate clicks only (default auto). Before clicking an x/y/fx/fy point the tool asks Windows what is under that point; if it is a real control (button, checkbox, tab, link, list item) it clicks that control\'s guaranteed-clickable centre instead of the raw pixel, and reports hit. Set off to click the exact pixel.' },
      force: { type: 'boolean', description: 'Return ok even when no visual change was detected (and skip the covered-point check).' },
      restore: { type: 'boolean', description: 'Put the mouse cursor back where it was and give the foreground back to the window you were using, after clicking (default true).' },
      restoreWindow: { type: 'boolean', description: 'Allow bringing a MINIMIZED window back up before clicking (default false). The plugin never changes your window state on its own — ask the user first.' },
      expectTitle: { type: 'string', description: 'Safety pin: refuse unless the target window title contains this text. Use it when typing into a document that must be the right one (a wrong window means editing the wrong file).' },
      expectPid: { type: 'number', description: 'Safety pin: refuse unless the target window belongs to this process id.' },
      method: { type: 'string', description: 'How to activate a control found by name: "auto" (default — use the accessibility Invoke when the control supports it, which never moves the mouse), or "mouse" (always simulate a mouse click).' },
      keyboard: { type: 'boolean', description: 'Opt-in: for a system dialog that ignores synthetic mouse (blocked:"protected-window"), try to Tab to the OCR-located target and press Enter. Off by default because it moves the dialog focus.' },
    },
    lock: true,
    async execute({ window, screenX, screenY, control, ref, name, role, match, expect, text, x, y, fx, fy, force, restore, method, expectTitle, expectPid, keyboard, restoreWindow, dryRun, snap }) {
      // 命中测试的公共实现：给一个屏幕点，问 Windows「这里到底是什么控件」。
// 点这一点到底是什么控件：先问系统（FromPoint），问不出（WinUI3/Chromium 常常只回一个大容器）
// 就翻这个窗口的无障碍树，找“包含这一点、面积最小、确实是控件”的那个元素。
const TREE_CACHE = new Map();
function treeElements(hwnd, max) {
  const key = String(hwnd);
  const now = Date.now();
  const old = TREE_CACHE.get(key);
  if (old && now - old.at < 1500) return old.els;
  let els = [];
  try {
    const t = uiaTree(hwnd, { depth: 12, max: max || 400 });
    els = (t && t.elements) || [];
  } catch { els = []; }
  TREE_CACHE.set(key, { at: now, els });
  if (TREE_CACHE.size > 12) TREE_CACHE.delete(TREE_CACHE.keys().next().value);
  return els;
}
function resolveInTree(hwnd, px, py, refArea) {
  const els = treeElements(hwnd);
  let best = null;
  for (const e of els) {
    if (!e) continue;
    const r = e.rect || (Number.isFinite(e.w) && Number.isFinite(e.h) ? { x: e.x, y: e.y, w: e.w, h: e.h } : null);
    if (!r || !(r.w > 4) || !(r.h > 4)) continue;
    if (px < r.x || py < r.y || px >= r.x + r.w || py >= r.y + r.h) continue;
    const area = r.w * r.h;
    if (refArea && area > refArea * 0.45) continue;
    const c = classifyHit({ role: e.role, name: e.name, rect: r, patterns: e.pats || [], clickable: null, offscreen: !!e.offscreen }, refArea);
    if (!c.controlRole) continue;
    if (!best || area < best.area) best = { el: e, area, controlRole: c.controlRole, rect: r };
  }
  if (!best) return null;
  return {
    hit: {
      role: best.el.role, name: String(best.el.name || '').slice(0, 80), cls: best.el.cls || null, autoId: best.el.autoId || null,
      rect: best.rect, clickable: { x: best.rect.x + Math.round(best.rect.w / 2), y: best.rect.y + Math.round(best.rect.h / 2) },
      patterns: best.el.pats || [], offscreen: !!best.el.offscreen, area: best.area, container: false, fromTree: true,
    },
    snap: { x: best.rect.x + Math.round(best.rect.w / 2), y: best.rect.y + Math.round(best.rect.h / 2) },
  };
}
      // 真控件（按钮/复选框/标签页/链接/列表项）→ 给出它保证可点的中心，坐标吸附过去；
      // 大块容器（窗口/页面本身）→ 说明这里是空白，别当点到了东西。
      const hitOf = (px, py, refW, hwnd) => {
        const r = { hit: null, snap: null, blank: false };
        try {
          // 目标窗口不在前台时，FromPoint 问出来的是“压在前面的那个窗口”，照它吸附会点到别人身上。
          // 这种情况只查目标窗口自己的控件树。
          let fg = null;
          try { fg = win32.foregroundWindow(); } catch {}
          if (hwnd && fg !== null && String(fg) !== String(hwnd)) {
            let ta0 = 0;
            try {
              if (refW) { const cc = windowClientRect(refW); ta0 = cc.w * cc.h; }
              else { const v = virtualScreen(); ta0 = v.w * v.h; }
            } catch {}
            const t0 = resolveInTree(hwnd, px, py, ta0);
            if (t0) { r.hit = t0.hit; r.snap = t0.snap; r.blank = false; r.fromTree = true; }
            return r;
          }
          const hp = uiaPoint(px, py);
          if (!hp || hp.ok === false || !hp.role) return r;
          let refArea = 0;
          try {
            if (refW) { const c = windowClientRect(refW); refArea = c.w * c.h; }
            else { const v = virtualScreen(); refArea = v.w * v.h; }
          } catch {}
          const c = classifyHit(hp, refArea);
          r.hit = {
            role: hp.role, name: String(hp.name || '').slice(0, 80), cls: hp.cls || null, autoId: hp.autoId || null,
            rect: hp.rect || null, clickable: hp.clickable || null, patterns: hp.patterns || [], offscreen: !!hp.offscreen,
            area: c.area, container: c.container,
            ...(c.textArea ? { textArea: true } : {}),
          };
          if (c.snap) r.snap = c.snap;
          r.blank = c.blank;
          // 点到的是“一整个容器”或者什么都没认出来时，翻窗体的无障碍树再问一次：
          // WinUI3（Win11 记事本）和 Chromium 的 FromPoint 只肯回一大块 Group，靠树才能找到真按钮。
          if (!r.snap && hwnd) {
            let ta = 0;
            try {
              if (refW) { const cc = windowClientRect(refW); ta = cc.w * cc.h; }
              else { const v = virtualScreen(); ta = v.w * v.h; }
            } catch {}
            const t = resolveInTree(hwnd, px, py, ta);
            if (t) { r.hit = Object.assign({}, r.hit || {}, t.hit); r.snap = t.snap; r.blank = false; r.fromTree = true; }
          }
        } catch {}
        return r;
      };
      // 屏幕绝对坐标：任务栏 / 托盘 / 不属于任何窗口的浮层（issue #7）。
      // 这条路不需要 window，也不做“客户区”检查，只保证点在屏幕里。
      if (screenX !== undefined || screenY !== undefined) {
        let px = Number(screenX), py = Number(screenY);
        if (!Number.isFinite(px) || !Number.isFinite(py)) throw new Error('screenX and screenY must both be numbers (absolute screen pixels)');
        let vs = null;
        try { vs = virtualScreen(); } catch {}
        if (vs && (px < vs.x || py < vs.y || px >= vs.x + vs.w || py >= vs.y + vs.h)) {
          settle(false, '坐标在屏幕外');
          return { ok: false, error: 'screen point (' + px + ', ' + py + ') is outside the screen (screen is ' + vs.w + 'x' + vs.h + ' at ' + vs.x + ',' + vs.y + ')', at: { x: px, y: py } };
        }
        let owner = null;
        try { const o = win32.pointOwner(px, py); owner = o && o.root ? { hwnd: o.root } : null; } catch {}
        const H = snap === 'off' ? { hit: null, snap: null, blank: false } : hitOf(px, py, null, owner && owner.hwnd);
        const askedAt = { x: px, y: py };
        if (H.snap) { px = H.snap.x; py = H.snap.y; }
        if (dryRun === true) {
          return {
            ok: true, dryRun: true, via: 'screen', at: { x: px, y: py }, owner,
            ...(H.hit ? { hit: H.hit } : {}), ...(H.snap ? { snapped: true, askedAt } : {}), ...(H.blank ? { blankPoint: true } : {}),
            hint: 'dryRun: nothing was clicked. This is an absolute screen point, no window involved.' + (H.snap ? ' Hit test moved it to a control centre.' : '') + (H.blank ? ' That point is empty space.' : ''),
          };
        }
        const prev = (() => { try { return win32.cursorPos(); } catch { return null; } })();
        const probe = () => { try { return hash(grabScreen(px - 30, py - 30, 60, 60).rgb); } catch { return null; } };
        const before = probe();
        pulse('点一下（屏幕坐标）');
        win32.screenClick(px, py);
        await sleep(140);
        if (restore !== false && prev) { try { win32.setCursor(prev.x, prev.y); } catch {} }
        const after = probe();
        const changed = !!(before && after && before !== after);
        settle(true, '点了');
        return {
          ok: true, via: 'screen', at: { x: px, y: py }, owner, changed, verified: changed,
          ...(H.hit ? { hit: H.hit } : {}), ...(H.snap ? { snapped: true, askedAt } : {}), ...(H.blank ? { blankPoint: true } : {}),
          hint: changed ? 'The pixels under the point changed, so something reacted.' : 'The click was sent (nothing to verify against here — the pixels under the point did not change).',
        };
      }
      const w = resolveWindowDefault(window);
      if (!w) throw new Error('window not found: ' + window);
      const refused = refusalFor(w, 'desktop_click');
      assertExpected(w, expectTitle, expectPid);
      if (refused) return refused;
      const minGuard = minimizedGuard(w, restoreWindow, 'clicking');
      if (minGuard) return minGuard;
      const prevCursor = win32.cursorPos();
      const prevFg = win32.foregroundWindow();
      pulse('定位目标', { reset: true });
      // 注意：这里故意**先不抢前台**。以前一进来就把窗口抬到最前面，
      // 用户会觉得“它乱动我的屏幕”；而且窗口被别的程序盖着时，抬上来再点很可能点到别处。
      // 现在顺序是：算落点 → 检查落点上到底是谁 → 没人盖住才抢前台 → 点。
      let fgOk = null;
      const cap = captureWindow(w, 1400);
      const rect = cap.rect;
      let cx, cy, hitText = null, via = 'coords', uiaInfo = null, clicked = false;

      if (ref !== undefined && ref !== null && ref !== '') {
        const got = lookupRef(w.hwnd, ref);
        if (!got || got.error) {
          return { ok: false, error: (got && got.error) || 'ref not found', hint: 'Call desktop_look for this window, then click the ref it prints (e.g. "e7").' };
        }
        const r = got.hit.rect;
        if (!(r && r.w > 0 && r.h > 0)) return { ok: false, error: 'that control has no clickable rect', ref: got.hit.ref };
        cx = Math.round(r.x + r.w / 2);
        cy = Math.round(r.y + r.h / 2);
        hitText = got.hit.name;
        uiaInfo = { role: got.hit.role, ref: got.hit.ref };
        via = 'uia-ref';
      } else if (control !== undefined && control !== null) {
        const tree = uiaTree(w.hwnd, { depth: 6, max: 600 });
        const els = (tree.elements || []).map((e, i) => ({ index: i, role: e.role, name: e.name, rect: { x: e.x, y: e.y, w: e.w, h: e.h } }));
        const el = els[Number(control)];
        if (!el) return { ok: false, error: 'control index out of range', controlCount: els.length, hint: 'Run desktop_tree again for fresh indices.' };
        if (expect) {
          const wantName = typeof expect === 'string' ? expect : String(expect.name || '');
          const wantRole = typeof expect === 'object' && expect ? String(expect.role || '') : '';
          const nameOk = !wantName || String(el.name || '').toLowerCase().includes(wantName.toLowerCase());
          const roleOk = !wantRole || String(el.role || '') === wantRole;
          if (!nameOk || !roleOk) {
            return { ok: false, error: 'control identity mismatch', expected: (wantRole || '?') + ' "' + wantName + '"', actual: el.role + ' "' + el.name + '"', controlCount: els.length, hint: 'The layout changed since desktop_tree: re-read the tree, then click the new index.' };
          }
        }
        if (!(el.rect.w > 0 && el.rect.h > 0)) return { ok: false, error: 'control has no clickable rect', control: el };
        hitText = el.name;
        uiaInfo = { role: el.role, index: Number(control) };
        via = 'uia-index';
        cx = Math.round(el.rect.x + el.rect.w / 2);
        cy = Math.round(el.rect.y + el.rect.h / 2);
      } else if (name) {
        let found = findControl(w.hwnd, { name, role: role || '', matchMode: match || 'exact' });
        if (!found.ok || !found.rect) {
          // 网页里的元素常被 UIA 深度/过滤挡在外面：直接读一次页面元素表再匹配，
          // 这样“按名字点网页元素”就不用先猜坐标。
          try {
            const pg = uiaPage(w.hwnd, { max: 400 });
            const els = (pg && pg.elements) || [];
            const mm = String(match || 'exact').toLowerCase();
            const hay = (e) => String((e && e.name) || '');
            const want = String(name);
            const hit = mm === 'substring'
              ? els.find((e) => hay(e).toLowerCase().includes(want.toLowerCase()))
              : els.find((e) => hay(e).trim() === want.trim());
            if (hit && hit.rect && hit.rect.w > 0 && hit.rect.h > 0) {
              found = { ok: true, matched: hit.name, matchedRole: hit.role, rect: hit.rect, fromPage: true, candidates: null };
            }
          } catch {}
        }
        if (!found.ok || !found.rect) {
          return {
            ok: false,
            error: found.error || 'control not found',
            suggestions: found.suggestions,
            candidates: found.candidates,
            hint: 'Names come from desktop_tree{query}. Pass an exact name, or match:"substring" together with role to disambiguate.',
          };
        }
        // 能“按名字直接触发”的控件就别模拟鼠标：UWP（计算器/设置）刚抬起来时第一下点击
        // 常被窗口激活吃掉，而 Invoke 是确定性的、也不抢鼠标。
        // 子串匹配可能悄悄点中“相似但危险”的控件（实测：点「加」命中了「记忆加法」，
        // 点「清除」命中了「清除所有记忆」）。多个候选时先让调用方确认，不替它猜。
        const candNames = (found.candidates || []).map((c) => String(c.name || '')).filter(Boolean);
        const others = candNames.filter((n2) => n2 !== found.matched);
        if (others.length && force !== true) {
          return {
            ok: false,
            ambiguous: true,
            error: '"' + name + '" matches ' + candNames.length + ' controls: ' + candNames.slice(0, 6).map((n2) => '「' + n2 + '」').join(' / ') + '. Nothing was clicked.',
            candidates: candNames.slice(0, 8),
            hint: '传完整名字（exact），或加 role 缩小范围，或 match:"exact"。确实要点找到的那个，传 force:true。',
          };
        }
        const roleStr = String(found.matchedRole || '');
        const safeInvokeRole = !roleStr || /Button|MenuItem|ListItem|TabItem|CheckBox|RadioButton|Hyperlink/i.test(roleStr);
        // 页面元素不一定支持 Invoke（UIA 的深度/桥接有限），直接按坐标点它的中心更稳。
        const how = String(found.fromPage ? 'mouse' : (method || 'auto')).toLowerCase();
        if (safeInvokeRole && how !== 'mouse') {
          try {
            const inv = uiaAct(w.hwnd, { match: found.matched, action: 'invoke', matchMode: 'exact', depth: 8, role: roleStr });
            if (inv && inv.ok && inv.done !== false) {
              settle(true, '按名字触发了「' + found.matched + '」');
              const out0 = {
                ok: true, window: w.hwnd, title: w.title, text: found.matched,
                control: { role: found.matchedRole, name: found.matched, matchKind: found.matchKind },
                at: found.rect ? { x: found.rect.x + Math.round(found.rect.w / 2), y: found.rect.y + Math.round(found.rect.h / 2) } : null,
                changed: true, via: 'uia-invoke', method: 'invoke',
                observe: { comparable: false, changed: true, note: '用无障碍接口直接触发，没有动鼠标；这类控件不走像素比对。' },
                evidence: { channel: 'uia', how: '无障碍接口 Invoke（不移动鼠标）', trusted: 'high' },
                hint: null,
              };
              logTool('desktop_click', { hwnd: w.hwnd, via: 'uia-invoke', name: found.matched });
              return out0;
            }
          } catch {}
        }
        const r = found.rect;
        if (!(r.w > 0 && r.h > 0)) return { ok: false, error: 'control has no clickable rect', control: found };
        cx = Math.round(r.x + r.w / 2);
        cy = Math.round(r.y + r.h / 2);
        hitText = found.matched;
        uiaInfo = { role: found.matchedRole, name: found.matched, matchKind: found.matchKind };
        via = 'uia-name';
      } else if (text) {
        // 小字号的系统对话框（打开方式、UAC 提示）在 1.5 倍下 OCR 经常漏字，
        // 找不到就按 2.5 倍再试一次；命中即用，最多多花一次 OCR 的时间。
        // 1.5 倍漏字时换 2 倍（实测 2 倍最稳，2.5/3 反而更差：Windows OCR 会自己缩图）。
        // 先问无障碍树：浏览器/Electron 里按钮往往有名字，按名字点比 OCR 像素定位准得多
        //（实测在网页里点“提交作答”时，OCR 会点偏到别处却照样报“有变化”）。
        try {
          const byName = findControl(w.hwnd, { name: text, matchMode: 'substring', depth: 6 });
          const cand = byName && byName.matched ? byName : (byName && byName.candidates && byName.candidates[0]) || null;
          if (cand && cand.rect && cand.rect.w > 0 && cand.rect.h > 0) {
            cx = Math.round(cand.rect.x + cand.rect.w / 2);
            cy = Math.round(cand.rect.y + cand.rect.h / 2);
            hitText = cand.matched;
            uiaInfo = { role: cand.matchedRole, name: cand.matched, matchKind: cand.matchKind };
            via = 'uia-name';
            clicked = true;
          }
        } catch {}
        const tried = [];
        let res = null;
        let hit = null;
        // 实测 2 倍最稳（1.5 常漏小字，2.5/3 反而更差：Windows OCR 自己会缩图）。
        // 先试最稳的那档，命中就少跑两次 OCR，一次点击能省 0.5~1 秒。
        for (const sc of clicked ? [] : [2, 1.5, 2.5]) {
          try {
            const r = ocrBuffer(cap.png, { scale: sc, prep: true });
            tried.push(sc);
            if (!res) res = { lines: [] };
            if (r.lines) res.lines = res.lines.concat(r.lines);
            const h = findLine(r, text);
            if (h) { res = r; hit = h; break; }
          } catch {}
        }
        if (!hit && !clicked) {
          const uia = (() => { try { const t = uiaTree(w.hwnd, { depth: 5, max: 80 }); return (t.elements || []).filter((e) => e.pats && e.pats.length && e.name).map((e, i) => i + ':' + e.role + ':' + e.name); } catch { return []; } })();
          return { ok: false, error: 'text not found', tried: text, lines: (res.lines || []).slice(0, 14).map((l) => l.text), uiaCandidates: uia.slice(0, 12), hint: uia.length ? 'OCR missed it, but this window exposes UIA controls: use desktop_tree + desktop_click{control,expect} instead.' : 'Neither OCR nor UIA found it: run desktop_read to see what the window actually shows.' };
        }
        if (!clicked) {
          const kx = cap.width ? rect.w / cap.width : 1;
          const ky = cap.height ? rect.h / cap.height : 1;
          cx = rect.x + Math.round((hit.x + hit.w / 2) * kx);
          cy = rect.y + Math.round((hit.y + hit.h / 2) * ky);
          hitText = hit.text;
          via = 'ocr';
        }
        // 记一笔：下一步 desktop_type 如果没点名控件，就在这个点再点一次把焦点放进去。
        // （浏览器的网页输入框常常不在 UIA 树里，只能靠“刚才点的那一下”）
        if (via === 'ocr') LAST_FIELD = { hwnd: w.hwnd, x: cx, y: cy, at: Date.now(), label: String(hit.text || '').slice(0, 30) };
      } else if (fx !== undefined || fy !== undefined) {
        // 比例是相对「客户区」的，不是相对整个窗口：标题栏、标签栏不该算进去。
        const cr = windowClientRect(w);
        cx = cr.x + Math.round(clamp01(fx ?? 0.5) * cr.w);
        cy = cr.y + Math.round(clamp01(fy ?? 0.5) * cr.h);
        via = 'fraction';
      } else if (x !== undefined && y !== undefined) {
        // x/y 一直是按「客户区像素」写的（参数说明、文档都是），但代码以前拿窗口矩形算，
        // 于是浏览器窗口上所有点击都整体偏上 ~96px（标题栏 + 标签栏的高度）。
        const cr = windowClientRect(w);
        const px = Number(x), py = Number(y);
        if (!Number.isFinite(px) || !Number.isFinite(py)) throw new Error('x/y must be numbers (client-area pixels)');
        if (px < 0 || py < 0 || px >= cr.w || py >= cr.h) {
          settle(false, '坐标不在窗口里');
          return {
            ok: false,
            error: 'client point (' + px + ', ' + py + ') is outside the client area (' + cr.w + 'x' + cr.h + ')',
            window: w.hwnd, title: w.title,
            clientOriginScreen: { x: cr.x, y: cr.y }, clientSize: { w: cr.w, h: cr.h },
            hint: 'x/y are pixels inside the window content (below the title bar): (0,0) is the top-left of the page, (' + (cr.w - 1) + ',' + (cr.h - 1) + ') the bottom-right. A screen point (sx,sy) becomes x = sx - ' + cr.x + ', y = sy - ' + cr.y + '.',
          };
        }
        cx = cr.x + px;
        cy = cr.y + py;
        via = 'point';
      } else {
        throw new Error('desktop_click needs control, name, text, fx/fy, or x/y');
      }

      // ---- 命中测试：这一点到底落在谁身上？（通用“点不准”的解药） ----
      let hitInfo = null;
      let snapped = false;
      let blankPoint = false;
      const rawPoint = { x: cx, y: cy };
      if ((via === 'point' || via === 'fraction') && snap !== 'off') {
        const H = hitOf(cx, cy, w, w && w.hwnd);
        hitInfo = H.hit;
        if (H.snap) { cx = H.snap.x; cy = H.snap.y; snapped = true; }
        blankPoint = H.blank;
      }

      // 只看不算：把坐标换算结果原样交回去，不动鼠标。调坐标、写测试、排查“点偏了”都用它。
      if (dryRun === true) {
        const cr0 = (() => { try { return windowClientRect(w); } catch { return null; } })();
        return {
          ok: true, dryRun: true, window: w.hwnd, title: w.title, text: hitText, control: uiaInfo, via,
          at: { x: cx, y: cy },
          clientOriginScreen: cr0 ? { x: cr0.x, y: cr0.y } : null,
          clientSize: cr0 ? { w: cr0.w, h: cr0.h } : null,
          clientRelative: cr0 ? { x: cx - cr0.x, y: cy - cr0.y } : null,
          windowRelative: { x: cx - (rect ? rect.x : 0), y: cy - (rect ? rect.y : 0) },
          ...(hitInfo ? { hit: hitInfo } : {}),
          ...(snapped ? { snapped: true, askedAt: rawPoint } : {}),
          ...(blankPoint ? { blankPoint: true } : {}),
          ...(hitInfo && hitInfo.container ? { containerPoint: true } : {}),
          hint: 'dryRun: nothing was clicked. "at" is the final screen point it would have used' + (snapped ? ' (moved to the control centre that hit test reported).' : '.') + (blankPoint ? ' That point is empty space, not a control.' : ''),
        };
      }

      // 落点被别的程序挡住时先别点（通知、弹窗、别的窗口盖上来最常出这种事）
      if (force !== true) {
        const owner = win32.pointOwner(cx, cy);
        if (owner.root && owner.root !== w.hwnd) {
          let samePid = false, covering = null, known = false;
          try {
            const all = win32.listWindows({ onScreenOnly: true, scan: true });
            const hitWin = all.find((x) => x.hwnd === owner.root || x.hwnd === owner.hwnd);
            if (hitWin) {
              known = true;
              samePid = hitWin.pid === w.pid;
              covering = { hwnd: hitWin.hwnd, app: hitWin.app, title: hitWin.title };
            }
          } catch {}
          // 查不到归属窗口时不再拒绝：Qt/自绘应用（微信搜索结果、右键菜单）的浮层
          // 往往是独立窗口、属性读不到，硬拦会让正常点击全部失败。
          // 只有“盖住落点的是别的前台窗口”才放行去抢前台（那本来就是切换窗口的正常动作）；
          // 如果盖住它的是置顶浮层/弹窗（自己不在前台），抢前台也盖不过它，这时直接拒绝，别乱点。
          // 只有“盖住落点的是别的程序、而且它是置顶窗口”才拒绝：
          // 置顶浮层（播放器小窗、NVIDIA/录屏提示、公告弹窗）抢前台也盖不过它，点了就是点别人。
          // 普通窗口之间的遮挡属于正常切换窗口，抬上来就能点，不该报错。
          const covIsTopmost = !!(covering && covering.hwnd && (() => { try { return (Number(win32.exStyle(covering.hwnd)) & 0x00000008) !== 0; } catch { return false; } })());
          if (known && !samePid && covIsTopmost) {
            settle(false, '落点被挡住');
            return {
              ok: false, blocked: 'POINT_COVERED', window: w.hwnd, title: w.title,
              at: { x: cx, y: cy }, covering, via,
              hint: 'Another program covers that point (a popup, notification or another window). Close it, or click by name instead of coordinates, or pass force:true to click anyway.',
            };
          }
        }
      }
      if (fgOk === null) {
        fgOk = ensureForeground(w.hwnd);
        // 固定 120ms 对 UWP（计算器/设置）不够：窗口刚抬起来时第一下点击常被“激活”吃掉。
        // 改成等它真的拿到键盘焦点再点（拿不到就退回 220ms 等待）。
        try { win32.waitFocusReady(w.hwnd, 420); } catch { await sleep(220); }
        // 抢完前台再确认一次：落点必须还是我们的窗口（否则说明有置顶窗口盖着）
        try {
          const now = win32.pointOwner(cx, cy);
          if (now.root && now.root !== w.hwnd) {
            const stillOther = (() => { try { const all = win32.listWindows({ scan: true }); const hit2 = all.find((x) => Number(x.hwnd) === Number(now.root)); return hit2 && Number(hit2.pid) !== Number(w.pid) ? hit2 : null; } catch { return null; } })();
            if (stillOther) {
              settle(false, '落点仍被盖住');
              return {
                ok: false, blocked: 'POINT_COVERED', window: w.hwnd, title: w.title, at: { x: cx, y: cy }, via,
                covering: { hwnd: stillOther.hwnd, app: stillOther.app, title: stillOther.title, z: stillOther.z },
                hint: '那一块屏幕现在属于 ' + (stillOther.app || '别的程序') + '（它盖在最上面）。我不会去点别人的窗口；把目标窗口切到前面，或换成按名字点（desktop_click{name}），或 force:true 强行点。',
              };
            }
          }
        } catch {}
      }
      if (!fgOk) {
        const posted = win32.postClick(cx, cy);
        await sleep(350);
        return { ok: posted, window: w.hwnd, title: w.title, text: hitText, control: uiaInfo, at: { x: cx, y: cy }, changed: null, retried: false, via: 'postmessage', hint: 'Could not take the foreground: the click was posted to the window instead (menus may ignore it). Activate the window manually or add force.' };
      }
      pulse('点击 ' + (hitText ? '「' + hitText + '」' : '(' + cx + ', ' + cy + ')'));
      const probe = { x: Math.max(0, cx - 60), y: Math.max(0, cy - 40), w: Math.min(520, rect.x + rect.w - cx + 60), h: Math.min(420, rect.y + rect.h - cy + 40) };
      const before = hash(grabPng(probe.x, probe.y, probe.w, probe.h).png);
      const sigBefore = treeSignature(w.hwnd);
      let retried = false;
      let relocated = false;
      let attempts = 0;
      // 系统对话框（「打开方式」之类）第一次点常常只被用来激活窗口，
      // 实测要连着点 3 次才真的按到按钮，所以这里多点几次再判失败。
      // 点两下就够了。以前最多点 5 下，用户看到的就是“乱点一通”。
      const maxAttempts = w.protectedWin ? 3 : 2;
      // 点不中时给几组小偏移：OCR 的框中心常偏几像素，系统对话框就差这点距离
      const jitter = [[0, 0], [0, 8], [0, -8], [6, 0], [0, 14]];
      let after = before;
      for (let i = 0; i < maxAttempts; i++) {
        if (i > 0) retried = true;
        // 点之前确认“这一下还是落在目标窗口上”：窗口被移动/被别的程序盖住时，宁可停下来报错
        try {
          const own = win32.pointOwner(cx + jitter[i % jitter.length][0], cy + jitter[i % jitter.length][1]);
          if (own.root && own.root !== w.hwnd) {
            const other = (() => { try { const all = win32.listWindows({ scan: true }); const h2 = all.find((x) => Number(x.hwnd) === Number(own.root)); return h2 && Number(h2.pid) !== Number(w.pid) ? h2 : null; } catch { return null; } })();
            if (other) {
              settle(false, '准备点击时落点已不在目标窗口');
              return {
                ok: false, blocked: 'POINT_COVERED', window: w.hwnd, title: w.title, at: { x: cx, y: cy }, via,
                covering: { hwnd: other.hwnd, app: other.app, title: other.title, z: other.z },
                changed: false,
                hint: '点击前那一刻，屏幕上那个位置属于 ' + (other.app || '别的程序') + '。窗口可能刚被移动或被置顶窗口盖住；先 desktop_look 确认目标仍在原位，或用 window 重新指定。',
              };
            }
          }
        } catch {}
        win32.screenClick(cx + jitter[i % jitter.length][0], cy + jitter[i % jitter.length][1], { settle: i === 0 ? 55 : 90 });
        attempts++;
        await sleep(i === 0 ? 200 : 260);
        after = await settleHash(probe, before);
        if (after !== before) break;
        // 坐标点没反应，但命中测试说那里其实是控件：改成控件的可点中心再点一次。
        // （典型场景：点在按钮边缘的圆角外、或点在了没有命中区的空白 padding 上）
        if (i === 0 && !snapped && worthRetry(hitInfo)) {
          const nx = hitInfo.clickable.x, ny = hitInfo.clickable.y;
          if (Math.abs(nx - cx) > 2 || Math.abs(ny - cy) > 2) {
            cx = nx; cy = ny; snapped = true;
            continue;
          }
        }
        // 还不动 & 是按文字点的：界面可能刚挪过位置，重新 OCR 一次再点（而不是傻点老坐标）
        if (i === 0 && text && via === 'ocr' && !relocated) {
          try {
            const cap2 = captureWindow(w, 1400);
            const res2 = ocrBuffer(cap2.png, { scale: 1.5, prep: true });
            const hit2 = findLine(res2, text);
            if (hit2) {
              const kx2 = cap2.width ? cap2.rect.w / cap2.width : 1;
              const ky2 = cap2.height ? cap2.rect.h / cap2.height : 1;
              const nx = cap2.rect.x + Math.round((hit2.x + hit2.w / 2) * kx2);
              const ny = cap2.rect.y + Math.round((hit2.y + hit2.h / 2) * ky2);
              if (Math.abs(nx - cx) > 3 || Math.abs(ny - cy) > 3) {
                pulse('位置变了，重新定位后点击');
                cx = nx; cy = ny; relocated = true;
              }
            }
          } catch {}
        }
      }

      let changed = before !== after;
      let changedBy = changed ? 'pixels' : null;
      // 光标停在按钮上本身就会让像素变（悬停高亮）。先把光标放回原处再比一次，
      // 免得把“鼠标放上去亮了一下”当成“点成功了”—— 反馈里报的假阳性就是这个。
      if (changed && changedBy === 'pixels' && restore !== false && prevCursor) {
        try {
          win32.setCursor(prevCursor.x, prevCursor.y);
          await sleep(130);
          const again = hash(grabPng(probe.x, probe.y, probe.w, probe.h).png);
          if (again === before) { changed = false; changedBy = 'hover-only'; }
        } catch {}
      }
      // 让调用方知道这一下点的是不是前台窗口（z=0 最上层）
      let zInfo = null;
      try { const ws2 = win32.listWindows(); const me = ws2.find((x) => Number(x.hwnd) === Number(w.hwnd)); if (me) zInfo = { z: me.z, foreground: !!me.foreground }; } catch {}
      if (!changed) {
        const sigAfter = treeSignature(w.hwnd);
        if (sigAfter !== null && sigBefore !== null && sigAfter !== sigBefore) { changed = true; changedBy = 'uia-structure'; }
      }
      let restored = null;
      if (restore !== false) {
        restored = {};
        if (prevCursor && (Math.abs(prevCursor.x - cx) > 2 || Math.abs(prevCursor.y - cy) > 2)) {
          restored.cursor = win32.setCursor(prevCursor.x, prevCursor.y);
        }
        if (prevFg && prevFg !== w.hwnd) {
          restored.foreground = win32.restoreForeground(prevFg);
        }
      }
      const inClient = cx >= rect.x && cx <= rect.x + rect.w && cy >= rect.y && cy <= rect.y + rect.h;
      // 受保护的系统对话框（「打开方式」等）实测收不到模拟鼠标：悬停都不亮。
      // 这种情况下不能报成功，否则模型会以为点到了，继续往下错。
      const mouseBlocked = !changed && force !== true && w.protectedWin;
      // 只有“画面/结构真的变了”才算看见结果；hover-only 属于没把握，如实标成 verified:false。
      const verified = changed && changedBy !== 'hover-only';
      const ok = verified || force === true || (changedBy === 'hover-only' && inClient) || (!mouseBlocked && inClient && retried);
      const crOut = (() => { try { return windowClientRect(w); } catch { return null; } })();
      LAST_CLICK = { hwnd: w.hwnd, x: cx, y: cy, at: Date.now(), via, text: hitText || null };
      const out = {
        ok, window: w.hwnd, title: w.title, text: hitText, control: uiaInfo,
        at: { x: cx, y: cy }, changed, changedBy, verified, retried, relocated, inClient, via, restored,
        ...(hitInfo ? { hit: hitInfo } : {}),
        ...(snapped ? { snapped: true, askedAt: rawPoint } : {}),
        ...(blankPoint ? { blankPoint: true } : {}),
        clientOriginScreen: crOut ? { x: crOut.x, y: crOut.y } : null,
        clientRelative: crOut ? { x: cx - crOut.x, y: cy - crOut.y } : null,
        windowRelative: { x: cx - (rect ? rect.x : 0), y: cy - (rect ? rect.y : 0) },
        observe: verdict({ comparable: !w.protectedWin, changed, scrolled: false }),
        ...(zInfo ? { windowZ: zInfo.z, wasForeground: zInfo.foreground } : {}),
        hint: blankPoint && !changed
          ? 'That point is empty space: the only thing under it is the window (or page) itself, no control. To click a word or a row use desktop_click{text:"..."} (it centres on the text line), and for option rows use desktop_pick{labels:["B"]}.'
          : changedBy === 'hover-only'
          ? 'The pixels only changed while the mouse sat on the target and went back to the original frame when the cursor moved away, so this click is NOT verified. Check with desktop_text or desktop_look whether the caret/focus really moved.'
          : changed ? undefined : (inClient
          ? 'Nothing changed: neither the pixels nor the accessibility structure moved. If this was a text area the caret may still have moved — check with desktop_text. Otherwise re-read with desktop_look and click by name.'
          : 'The coordinate fell outside the window or was covered - check window and coordinates.'),
      };
      if (mouseBlocked && text && keyboard === true) {
        // 键盘兜底：这类系统对话框收不到模拟鼠标，但键盘能进去。
        // 思路：记下目标文字的截图，Tab 一下再看它是否“亮起”焦点环 —— 亮了就回车。
        let done = false;
        try {
          const capH = captureWindow(w, 1400);
          const resH = ocrBuffer(capH.png, { scale: 1.5, prep: true });
          const hh = findLine(resH, text);
          if (hh) {
            const kx = capH.rect.w / capH.width, ky = capH.rect.h / capH.height;
            const bx = Math.max(0, capH.rect.x + Math.round(hh.x * kx) - 5);
            const by = Math.max(0, capH.rect.y + Math.round(hh.y * ky) - 5);
            const bw = Math.round(hh.w * kx) + 10, bh = Math.round(hh.h * ky) + 10;
            const base = hash(grabPng(bx, by, bw, bh).png);
            for (let i = 0; i < 10; i++) {
              win32.pressCombo(0x09);
              await sleep(210);
              if (hash(grabPng(bx, by, bw, bh).png) !== base) {
                win32.pressCombo(0x0d);
                await sleep(520);
                out.ok = true; out.via = 'keyboard'; out.pressed = 'enter'; out.tabs = i + 1;
                delete out.blocked;
                out.hint = 'This system dialog ignores synthetic mouse input, so it was driven by the keyboard: Tab until "' + text + '" got the focus ring (' + (i + 1) + ' tabs), then Enter.';
                done = true;
                break;
              }
            }
          }
        } catch {}
        if (done) { settle(true, '用键盘按了「' + text + '」'); logTool('desktop_click', { hwnd: w.hwnd, at: { x: cx, y: cy }, changed: true, via: 'keyboard' }); return out; }
      }
      if (mouseBlocked) {
        out.blocked = 'protected-window';
        out.hint = 'This window is a system dialog (like the Windows "Open with" picker) that ignores synthetic mouse input - Windows blocks it for this class of window, so a click cannot land no matter where it is aimed. Keys do reach it: desktop_key Tab / ArrowDown to move the focus, Enter to confirm, Escape to cancel (verified: Escape closed it). desktop_read can read the dialog text first.';
      } else if (!ok) out.error_kind = 'no_effect';
      settle(changed, changed ? '已点击' : '点完没反应');
      logTool('desktop_click', { hwnd: w.hwnd, at: { x: cx, y: cy }, changed, changedBy, retried, via });
      return out;
    },
  });

  reg({
    name: 'desktop_type',
    lock: true,
    description: 'Type text into a window. Default: real Unicode keystrokes (does not touch the clipboard at all — Chinese, Japanese, emoji all work), and if the window ignores injected keys it falls back to clipboard + Ctrl+V automatically. The window is focused first. With replace:true it writes the whole value through the accessibility value pattern instead — one round trip, keeps the clipboard and does not steal focus — use that for filling a form field.',
    parameters: {
      window: { type: 'string', description: 'Target window: hwnd or title substring. Omit to type into whatever is focused.' },
      text: { type: 'string', required: true, description: 'Text to paste.' },
      submit: { type: 'boolean', description: 'Press Enter after pasting (default false).' },
      replace: { type: 'boolean', description: 'Write the whole field value via the accessibility value pattern instead of pasting (fast, no clipboard use, no focus needed). Falls back to pasting when the field has no value pattern.' },
      field: { type: 'string', description: 'With replace:true — the field name substring to write into (omit when the window has a single writable field).' },
      mode: { type: 'string', description: 'auto (default) | unicode | clipboard. unicode sends real keystrokes and never touches the clipboard; clipboard uses Ctrl+V (needed by a few apps that ignore injected Unicode, e.g. some games or remote sessions).' },
      force: { type: 'boolean', description: 'Type even when the accessibility focus does not look editable. Browsers (Chromium/Edge/Electron) often report the window frame instead of the page field, so typing is attempted anyway by default and the result is verified by reading the text back; force also skips the extra focus-placement attempts.' },
      expectTitle: { type: 'string', description: 'Safety pin: refuse unless the target window title contains this text. Use it when typing into a document that must be the right one (a wrong window means editing the wrong file).' },
      expectPid: { type: 'number', description: 'Safety pin: refuse unless the target window belongs to this process id.' },
      ref: { type: 'number', description: 'Click this element (the number desktop_look/desktop_tree printed) before typing. In browsers and other windows whose keyboard focus lands on the frame instead of the text box, this is what makes the text actually go into the field.' },
      name: { type: 'string', description: 'Click the element with this accessibility name before typing (alternative to ref).' },
      role: { type: 'string', description: 'With name: only accept elements of this control type (e.g. Edit, Document).' },
      x: { type: 'number', description: 'Click this client-x first (to put the caret in the field), then type. Use it when the field has no accessibility node — e.g. a search box inside a web page.' },
      y: { type: 'number', description: 'Click this client-y first, then type.' },
      fx: { type: 'number', description: 'Or: click at this fraction (0..1) of the client width first, then type.' },
      fy: { type: 'number', description: 'Or: click at this fraction (0..1) of the client height first, then type.' },
      restoreWindow: { type: 'boolean', description: 'Allow bringing a MINIMIZED window back up before typing (default false). The plugin never changes your window state on its own — ask the user first.' },
    },
    async execute({ window, text, submit, replace, field, mode, force, expectTitle, expectPid, ref, name, role, restoreWindow, x, y, fx, fy }) {
      // 曾经 text 缺失时把字符串 "undefined" 真打进了前台窗口——这里必须挡住。
      if (text === undefined || text === null || String(text) === '') {
        throw new Error('desktop_type needs text: the characters to type (an empty string is not a request)');
      }
      let hwnd = null, rect = null;
      const target = window ? resolveWindowDefault(window) : null;
      if (target) assertExpected(target, expectTitle, expectPid);
      if (window && !target) throw new Error('window not found: ' + window);
      const refused = refusalFor(target, 'desktop_type');
      if (refused) return refused;
      const minGuard = minimizedGuard(target, restoreWindow, 'typing');
      if (minGuard) return minGuard;
      // 浏览器、Electron 这类窗口：键盘焦点常常停在窗口框架上，直接发按键会「输入没反应」。
      // 先点一下目标控件（ref / name），焦点才会进到输入框里。
      let clickedFirst = null;
      // 浏览器里 UIA 焦点不可靠：这里放一句“警告”，最后挂到结果上，不拦打字。
      let focusWarning = null;
      if (target && (ref != null || name)) {
        try {
          let r = null;
          if (ref != null) {
            const got = lookupRef(target.hwnd, ref);
            if (!got || got.error) return { ok: false, error: (got && got.error) || 'ref not found', hint: '先 desktop_look 拿 ref，再把它写进 desktop_type{ref:…}' };
            r = got.hit.rect;
            clickedFirst = 'ref ' + ref;
          } else {
            const got = findControl(target.hwnd, { name: String(name), role: role ? String(role) : '', matchMode: 'auto' });
            if (!got || got.ok === false || !got.rect) {
              return { ok: false, error: (got && got.error) || ('no control named ' + name), candidates: got && got.candidates, suggestions: got && got.suggestions };
            }
            r = got.rect;
            clickedFirst = 'name "' + name + '"';
          }
          if (r && r.w > 0 && r.h > 0) {
            win32.focusWindowForce(target.hwnd);
            await sleep(120);
            win32.screenClick(Math.round(r.x + r.w / 2), Math.round(r.y + r.h / 2));
            await sleep(220);
            win32.waitFocusReady(target.hwnd, 400);
          }
        } catch (e) {
          clickedFirst = null;
        }
      }
      // 指定坐标先点一下再输入：给模型一条精确路径（先 desktop_look/截图看到输入框，再把坐标交过来）。
      // 浏览器里的网页输入框常常没有无障碍节点，这条比“猜第一个可编辑控件”可靠。
      if (target && !clickedFirst && (fx !== undefined || fy !== undefined || (x !== undefined && y !== undefined))) {

        try {

          const r = windowClientRect(target);

          const px = fx !== undefined || fy !== undefined ? r.x + Math.round((fx ?? 0.5) * r.w) : r.x + Number(x);

          const py = fx !== undefined || fy !== undefined ? r.y + Math.round((fy ?? 0.5) * r.h) : r.y + Number(y);

          win32.focusWindowForce(target.hwnd);

          await sleep(120);

          win32.screenClick(px, py);

          await sleep(220);

          win32.waitFocusReady(target.hwnd, 500);

          clickedFirst = 'point:' + px + ',' + py;

        } catch {}

          // 点了却不一定是点进了输入框（也可能点到按钮、菜单、空白处）。
          // 问一下系统键盘焦点到底落在哪个控件上：不是可编辑控件就不许打字，
          // 免得字符被发到空气里，看上去却像“输入成功了”。
          try {
            const fi = focusInfo(target.hwnd);
            const blockedBy = focusBlocksText(fi);
            if (blockedBy) {
              return {
                ok: false,
                blocked: 'focus',
                error: 'the click landed on ' + (blockedBy.role || 'something') + ' ("' + String(fi.name || '').slice(0, 30) + '"), which cannot take text',
                hint: '这一点不是输入框。先用 desktop_look 看清输入框的位置再传 x/y，或改用 ref/name 指向具体控件。什么都没有输入。',
                clickedFirst,
                focusControl: fi,
              };
            }
          } catch {}
      }

      pulse('准备输入文字', { reset: true });
      // 浏览器窗口又没点过输入框：键盘焦点基本都停在窗口框架上，硬发按键只会静默丢字。
      // 与其让模型以为写成功了，不如现在就停下来说清楚怎么做。
      if (target && !clickedFirst && isBrowserApp(target.app)) {
        let fi = null;
        try { fi = focusInfo(target.hwnd); } catch {}
        // 焦点不在输入框：先让 UIA 自己把焦点放进窗口里第一个可编辑控件（不动鼠标、不点错地方），
        // 成功就继续输入；还是不行再报“先把焦点点进输入框”。
        // 刚刚用 desktop_click{text} 点过这个窗口里的某个位置？那多半就是用户/模型想输入的框，
        // 再点一次确保焦点在里面（比让 UIA 猜“第一个可编辑控件”靠谱——浏览器那个通常是地址栏）。
        // 上一次 desktop_click 落在哪个点都算数（以前只记 OCR 点中的位置，纯坐标点击不记，
        // 于是“先点进去再打字”在网页考试那类场景里永远没有逃生口）。
        const RECENT_FIELD = (LAST_FIELD && LAST_FIELD.hwnd === target.hwnd && Date.now() - LAST_FIELD.at < 60000) ? LAST_FIELD
          : (LAST_CLICK && LAST_CLICK.hwnd === target.hwnd && Date.now() - LAST_CLICK.at < 90000) ? { x: LAST_CLICK.x, y: LAST_CLICK.y, label: LAST_CLICK.text || LAST_CLICK.via, at: LAST_CLICK.at } : null;
        if (RECENT_FIELD && force !== true) {
          try {
            win32.screenClick(RECENT_FIELD.x, RECENT_FIELD.y);
            await sleep(220);
            win32.waitFocusReady(target.hwnd, 500);
            const fi0 = focusInfo(target.hwnd);
            if (fi0 && fi0.ok !== false && fi0.editable) { fi = fi0; clickedFirst = 'last-click:' + RECENT_FIELD.label; }
          } catch {}
        }
        if ((!fi || fi.ok === false || !fi.editable) && force !== true) {
          try {
            const ff = uiaAct(target.hwnd, { action: 'focusfirst', depth: 8 });
            if (ff && ff.ok && ff.rect && ff.rect.w > 0) {
              await sleep(150);
              const fi2 = focusInfo(target.hwnd);
              if (fi2 && fi2.ok !== false && fi2.editable) { fi = fi2; clickedFirst = 'focusfirst'; }
            }
          } catch {}
        }
        if (!fi || fi.ok === false || !fi.editable) {
          // 不再硬拦。Chromium/Edge/Electron 里 UIA 的焦点经常停在框架的 Button/Pane 上
          // （反馈实测：同一个坐标用 SendInput 打中文 80/80 成功，而这里一律报 blocked:"focus"）。
          // 照打，真伪交给下面“读回页面文字”那一步：没进去就报失败，不会假装成功。
          focusWarning = (fi && fi.role ? ('UIA reports keyboard focus on ' + fi.role + (fi.name ? ' "' + String(fi.name).slice(0, 24) + '"' : '') + ', which is not editable.') : 'UIA could not tell which control has focus.')
            + ' Chromium usually reports the window frame here, so typing was attempted anyway; whether the text really landed is checked by reading the page back afterwards.';
        }
      }

      const prevFg = win32.foregroundWindow();
      const giveBack = () => { if (prevFg && hwnd && prevFg !== hwnd) { try { win32.restoreForeground(prevFg); } catch {} } };
      if (replace === true && target) {
        const t0 = Date.now();
        try {
          const r = uiaSetValue(target.hwnd, { match: field ? String(field) : '', value: String(text) });
          if (r && r.ok) {
            if (submit) win32.pressCombo(0x0d, false, false, false);
            const out = { ok: true, typed: String(text).length, hwnd: target.hwnd, submit: !!submit, changed: true, via: 'uia-value:' + (r.via || 'value'), control: r.name, readback: r.readback, ms: Date.now() - t0 }; out.observe = verdict({ comparable: true, changed: true }); if (focusWarning) out.focusWarning = focusWarning;
            settle(true, '已填写');
            logTool('desktop_type', { ok: true, via: out.via, hwnd: target.hwnd, chars: out.typed });
            return out;
          }
          if (r && r.error) { /* 落到下面的粘贴路径 */ }
        } catch { /* 落到下面的粘贴路径 */ }
      }
      // 用户原来的剪贴板内容，打字结束后还回去（很多用户会拿剪贴板当草稿纸）
      const prevClip = win32.getClipboardText();
      const restoreClip = (delay = 700) => {
        if (prevClip == null || prevClip.length > 60000) return;
        setTimeout(() => { try { win32.setClipboardText(prevClip); } catch {} }, delay);
      };
      if (target) {
        const w = target;
        hwnd = w.hwnd;
        if (!ensureForeground(hwnd)) {
          const ed0 = win32.findEditableChild(hwnd);
          if (ed0) { win32.setClipboardText(String(text)); await sleep(350); win32.sendPaste(ed0.hwnd); await sleep(200); if (submit) { win32.pressCombo(0x0d, false, false, false); } restoreClip(500); return { ok: true, typed: String(text).length, hwnd, submit: !!submit, changed: null, via: 'wm_paste-bg:' + ed0.cls, observe: verdict({ comparable: false }), hint: '窗口未能抢到前台，已用后台消息直接粘贴（部分应用可能无效）' }; }
          throw new Error('cannot bring window to foreground (前台锁/权限) and no editable child found');
        }
        // 刚抢到前台时键盘焦点还在框架上，前 1~2 个字符会被系统丢掉（记事本实测丢过 "AB"）。
        // 先等焦点就位，再留一小段余量，然后才发第一个字符。
        win32.waitFocusReady(hwnd, 800);
        await sleep(260);
        rect = windowClientRect(w);
      }
      pulse('输入 ' + String(text).slice(0, 24) + (String(text).length > 24 ? '…' : ''));
      const before = rect && rect.w > 0 ? hash(grabPng(rect.x, rect.y, rect.w, rect.h, 1200).png) : null;

      // 两条路，按长度选（借鉴 CursorTouch/Windows-MCP 的实测：长文本逐字符发扫描码会丢字）：
      //   短文本（< 20 字）→ 真按键，全程不碰剪贴板；
      //   长文本（≥ 20 字）→ 剪贴板 + Ctrl+V，一次落地、不丢字，结束后把剪贴板还回去。
      const inputMode = String(mode || 'auto').toLowerCase();
      const rawText = String(text);
      const wantsClipboardFirst = inputMode === 'clipboard' || (inputMode === 'auto' && rawText.length >= 20);
      if (!wantsClipboardFirst) {
        let sentChars = 0;
        try { sentChars = win32.sendUnicode(String(text)); } catch { sentChars = 0; }
        await sleep(180);
        let changedUnicode = null;
        if (before !== null) changedUnicode = hash(grabPng(rect.x, rect.y, rect.w, rect.h, 1200).png) !== before;
        if (submit) { win32.pressCombo(0x0d, false, false, false); await sleep(120); }
        // changed === null（拿不到截图）时也认这条路：真按键是最少副作用的
        if (sentChars > 0 && changedUnicode !== false) {
          const rec = await reconcileTyped(hwnd, rawText);
          // 浏览器里“画面变了”不等于“字进了网页”：地址栏也会变。读回页面文字确认一下，
          // 没找到就老实说“字可能打到地址栏/别处了”，别让模型以为搜索成功。
          let landed = null;
          if (isBrowserApp(target && target.app)) {
            try {
              const ux = uiaText(hwnd, { match: '' });
              const probe = String(rawText).trim().slice(0, 12);
              if (ux && ux.ok && String(ux.text || '').length > 0) landed = String(ux.text).includes(probe);
            } catch {}
          }
          if (landed === false) {
            giveBack();
            logTool('desktop_type', { ok: false, hwnd, reason: 'browser-text-not-in-page' });
            return {
              ...(focusWarning ? { focusWarning } : {}),
              ok: false, typed: sentChars, changed: changedUnicode, via: 'unicode-input', blocked: 'focus', hwnd,
              error: 'the characters went somewhere else (very likely the address bar), not into the page: they are not in the page text after typing.',
              hint: '先把焦点点进网页里的输入框再打字：desktop_look 拿 ref → desktop_type{ref:…}；或者用 desktop_web{mode:"internal"} 在后台浏览器里直接写元素。',
            };
          }
          giveBack();
          // 核对结果：readBack 是控件里真实的文字；读回不含期望内容时不能报成功
          const verified = rec && rec.landed;
          const unreadable = !!(rec && rec.unreadable);
          const out = {
            ok: verified === false ? false : true,
            ...(focusWarning ? { focusWarning } : {}),
            typed: sentChars, hwnd, submit: !!submit, changed: changedUnicode, via: 'unicode-input', clipboardTouched: false,
            observe: verdict({ comparable: changedUnicode !== null, changed: changedUnicode === true }),
            ...(rec && rec.readBack ? { readBack: rec.readBack } : {}),
            ...(rec && rec.retried ? { retryMode: rec.mode || 'clipboard-retry', afterRetry: rec.landed === true } : {}),
            ...(unreadable ? { verified: false, warn: '字符已经发出去了，但我读不回这个输入框（读到空或读到别的控件），所以无法确认。可以看截图核对。' } : {}),
            ...(landed === true ? { landedInPage: true } : {}),
            ...(verified === false ? {
              error: 'the characters did not all land in the control (read back: ' + String((rec && rec.readBack) || '').slice(-40) + ')',
              hint: '再试一次 desktop_type；或用 replace:true 走控件写值；或者先 desktop_click 点进输入框再打字。',
            } : {}),
          };
          settle(true, '输入完成');
          logTool('desktop_type', { ok: true, via: out.via, hwnd, chars: out.typed, changed: changedUnicode });
          return out;
        }
        if (inputMode === 'unicode') {
          throw new Error('the window ignored injected Unicode keystrokes; retry with mode:"clipboard"');
        }
        // 一次自我修复：焦点还挂在窗口框架上时按键会被吞掉（记事本这类没有可定位输入框的窗口常见）。
        // 但浏览器里“点客户端中心”等于点网页中间——可能点开链接、关掉弹窗，绝对不能乱点。
        // 浏览器只认「先点输入框」：要么调用方给 ref/name，要么直接给出可操作的提示。
        if (hwnd && rect && rect.w > 80 && rect.h > 60 && !isBrowserApp(target && target.app)) {
          try {
            const cx = rect.x + Math.round(rect.w / 2);
            const cy = rect.y + Math.round(rect.h * 0.45);
            win32.setCursor(cx, cy);
            win32.screenClick(cx, cy);
            await sleep(160);
            win32.waitFocusReady(hwnd, 500);
            const retry = win32.sendUnicode(String(text));
            await sleep(200);
            let changedRetry = null;
            if (before !== null) changedRetry = hash(grabPng(rect.x, rect.y, rect.w, rect.h, 1200).png) !== before;
            if (retry > 0 && changedRetry === true) {
              if (submit) { win32.pressCombo(0x0d, false, false, false); await sleep(120); }
              giveBack();
              const out = { ok: true, typed: retry, hwnd, submit: !!submit, changed: true, via: 'unicode-input+focusclick', clipboardTouched: false, observe: verdict({ comparable: true, changed: true }) };
              settle(true, '输入完成');
              logTool('desktop_type', { ok: true, via: out.via, hwnd, chars: out.typed });
              return out;
            }
          } catch {}
        }
        // 否则落到剪贴板兜底（少数应用只吃 Ctrl+V）
      }

      // 剪贴板写入后必须留足时间再发 Ctrl+V：实测 80ms 时 Notepad 的 RichEdit 会静默粘不上，350~500ms 稳定
      win32.setClipboardText(String(text));
      await sleep(450);
      let via = 'key';
      try { const ed = win32.findEditableChild(hwnd || win32.foregroundWindow()); if (ed) { win32.sendPaste(ed.hwnd); via = 'wm_paste:' + ed.cls; } else { win32.pressCombo(0x56, true, false, false); } } catch { win32.pressCombo(0x56, true, false, false); }
      await sleep(220);
      await sleep(260);
      if (submit) { win32.pressCombo(0x0d, false, false, false); await sleep(150); }
      restoreClip(250);
      let changed = null;
      if (before !== null) changed = hash(grabPng(rect.x, rect.y, rect.w, rect.h, 1200).png) !== before;
      giveBack();
      // 浏览器里两种输入方式都没留下痕迹：基本可以断定焦点不在输入框。
      // 与其报 ok:true 让模型以为写进去了，不如直说要先点输入框。
      if (isBrowserApp(target && target.app) && changed === false) {
        logTool('desktop_type', { ok: false, hwnd, via, reason: 'browser-focus' });
        return {
          ...(focusWarning ? { focusWarning } : {}),
          ok: false, hwnd, typed: 0, changed: false, via, blocked: 'focus',
          error: 'nothing reached the page: the browser keeps the keyboard focus on the window frame, so the keys go nowhere. Click the field first — desktop_type{ref:3} (ref from desktop_look), or desktop_click{name:"搜索框"} and then desktop_type again.',
          hint: '在浏览器里输入 = 先点输入框（ref/name），再输入；直接打字会落到窗口框架上。',
        };
      }
      const out = {
        ok: true,
        ...(focusWarning ? { focusWarning } : {}),
        typed: String(text).length, hwnd, submit: !!submit, changed, via, clipboardTouched: true,
        observe: verdict({ comparable: changed !== null, changed: changed === true }),
        hint: changed === false ? '粘贴后画面无变化：焦点可能不在输入框，先 desktop_click 定位，再用 desktop_key ctrl+v' : undefined,
      };
      settle(true, '输入完成');
      logTool('desktop_type', { ok: true, typed: out.typed, hwnd, via, changed, submit: !!submit });
      return out;
    },
  });

  reg({
    name: 'desktop_key',
    lock: true,
    description: 'Press a key or key chord in a window (e.g. enter, tab, esc, ctrl+a, ctrl+shift+s, f5). The window is focused first. Useful for menus, dialogs and shortcuts that cannot be clicked reliably.',
    parameters: {
      key: { type: 'string', required: true, description: 'Key or chord, e.g. "enter", "esc", "ctrl+a", "alt+f4".' },
      window: { type: 'string', description: 'Target window: hwnd or title substring. Omit to send to the focused window.' },
      repeat: { type: 'number', description: 'How many times to press (default 1).' },
    },
    async execute({ key, window, repeat, restoreWindow }) {
      const target = window ? resolveWindowDefault(window) : null;
      if (window && !target) throw new Error('window not found: ' + window);
      const refusedKey = refusalFor(target, 'desktop_key');
      if (refusedKey) return refusedKey;
      const minGuardKey = minimizedGuard(target, restoreWindow, 'sending keys');
      if (minGuardKey) return minGuardKey;
      pulse('按键 ' + key, { reset: true });
      if (target) {
        const w = target;
        if (!ensureForeground(w.hwnd)) throw new Error('cannot bring window to foreground');
        await sleep(120);
      }
      const chord = parseKeyChord(key);
      const ctrl = chord.mods.includes('ctrl') || chord.mods.includes('win');
      const shift = chord.mods.includes('shift');
      const alt = chord.mods.includes('alt');
      const n = Math.max(1, Math.min(20, Number(repeat || 1)));
      // 按键前先把前台和键盘焦点都确认好：焦点还在切换中时，ctrl+a / delete 会打到上一个窗口，
      // 表现出来就是“清空没生效、后面越打越长”。
      if (target) {
        try { ensureForeground(target.hwnd); } catch {}
        try { win32.waitFocusReady(target.hwnd, 700); } catch {}
        await sleep(90);
      }
      for (let i = 0; i < n; i++) {
        win32.pressCombo(chord.vk, ctrl, shift, alt);
        await sleep(80);
      }
      const out = { ok: true, key, main: chord.key, mods: chord.mods, repeat: n };
      settle(true, '按键完成');
      logTool('desktop_key', { ok: true, key, main: chord.key, mods: chord.mods, repeat: n });
      return out;
    },
  });
  reg({
    name: 'desktop_launch',
    description: 'Start an app, open a file or open a URL, then wait for its window to appear and return it (hwnd/title) so the next step can target it. Accepts an exe name or full path (notepad, calc, C:\\path\\app.exe), a URL (https://..., ms-settings:, file://...), or a document path. This is how you get an app on screen when nothing suitable is open yet.',
    parameters: {
      target: { type: 'string', required: true, description: 'Exe name or full path, URL/URI (https://..., ms-settings:..., file://...), or a document path to open with its default app.' },
      args: { type: 'array', items: { type: 'string' }, description: 'Command-line arguments (exe targets only).' },
      cwd: { type: 'string', description: 'Working directory for an exe target.' },
      wait: { type: 'boolean', description: 'Wait for a new window to appear (default true).' },
      app: { type: 'string', description: 'Optional: require the new window to come from this process name (substring, e.g. "notepad").' },
      title: { type: 'string', description: 'Optional: require the new window title to contain this text (substring).' },
      timeoutMs: { type: 'number', description: 'How long to wait for the window (default 8000).' },
      reuse: { type: 'boolean', description: 'Default false: if the app is already running, do NOT attach to that window (it may be a document you are editing) — the call refuses and lists the windows instead. Pass true only when you really mean "use whatever is already open".' },
    },
    async execute({ target, args, cwd, wait, app, title, timeoutMs, reuse }) {
      const refused = refusalFor(null, 'desktop_launch');
      if (refused) return refused;
      const original = String(target || '').trim();   // 用户原本说的名字（可能是“计算器”这种口语名）
      let t = original;
      if (!t) throw new Error('desktop_launch needs target (exe / URL / path)');
      pulse('启动 ' + t.slice(0, 40), { reset: true });
      const before = new Set(win32.listWindows({ visibleOnly: true }).map((w) => w.hwnd));
      const argList = Array.isArray(args) ? args.map(String) : [];
      // `desktop_launch{target:'计算器'}` 这种口语写法先换成真命令，否则会“启动成功但什么都没有”
      if (LAUNCH_ALIASES[t]) t = LAUNCH_ALIASES[t];
      // 启动程序别靠猜名字：先解析成真实路径（PATH / App Paths / 扫盘），
      // 解析不到就立刻把候选说清楚 —— 猜错一个名字要白等 20 秒才失败。
      let resolvedFrom = null;
      const isUrlish = /^(https?:|ms-[\w-]+:|file:|mailto:|shell:|steam:|tencent:|weixin:|alipays?:)/i.test(t);
      const looksDoc = /\.[a-z0-9]{1,5}$/i.test(t) && !/\.exe$/i.test(t) && !/[\/]/.test(t) && !APP_HINT_KEYS.has(t.toLowerCase());
      if (!isUrlish && !/[\/]/.test(t) && !looksDoc) {
        let r = null;
        try { r = resolveAppTarget(t); } catch {}
        if (r && r.path) { resolvedFrom = t; t = r.path; }
        else if (/\.exe$/i.test(t) || APP_HINT_KEYS.has(t.toLowerCase())) {
          const cands = (r && r.candidates) || [];
          return {
            ok: false,
            error: 'could not find "' + original + '" on this machine' + (cands.length ? ' (similar folders found: ' + cands.slice(0, 4).join(', ') + ')' : ''),
            candidates: cands.slice(0, 6),
            hint: 'Nothing was started, so nothing will wait. Give the full path to the exe (for example D:\微信\Weixin\Weixin.exe), or the exact exe name that `where.exe` can find. desktop_windows can tell you the app name of a running program.',
          };
        }
      }
      // 写了协议头但不是我们认识的协议（例如 bad://x）时，别把它当成文件路径报“not found”。
      const hasDrive = /^[a-z]:[\\/]/i.test(t);
      const schemeLike = !hasDrive && !/^[\\]{2}/.test(t) && /^[a-z][a-z0-9+.\-]*:/i.test(t);
      const KNOWN_SCHEME = /^(https?:|ftp:|ms-[\w-]+:|file:|mailto:|shell:|tel:|steam:|tencent:|weixin:|alipays?:)/i;
      if (schemeLike && !KNOWN_SCHEME.test(t) && !LAUNCH_ALIASES[t]) {
        return {
          ok: false,
          error: 'unknown URL scheme in "' + t + '" — this is not a file path, so nothing was started',
          hint: 'Use a full URL (https://...), an app protocol (ms-settings:, shell:...), or a real file path such as the full path to notepad.exe.',
        };
      }
      let isUrl = /^(https?:|ms-[\w-]+:|file:|mailto:|shell:)/i.test(t);
      let isExe = /\.exe$/i.test(t) || (/[\\/]/.test(t) && !/\.[a-z0-9]{1,5}$/i.test(t));
      let how = '';
      let pid = null;
      // 不存在的可执行文件如果直接 spawn，Node 会抛出未捕获的 error 事件——整个 DSH 会跟着崩。
      // 所以先自查一遍，路径不对就给一句人话。
      if (isExe && !isUrl) {
        // 只有真的写成了路径（带盘符或斜杠）才做存在性检查。
        // 裸名字（calc.exe / notepad.exe）是交给系统按 PATH 和 App Paths 去解析的，
        // 在这里 existsSync 只会把能用的命令误判成“不存在”。
        const looksPath = /[\\/]/.test(t) || /^[a-z]:/i.test(t);
        const bare = t.replace(/^"|"$/g, '');
        if (looksPath && !existsSync(bare)) {
          return { ok: false, error: 'not found: ' + bare + ' (check the path, or pass just the exe name like "notepad")', target: t, how: 'spawn-exe' };
        }
        if (!looksPath) {
          // 裸名字先用 where.exe 解析；解析不到就退回 start（它能命中 App Paths / UWP 别名）
          try {
            const found = String(execSync('where.exe ' + bare, { timeout: 2500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }) || '').split(String.fromCharCode(10))[0].replace(String.fromCharCode(13), '').trim();
            if (found) t = found;
          } catch { t = bare; isExe = false; }   // 交给 shell-start 处理
        }
      }
      // 开链接/文档前记下浏览器当前有哪些标签页：开完比对，才知道“新开的是哪一个”。
      const preBrowser = (() => {
        try { return win32.listWindows({ visibleOnly: true }).filter((w) => /^(msedge|chrome|firefox|brave|opera|vivaldi|360se|360chrome|qqbrowser|sogouexplorer)/i.test(String(w.app || ''))).map((w) => ({ hwnd: Number(w.hwnd), title: String(w.title || '') })); } catch { return []; }
      })();
      try {
        if (isUrl) {
          how = 'explorer-url';
          pid = spawnSafe('explorer.exe', [t], { detached: true, stdio: 'ignore' }).pid;
        } else if (isExe) {
          how = 'spawn-exe';
          pid = spawnSafe(t, argList, { detached: true, stdio: 'ignore', cwd: cwd || undefined }).pid;
        } else {
          how = 'shell-start';
          // cmd 的 start 第一个带引号的参数会被当成窗口标题，所以固定先给一个空标题；
          // 路径里有空格/中文必须整体加引号，否则会被 cmd 拆开
          const doc = /\s/.test(t) ? '"' + t + '"' : t;
          // .html/.htm 这类文件用 start 打开，如果系统没设默认程序会弹「选择一个应用」对话框，
          // 等于把用户卡在弹窗里。有浏览器就直接用它打开，绕开这张对话框。
          let launchedBy = null;
          if (/\.(html?|xhtml|url)$/i.test(String(doc))) {
            for (const bx of ['msedge.exe', 'chrome.exe', 'firefox.exe', 'brave.exe']) {
              const rp = resolveAppTarget(bx);
              if (rp && rp.path) { pid = spawnSafe(rp.path, [doc], { detached: true, stdio: 'ignore' }).pid; launchedBy = rp.path; break; }
            }
          }
          if (!launchedBy) pid = spawnSafe('cmd.exe', ['/c', 'start', '', doc, ...argList], { detached: true, stdio: 'ignore', windowsHide: true }).pid;
        }
      } catch (e) {
        return { ok: false, error: 'launch failed: ' + (e && e.message), target: t, how };
      }
      const out = { ok: true, launched: t, how, pid, waited: false, window: null };
      if (wait === false) { settle(true, '已启动'); logTool('desktop_launch', { target: t, how, waited: false }); return out; }
      // 网址只是开个标签页，不会是“新窗口”：最多等 3 秒就去看现有浏览器，
      // 免得浏览器本来就开着时白等满 8~15 秒。
      // 打开文档（.html/.pdf/图片…）和打开网址一样：已经开着的程序只会多一个标签页，
      // 不会是“新窗口”。这类目标最多等 4 秒，等不到就去找已经打开它的那个窗口。
      let docFile = false;
      try { docFile = how !== 'spawn-exe' && !how.startsWith('explorer') && !isUrlish && existsSync(t); } catch {}
      const limit = Number(timeoutMs ?? (how === 'explorer-url' ? 3000 : docFile ? 4000 : 8000));
      const t0 = Date.now();
      const spoken = LAUNCH_ALIASES[original] ? original : '';   // 用户说的是“计算器”这种口语名
      const exeName = how === 'spawn-exe' ? String(t).split(String.fromCharCode(92)).pop().split('/').pop().toLowerCase() : '';
      const wantApp = String(app || (exeName ? (APP_FOR_EXE[exeName] || exeName.replace(/\.exe$/i, '')) : '')).toLowerCase();
      const wantTitle = String(title || spoken || '').toLowerCase();
      // 打字的目标必须是人真的能操作的窗口：覆盖层/输入法/系统壳不算。
      // （NVIDIA Overlay 这类全屏浮窗会在启动时冒出来，曾被当成“新窗口”返回，
      //  后面的输入就打进了错误的地方——这是必须挡住的。）
      const NOISE_APP = /^NVIDIA (Overlay|Share)$/i;
      const NOISE_OTHER = /^(TextInputHost|SearchHost|StartMenuExperienceHost|ShellExperienceHost|LockApp|msctfime|TabTip|ArmouryCrate|ApplicationFrameHost)$/i;
      const docName = (String(t).match(/[\\/]([^\\/]+)$/) || [])[1] || '';
      const usable = (w) => {
        const app = String(w.app || '').replace(/\.exe$/i, '');
        return !!String(w.title || '').trim()
          && !NOISE_APP.test(app) && !NOISE_OTHER.test(app)
          && w.protectedWin !== true && w.enabled !== false
          && w.pid !== process.pid
          && !!(w.bounds && w.bounds.width >= 120 && w.bounds.height >= 80);
      };
      while (Date.now() - t0 < limit) {
        await sleep(180);
        const fresh = win32.listWindows({ visibleOnly: true })
          .filter((w) => !before.has(w.hwnd) && usable(w));
        // 标题是用户能看见的东西，比进程名可靠（UWP 应用的窗口常常挂在 ApplicationFrameHost.exe 下）
        // 优先：用户点名/口语名 → 打开的文件名 → （没给任何线索时）第一个像样的窗口
        const hit = fresh.find((w) => {
          const a = String(w.app || '').toLowerCase(), ti = String(w.title || '').toLowerCase();
          if (wantTitle && ti.includes(wantTitle)) return true;
          if (wantApp && a.includes(wantApp)) return true;
          return false;
        }) || (docName ? fresh.find((w) => String(w.title || '').toLowerCase().includes(docName.toLowerCase())) : null)
          || (!wantApp && !wantTitle && !docName ? fresh[0] : null);
        if (hit) {
          out.ok = true; out.waited = true; out.window = hit; out.ms = Date.now() - t0;
          // pid 是启动器的 pid，真正应用的 pid 以窗口为准（start notepad 时 pid 是 cmd 的）
          out.appPid = hit.pid;
          out.hwnd = hit.hwnd;
          // 窗口出现 ≠ 能操作：等它的控件树补齐，后面 desktop_look 才不会只看到半棵树
          const ready = await waitTreeReady(hit.hwnd);
          out.controlCount = ready.count;
          out.treeReady = ready.ready;
          if (!ready.ready) out.hint = 'The window is up but its controls are still being built; if desktop_look shows almost nothing, look again in a moment.';
          settle(true, '已打开');
          logTool('desktop_launch', { target: t, how, hwnd: hit.hwnd, title: hit.title, ms: out.ms, controls: ready.count });
          return out;
        }
      }
      out.waited = true; out.ms = Date.now() - t0; out.ok = false;
      // 网址：浏览器已经在运行时不会产生新窗口，链接只是变成它的一个新标签页。
      // 这时报“没等到窗口”是假失败——找一个浏览器窗口还回去，并说明真相。
      if (how === 'explorer-url' || docFile) {
        const br = win32.listWindows({ visibleOnly: true }).filter((w) => /^(msedge|chrome|firefox|brave|opera|vivaldi|360se|360chrome|qqbrowser|sogouexplorer)/i.test(String(w.app || '')) && usable(w));
        if (br.length) {
          // 别随便挑一个浏览器窗口就报成功：优先找标题里带这个网址/文件名的那个标签页。
          const needle = (() => {
            try {
              const u = new URL(t);
              if (u.protocol === 'file:') return decodeURIComponent(u.pathname.split('/').pop() || '').toLowerCase();
              return String(u.hostname || '').replace(/^www[.]/, '').toLowerCase();
            } catch { return String(t).toLowerCase(); }
          })();
          const matches = (w) => !!needle && String(w.title || '').toLowerCase().includes(needle);
          // 页面标题不一定包含网址/文件名（比如 quiz.html 的标题是「答题自测」），
          // 所以再加一条：开之前没有的窗口、或标题变了的窗口，就是刚打开的那个标签页。
          const isFresh = (w) => {
            const h = Number(w.hwnd);
            const before = preBrowser.find((x) => x.hwnd === h);
            if (!before) return true;
            return String(before.title || '') !== String(w.title || '');
          };
          let hitWin = null;
          for (let i = 0; i < 8 && !hitWin; i++) {
            // 只认浏览器窗口：刚开的记事本、别的程序都不能冒充“浏览器标签页”
            const now = win32.listWindows({ visibleOnly: true }).filter((w) => usable(w) && /^(msedge|chrome|firefox|brave|opera|vivaldi|360se|360chrome|qqbrowser|sogouexplorer)/i.test(String(w.app || '')));
            hitWin = now.find((w) => matches(w)) || now.find((w) => isFresh(w)) || null;
            if (!hitWin) await sleep(220);
          }
          const pick = hitWin || br.find((w) => !w.iconic) || br[0];
          out.ok = true; out.reused = true; out.window = pick; out.hwnd = pick.hwnd; out.appPid = pick.pid;
          out.ms = Date.now() - t0;
          out.note = hitWin
            ? 'the browser was already running, so the link opened as a new tab in it (no new window)'
            : 'the browser was already running, so the link should have opened as a new tab, but I could not see a tab whose title contains "' + needle + '" yet. Check the browser before assuming it loaded.';
          settle(true, '已在浏览器里打开');
          logTool('desktop_launch', { target: t, how, ok: true, reused: true, hwnd: pick.hwnd });
          return out;
        }
      }
      // 常见情况：这个程序本来就在运行（窗口只是最小化或在后台），再启动一次不会产生新窗口。
      // 这时候把已有窗口还回去，比报“没等到窗口”有用得多。
      const existing = win32.listWindows({ visibleOnly: true }).filter((w) => {
        if (!usable(w)) return false;
        const a = String(w.app || '').toLowerCase(), ti = String(w.title || '').toLowerCase();
        if (wantTitle && ti.includes(wantTitle)) return true;
        if (wantApp && a.includes(wantApp)) return true;
        if (docName && ti.includes(docName.toLowerCase())) return true;
        return !wantApp && !wantTitle && !docName;
      });
      if (existing.length) {
        const pick0 = existing.find((w) => !w.iconic) || existing[0];
        // 默认不复用：用户可能正开着这个程序编辑文件，把输入打进去就是数据事故（issue #5）。
        const startingApp = isExe || !!LAUNCH_ALIASES[original];
        if (reuse !== true && startingApp) {
          out.ok = false;
          out.reuseBlocked = true;
          out.error = 'that app is already running, so nothing new was started and no window was attached';
          out.existing = existing.slice(0, 5).map((w) => ({ hwnd: w.hwnd, title: w.title, app: w.app, minimized: !!w.iconic }));
          out.hint = 'If you really mean the window that is already open, call again with reuse:true, or pass window:"<title>" to the next tool. It is not reused by default because it may be a document someone is editing.';
          out.ms = Date.now() - t0;
          settle(false, '已在运行（未复用）');
          logTool('desktop_launch', { target: t, how, ok: false, reuseBlocked: true });
          return out;
        }
        const pick = pick0;
        if (pick.iconic) win32.windowAction(pick.hwnd, 'restore');
        out.ok = true;
        out.reused = true;
        out.window = pick;
        out.hwnd = pick.hwnd;
        out.appPid = pick.pid;
        out.ms = Date.now() - t0;
        out.note = pick.iconic ? 'that app was already running and minimized — returned the restored window' : 'that app was already running — returned its existing window';
        settle(true, '已在运行');
        logTool('desktop_launch', { target: t, how, ok: true, reused: true, ms: out.ms });
        return out;
      }
      out.error = 'no new window appeared within ' + limit + 'ms';
      out.hint = 'The app may still be starting, or its window already existed — call desktop_windows to see what is on screen now.';
      settle(false, '没等到窗口');
      logTool('desktop_launch', { target: t, how, ok: false, ms: out.ms });
      return out;
    },
  });

  reg({
    name: 'desktop_wait',
    description: 'Wait until something becomes true instead of guessing with fixed sleeps. kind="window": a window matching app/title appears (state:"gone" waits for it to disappear). kind="text": some text becomes visible in a window (via OCR). kind="change": the window content changes from now. kind="idle": the content stops changing for quietMs. Returns ok/matched/ms (and the window for kind=window).',
    parameters: {
      kind: { type: 'string', required: true, description: 'window | text | change | idle' },
      window: { type: 'string', description: 'Target window (kind text/change/idle): hwnd or title substring.' },
      text: { type: 'string', description: 'kind="text": the text to wait for (tolerates OCR confusions).' },
      app: { type: 'string', description: 'kind="window": process name substring, e.g. "notepad".' },
      title: { type: 'string', description: 'kind="window": window title substring.' },
      state: { type: 'string', description: 'kind="window": present (default) | gone.' },
      timeoutMs: { type: 'number', description: 'Default 10000.' },
      intervalMs: { type: 'number', description: 'Poll interval (default 250; text uses 600).' },
      quietMs: { type: 'number', description: 'kind="idle": how long the content must stay unchanged (default 500).' },
    },
    async execute({ kind, window, text, app, title, state, timeoutMs, intervalMs, quietMs }) {
      const k = String(kind || '').toLowerCase();
      // 先校验 kind，再校验各 kind 需要的参数，否则报错会指错方向
      if (!['window', 'text', 'change', 'idle'].includes(k)) {
        throw new Error('desktop_wait kind must be one of: window | text | change | idle (got "' + k + '")');
      }
      const limit = Number(timeoutMs ?? 10000);
      const t0 = Date.now();
      const done = (ok, extra) => ({ ok, kind: k, ms: Date.now() - t0, ...(extra || {}) });

      if (k === 'window') {
        const wantGone = state === 'gone';
        const a = String(app || '').toLowerCase();
        // 只给了 window 没给 title/app 是很自然的写法，别让它变成“永远匹配”的空条件
        const ti = String(title || (a ? '' : (window || '')) || '').toLowerCase();
        if (!a && !ti) throw new Error('desktop_wait kind=window needs app or title (or window) to know what to wait for');
        const match = (w) => (!a || String(w.app || '').toLowerCase().includes(a)) && (!ti || String(w.title || '').toLowerCase().includes(ti));
        while (Date.now() - t0 < limit) {
          const hits = win32.listWindows({ visibleOnly: true }).filter(match);
          if (wantGone ? hits.length === 0 : hits.length > 0) return done(true, { window: wantGone ? null : hits[0], count: hits.length });
          await sleep(Number(intervalMs || 200));
        }
        return done(false, { error: 'timeout waiting for window', app, title, wantState: state || 'present' });
      }

      const w = window ? resolveWindowDefault(window) : null;
      if (!w) throw new Error('desktop_wait kind=' + k + ' needs window');

      if (k === 'text') {
        if (!text) throw new Error('desktop_wait kind=text needs text');
        const want = String(text);
        while (Date.now() - t0 < limit) {
          // 先问无障碍树（准、快、不怕窗口被挡）；读不到再 OCR
          try {
            const ux = uiaText(w.hwnd, { match: '' });
            if (ux && ux.ok && String(ux.text || '').includes(want)) {
              return done(true, { text: want, via: 'uia-text', source: ux.via });
            }
          } catch {}
          try {
            ensureForeground(w.hwnd);
            const cap = captureWindow(w, 1400);
            const res = ocrBuffer(cap.png, { scale: 1.2, prep: true });
            const hit = findLine(res, want);
            if (hit) {
              const kx = cap.width ? cap.rect.w / cap.width : 1;
              const ky = cap.height ? cap.rect.h / cap.height : 1;
              return done(true, { text: hit.text, via: 'ocr', box: { x: Math.round(hit.x * kx), y: Math.round(hit.y * ky), w: Math.round(hit.w * kx), h: Math.round(hit.h * ky) } });
            }
          } catch {}
          await sleep(Number(intervalMs || 600));
        }
        return done(false, { error: 'text never appeared', text: want, hint: 'Neither the accessibility text nor OCR found it. If the app is a game/canvas, give it more time; if the text differs (typo, hidden tab), check with desktop_text first.' });
      }

      const snap = () => {
        const rect = windowClientRect(w);
        if (!rect || !(rect.w > 0)) return null;
        return hash(grabPng(rect.x, rect.y, rect.w, rect.h, 900).png);
      };

      if (k === 'change') {
        const base = snap();
        while (Date.now() - t0 < limit) {
          await sleep(Number(intervalMs || 220));
          const now = snap();
          if (now !== null && base !== null && now !== base) return done(true, { changed: true });
        }
        return done(false, { changed: false, error: 'content did not change' });
      }

      if (k === 'idle') {
        const quiet = Number(quietMs || 500);
        let last = snap();
        let lastAt = Date.now();
        while (Date.now() - t0 < limit) {
          await sleep(Number(intervalMs || 150));
          const now = snap();
          if (now !== last) { last = now; lastAt = Date.now(); }
          else if (Date.now() - lastAt >= quiet) return done(true, { quietMs: Date.now() - lastAt });
        }
        return done(false, { error: 'never settled' });
      }

      throw new Error('unknown kind: ' + kind + ' (window | text | change | idle)');
    },
  });

  reg({
    name: 'desktop_text',
    description: 'Read the text of a window or of one control exactly (no OCR guessing): uses the accessibility text/value of the document or edit box, and falls back to OCR only when the app exposes no text. Use this instead of desktop_read whenever you need the real characters (an editor, a chat log, a form field, an error dialog). Returns text plus source so you know how much to trust it.',
    parameters: {
      window: { type: 'string', required: true, description: 'Target window: hwnd or title substring.' },
      match: { type: 'string', description: 'Optional control name substring: read that control instead of the whole document.' },
      limit: { type: 'number', description: 'Max characters returned (default 4000).' },
      fallbackOcr: { type: 'boolean', description: 'When the app exposes no text, run OCR on the window (default true).' },
    },
    async execute({ window, match, limit, fallbackOcr }) {
      const w = resolveWindowDefault(window);
      if (!w) throw new Error('window not found: ' + window);
      const refused = refusalFor(w, 'desktop_text');
      if (refused) return refused;
      const max = Math.max(200, Math.min(20000, Number(limit ?? 4000)));
      const t0 = Date.now();
      let res = null;
      let learnedCh = null;
      try { learnedCh = channelFor(w.app); } catch {}
      // 以前这里会按“学到的结论”直接跳过 UIA、只用 OCR。实测太危险：
      // 记事本这类程序某一次 UIA 读慢了会被记成“没有无障碍文本”，之后就永远读不到精确字符，
      // 用户看到的是“明明窗口里有字，读出来却是乱码/空的”。现在一律先问 UIA（几十毫秒），
      // 学到的结论只用来在结果里说明“这个程序通常只能看图”。
      {
        try { res = uiaText(w.hwnd, { match: match || '' }); } catch (e) { res = { ok: false, error: e && e.message }; }
        // Win11 记事本这类新式界面：刚打完字时 UIA 的文档值会短暂只剩 0~1 个字符（还会连累读回校验），
        // 等一会儿再问就有了。只在“明显读空了”的时候补问，正常情况不加任何延迟。
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const lenNow = res && res.ok && !res.error ? String(res.text == null ? '' : res.text).length : -1;
          if (lenNow > 1) break;
          await sleep(150);
          try { res = uiaText(w.hwnd, { match: match || '' }); } catch (e) { res = { ok: false, error: e && e.message }; }
        }
      }
      const uiaLen = res && res.ok && !res.error ? String(res.text == null ? '' : res.text).length : -1;
      // 有些程序（计算器这类 UWP）UIA 只把“窗口标题”当值返回，等于没读到内容。
      // 这种情况也要退到 OCR，不然模型会拿到一串没用的标题还以为读到了正文。
      const uiaTextStr = res && res.ok && !res.error ? String(res.text == null ? '' : res.text).trim() : '';
      const looksLikeTitleOnly = uiaTextStr.length > 0 && uiaTextStr.length <= 12 && uiaTextStr === String(w.title || '').trim();
      // 新版记事本（标签页）的 UIA 文档只回报 1 个字符，这种情况必须退到 OCR，否则用户会以为窗口是空的。
      if (res && res.ok && !res.error && uiaLen > 1 && !looksLikeTitleOnly) {
        const full = String(res.text == null ? '' : res.text);
        const out = {
          ok: true, window: w.hwnd, title: w.title, source: 'uia-' + (res.via || 'text'),
          role: res.role, control: res.name || undefined,
          length: full.length, truncated: full.length > max,
          text: full.slice(0, max), ms: Date.now() - t0,
        };
        if (!full.length) out.hint = 'The control reported an empty text — the document or field really is empty.';
        logTool('desktop_text', { ok: true, source: out.source, length: out.length });
        return out;
      }
      if (fallbackOcr === false) {
        return { ok: false, window: w.hwnd, title: w.title, error: (res && res.error) || 'app exposes no text', source: 'none', hint: 'Try desktop_read (OCR) for this window.' };
      }
      ensureForeground(w.hwnd);
      await sleep(80);
      const cap = captureWindow(w, 1400);
      const ocr = ocrBuffer(cap.png, { scale: 1.2, prep: true });
      const lines = (ocr.lines || []).map((l) => l.text);
      const text = lines.join('\n');
      // 证据式计票：只有 UIA 真的报错（不是「读到了但是空的」）才记「这个程序只能看图」。
      // 否则空文档会把记事本这类程序误标成没有无障碍文本，以后再读就只能靠 OCR 认错字。
      if (text && text.replace(/\s/g, '').length >= 8 && !(res && res.ok && !res.error)) {
        try { learn('app', 0, { app: w.app, channel: 'ocr', ok: false }); } catch {}
      }
      if (!text && uiaLen === 0) {
        return {
          ok: true, window: w.hwnd, title: w.title, source: 'uia-empty', length: 0, text: '', ms: Date.now() - t0,
          hint: 'The control reported an empty text — the document or field really is empty.',
        };
      }
      const out = {
        ok: !!text, window: w.hwnd, title: w.title, source: 'ocr',
        uiaLength: uiaLen,
        length: text.length, truncated: text.length > max, text: text.slice(0, max),
        warn: 'read by OCR: characters may be wrong, especially small CJK text',
        ms: Date.now() - t0,
      };
      logTool('desktop_text', { ok: out.ok, source: 'ocr', length: out.length });
      return out;
    },
  });

  reg({
    name: 'desktop_look',
    description: 'One call to see what is on screen right now: the foreground window, the short list of other windows, the clickable controls of the target window (numbered, with stable names and rects), optional OCR text, and optional screenshot with the same numbers drawn on it. Use this first, then act with desktop_click{name}, desktop_invoke, desktop_type. It replaces calling desktop_windows + desktop_tree (+ desktop_read) one after another.',
    output: imageOutput,
    parameters: {
      window: { type: 'string', description: 'Window to inspect: hwnd or title substring. Default: the foreground window.' },
      ocr: { type: 'boolean', description: 'Also read the window text with OCR (adds ~300-600ms; skip when the app exposes text via desktop_text).' },
      image: { type: 'boolean', description: 'Attach a screenshot with the control numbers drawn on it (set-of-marks). Best for vision models. Default: attached automatically when the window exposes almost no controls (self-drawn apps), because then looking is the only reliable way.' },
      vision: { type: 'boolean', description: 'Attach the screenshot even when the control tree is rich (default: auto).' },
      marks: { type: 'boolean', description: 'Draw numbers on the image (default true when image=true).' },
      max: { type: 'number', description: 'Max controls listed (default 80, cap 200).' },
      maxDim: { type: 'number', description: 'Image long side (default 1280).' },
      windowList: { type: 'number', description: 'How many other windows to list by title (default 8).' },
      sinceLast: { type: 'boolean', description: '只回跟上次不同之处（默认 true）。同一窗口反复看时省掉重复的控件，编号不变。' },
      full: { type: 'boolean', description: '强制返回完整控件表（默认 false）。' },
    },
    async execute({ window, ocr, image: imageArg, vision: visionArg, marks, max, maxDim, windowList, sinceLast, full }) {
      const t0 = Date.now();
      const fg = win32.foregroundWindow();
      // 不指定窗口时：优先前台窗口；前台句柄可能已经失效（窗口刚关掉），这时退到最上面的可见窗口，而不是直接报错。
      let w = null;
      try { w = window ? resolveWindowDefault(window) : (fg ? resolveWindowDefault(fg) : null); } catch { w = null; }
      if (!window && w) {
        const NOISE_APP0 = /^(NVIDIA Overlay|TextInputHost|ShellExperienceHost|StartMenuExperienceHost|SearchHost|LockApp|TabTip|explorer|ApplicationFrameHost)\.exe$/i;
        if (NOISE_APP0.test(String(w.app || '')) || /^(Program Manager|Desktop)$/i.test(String(w.title || ''))) w = null;
      }
      if (!w && !window) {
        try {
          const NOISE_APP = /^(NVIDIA Overlay|TextInputHost|ShellExperienceHost|StartMenuExperienceHost|SearchHost|LockApp|TabTip|explorer|ApplicationFrameHost)\.exe$/i;
          const cand = win32.listWindows({ visibleOnly: true }).filter((x) => !NOISE_APP.test(String(x.app || '')) && !x.iconic);
          if (cand[0]) w = cand[0];
        } catch {}
      }
      if (!w && !window) { try { w = resolveWindowDefault(''); } catch {} }
      if (w) {
        const st0 = win32.windowState(w.hwnd);
        if (st0 && st0.minimized) {
          return { ok: false, minimized: true, window: { hwnd: w.hwnd, app: w.app, title: w.title }, error: 'window "' + String(w.title || w.hwnd) + '" is minimized. Restore it first: desktop_window{action:"restore"}, or call desktop_look without `window` to see what is on screen now.' };
        }
      }
      if (!w) throw new Error('window not found: ' + window);
      const refused = refusalFor(w, 'desktop_look');
      if (refused) return refused;
      pulse('看一眼屏幕', { reset: true });

      const sinceLastEff = full === true ? false : sinceLast;
      const limit = Math.max(10, Math.min(200, Number(max ?? 80)));
      const all = win32.listWindows({ visibleOnly: true });
      const others = all.filter((x) => x.hwnd !== w.hwnd).slice(0, Math.max(0, Number(windowList ?? 8)))
        .map((x) => ({ hwnd: x.hwnd, app: x.app, title: String(x.title || '').slice(0, 60), z: x.z, foreground: !!x.foreground, minimized: !!x.iconic }));

      let elements = [];
      let treeError = null;
      let uiaDown = null;
      try {
        const h0 = uiaHealth();
        if (h0 && h0.ok === false) {
          uiaDown = { openForMs: h0.openForMs, fails: h0.fails, lastError: h0.lastError || null, note: '这台机器的无障碍接口（PowerShell）暂时调不通，这次直接走截图，不白等：约 ' + Math.max(1, Math.round((h0.openForMs || 0) / 1000)) + ' 秒后会自动再试。' };
          throw new Error('uia breaker open');
        }
        const tree = uiaTree(w.hwnd, { depth: 6, max: 600 });
        elements = (tree.elements || []).slice(0, limit).map((e, i) => ({
          n: i + 1, ref: 'e' + (i + 1), role: e.role, name: String(e.name || '').slice(0, 80),
          rect: { x: e.x, y: e.y, w: e.w, h: e.h }, pats: e.pats || [],
        }));
        rememberLook(w.hwnd, elements);
      } catch (e) { treeError = e && e.message; }

      // 控件树很稀（Chromium/Electron、游戏画面）时，顺手把能读到的文字带上——这一步不额外花调用
      let autoText = null;
      if (elements.length <= 8) {
        try {
          const ux = uiaText(w.hwnd, { match: '' });
          if (ux && ux.ok && String(ux.text || '').trim().length > 0) {
            autoText = { source: 'uia-' + (ux.via || 'text'), length: String(ux.text).length, text: String(ux.text).slice(0, 1200) };
          }
        } catch {}
      }

      const out = {
        ok: true,
        foreground: fg ? (all.find((x) => x.hwnd === fg) || { hwnd: fg }).title : null,
        window: { hwnd: w.hwnd, app: w.app, title: w.title, rect: w.bounds },
        others,
        controlCount: elements.length,
        controls: elements,
        ...(autoText ? { text: autoText } : {}),
        ...(elements.length <= 8 && !autoText ? { sparseHint: 'This window exposes almost no controls (typical for Chromium/Electron apps and canvas UIs). For web pages use the built-in browser tools; to read the screen use desktop_text or desktop_read; to click something you can see, use desktop_click{text} or coordinates from an OCR result.' } : {}),
        ms: Date.now() - t0,
      };
      if (treeError) out.treeError = treeError;
      if (uiaDown) out.uiaDown = uiaDown;
      if (/^(Program Manager|Desktop)$/i.test(String(w.title || ''))) {
        out.desktopOnly = true;
        out.hint = '现在屏幕焦点在桌面上（没有可操作的程序窗口）。先 desktop_windows 看有哪些窗口，或让用户把目标窗口打开/还原，再回来 look。';
      }

      // 只回变化：同一窗口、同一编号顺序时，重复的控件不再重发（省 token，也让模型不用重读）。
      try {
        const nowAt = Date.now();
        const prev = LAST_SCREEN.get(w.hwnd);
        const usable = prev && nowAt - prev.at < DIGEST_TTL && sinceLastEff !== false && elements.length > 0;
        const d = screenDigest(usable ? prev.els : null, elements, { prevId: prev ? prev.id : 'last', curId: 's' + nowAt });
        if (usable && d.mode === 'same') {
          out.controls = [];
          out.same = true;
          out.digest = { mode: 'same', sameCount: d.sameCount, since: prev.at, note: d.note };
        } else if (usable && d.mode === 'diff') {
          const keep = new Set(d.changed);
          out.controls = elements.filter((e) => keep.has(e.n));
          out.digest = { mode: 'diff', changed: d.changed, sameCount: d.sameCount, since: prev.at, note: d.note };
        } else {
          const pt = poorTree(elements);
          out.digest = { mode: 'full' };
          if (pt.poor) out.treeQuality = { poor: true, named: pt.named, total: pt.total, note: '这个窗口能读到的控件很少（自绘界面/网页画布），看图比读控件树可靠：传 image:true 或看下面附的截图。' };
        }
        LAST_SCREEN.set(w.hwnd, { at: nowAt, id: 's' + nowAt, els: elements });
      } catch {}
      if (elements.length <= 8) {
        out.hint = '这个窗口几乎不暴露控件（Chromium/Electron、自绘界面都这样）。最可靠的做法是看图：上面附了截图和 vision 换算说明，按图里的位置点；网页优先用内置浏览器工具，读字优先用 desktop_text。';
        out.sparseTree = true;
      }
      // 按 app 记通道：命名控件够多说明“读无障碍树”这条路对它是靠谱的，否则记成只能看图。
      try {
        const named = elements.filter((e) => e.name).length;
        const good = elements.length >= 8 && named >= 5;
        // 只在“明确读到东西”时记 uia。控件少不记票——窗口还没渲染完/刚打开时控件也会很少，
        // 那种情况学进去会把好程序越学越差（这个坑踩过：记事本被记成只能看图，读字全走 OCR）。
        if (good) learn('app', 0, { app: w.app, channel: 'uia', ok: true });
        const learned = channelFor(w.app);
        if (learned) out.learnedChannel = learned;
      } catch {}
      if (isBrowserApp(w.app)) {
        out.browserHint = 'This is a browser window. For web pages prefer the built-in browser tools (dsh_browser_*) — they read the page structure and do not move the mouse. Use desktop_* here only when you must drive the browser UI itself.';
      }

      if (ocr) {
        try {
          ensureForeground(w.hwnd);
          const cap = captureWindow(w, 1400);
          const r = ocrBuffer(cap.png, { scale: 1.2, prep: true });
          const kx = cap.width ? cap.rect.w / cap.width : 1;
          const ky = cap.height ? cap.rect.h / cap.height : 1;
          out.ocr = (r.lines || []).slice(0, 60).map((l) => ({
            text: l.text, x: Math.round(l.x * kx), y: Math.round(l.y * ky), w: Math.round(l.w * kx), h: Math.round(l.h * ky),
          }));
          out.ocrMs = Date.now() - t0;
        } catch (e) { out.ocrError = e && e.message; }
      }

      // 看图优先：控件树稀（自绘应用）时，图比文字可靠得多，默认就把图给上。
      const sparse = elements.length <= 8;
      let learnedCh = null;
      try { learnedCh = channelFor(w.app); } catch {}
      const image = imageArg === true || (imageArg !== false && (sparse || visionArg === true || learnedCh === 'image')) || visionArg === true;
      if (learnedCh) out.channel = learnedCh;
      if (image) {
        try {
          const st0 = win32.windowState(w.hwnd);
          if (st0 && st0.minimized) {
            throw new Error('window "' + String(w.title || w.hwnd) + '" is minimized, so it cannot be captured. Restore it first: desktop_window{action:"restore"}.');
          }
          let rect = windowClientRect(w);
          if (rect.w <= 0 || rect.h <= 0) throw new Error('window has no client area (minimized?)');
          // 让窗口自己画一份：屏幕抓取在被盖住时会截到“别人”，坐标/读字就全错位了。
          let img = null;
          try {
            const printed = grabWindowPng(w.hwnd, 0);
            if (printed && printed.png) {
              const dec = decodePng(printed.png);
              const rgb = Buffer.alloc(dec.width * dec.height * 3);
              if (dec.channels === 3) dec.data.copy(rgb);
              else for (let i = 0, j = 0; i < dec.data.length; i += 4, j += 3) { rgb[j] = dec.data[i]; rgb[j + 1] = dec.data[i + 1]; rgb[j + 2] = dec.data[i + 2]; }
              img = { width: dec.width, height: dec.height, rgb };
              rect = printed.rect || rect;
            }
          } catch {}
          if (!img) img = grabScreen(rect.x, rect.y, rect.w, rect.h);
          const capDim = Number(maxDim ?? 1280) || 0;
          if (capDim && Math.max(img.width, img.height) > capDim) {
            const k = capDim / Math.max(img.width, img.height);
            img = downscaleImg(img, Math.max(1, Math.round(img.width * k)), Math.max(1, Math.round(img.height * k)));
          }
          if (marks !== false && elements.length) {
            const sx = rect.w ? img.width / rect.w : 1;
            const sy = rect.h ? img.height / rect.h : 1;
            const clickable = elements.filter((e) => e.name && (e.pats || []).length && e.rect.w >= 18 && e.rect.h >= 14);
            const items = clickable.slice(0, 25).map((e) => ({
              rect: { x: (e.rect.x - rect.x) * sx, y: (e.rect.y - rect.y) * sy, w: e.rect.w * sx, h: e.rect.h * sy },
              label: e.n,
            }));
            img = annotate(img, items, { scale: 3 });
          }
          const png = encodePng(img.width, img.height, img.rgb);
          const ref = await attach(png, 'desktop-look-' + Date.now() + '.png');
          if (ref) out.image = ref;
          out.imageSize = { width: img.width, height: img.height };
          const kx = img.width ? rect.w / img.width : 1;
          const ky = img.height ? rect.h / img.height : 1;
          out.vision = {
            imageSize: { width: img.width, height: img.height },
            clientSize: { width: rect.w, height: rect.h },
            scale: { x: Number(kx.toFixed(4)), y: Number(ky.toFixed(4)) },
            clickFrom: '在你看到的图上量出像素 (ix,iy)，换算成窗口内坐标 (ix*scale.x, iy*scale.y)，再调 desktop_click{window,x,y}（x/y 是窗口内坐标）。',
            note: '带编号的方框就是可点的控件；编号对上 controls 里的 n。看不清细节就调大 maxDim 再来一次。',
          };
        } catch (e) { out.imageError = e && e.message; }
      }

      out.ms = Date.now() - t0;
      settle(true, '已就绪');
      logTool('desktop_look', { hwnd: w.hwnd, controls: elements.length, ocr: !!ocr, image: !!image });
      return out;
    },
  });

  reg({
    name: 'desktop_tree',
    description: 'Read the UI Automation (UIA) control tree of a window as a NUMBERED list: index, role, name, screen rect, patterns. Pass an index to desktop_click(control=N, expect={role,name}) to press it exactly, with an identity check that refuses to click a control that moved. meaningfulOnly (default true) drops decorative containers and reports how many were filtered, which cuts the payload from ~700 elements to dozens. Returns [] for apps with no UIA provider (Electron/Qt draw their own UI) — fall back to desktop_read there.',
    output: textOutput,
    parameters: {
      window: { type: 'string', required: true, description: 'Target window: hwnd or a title substring.' },
      depth: { type: 'number', description: 'Max depth (default 4, max 12).' },
      max: { type: 'number', description: 'Max elements to return after filtering (default 80).' },
      query: { type: 'string', description: 'Only return elements whose name contains this text.' },
      meaningfulOnly: { type: 'boolean', description: 'Drop decorative containers (default true). Set false to see every element.' },
    },
    async execute({ window, depth, max, query, meaningfulOnly }) {
      const w = resolveWindowDefault(window);
      if (!w) throw new Error('window not found: ' + window);
      const t0 = Date.now();
      const want = Math.max(1, Math.min(Number(max) || 80, 400));
      // 深度上限 8：UIA 树深到 99 时单次返回 12KB 文本，模型读它比读图还贵，而且再深也没有新东西
      const dep = Math.max(1, Math.min(8, Number(depth ?? 4) || 4));
      const res = uiaTree(w.hwnd, { depth: dep, max: Math.min(600, want * 6) });
      const ACTION_OF = [['Invoke', 'click'], ['Toggle', 'toggle'], ['SelectionItem', 'select'],
        ['ExpandCollapse', 'expand'], ['Value', 'fill'], ['ScrollItem', 'scroll']];
      const actionOf = (pats) => {
        for (const [pat, act] of ACTION_OF) if ((pats || []).includes(pat)) return act;
        return null;
      };
      const all = (res.elements || []).map((e, i) => ({
        index: i, role: e.role, name: e.name,
        rect: { x: e.x, y: e.y, w: e.w, h: e.h },
        pats: e.pats, action: actionOf(e.pats), depth: e.depth,
      }));
      const controlTotal = all.length;
      const INTERACTIVE = new Set(['Button', 'MenuItem', 'CheckBox', 'RadioButton', 'Edit', 'ComboBox', 'TabItem', 'ListItem', 'TreeItem', 'Hyperlink', 'SplitButton', 'Slider', 'Spinner', 'ToolBar', 'Menu', 'Text']);
      const keep = meaningfulOnly === false ? () => true : (e) => {
        const named = !!(e.name && String(e.name).trim());
        if (INTERACTIVE.has(e.role)) return true;
        if (e.role === 'Pane' && named) return true;          // #32770 对话框等
        if (e.role === 'Window' && named) return true;
        if (named && e.pats && e.pats.length > 0) return true;
        return false;
      };
      let els = all.filter(keep);
      const q = String(query || '').toLowerCase();
      if (q) els = els.filter((e) => String(e.name || '').toLowerCase().includes(q));
      const filteredOut = controlTotal - els.length;
      const shown = els.slice(0, want);
      const out = {
        ok: true, window: w.hwnd, title: res.title || w.title,
        controlTotal, returned: shown.length, filteredOut, ms: Date.now() - t0,
        elements: shown,
        hint: 'action says what the control accepts: click (desktop_click{control:N}), fill (desktop_type{control-ish name}), toggle, select, expand, scroll. desktop_click{control:N, expect:{role,name}} re-reads the tree and refuses if the control changed.',
      };
      const actionable = shown.filter((e) => INTERACTIVE.has(e.role) || (e.pats && e.pats.length > 1)).length;
      if (!actionable && !q) {
        try {
          const cap = captureWindow(w, 1200);
          const r = ocrBuffer(cap.png, { scale: 1.2, prep: true });
          out.uia = 'empty';
          out.fallback = 'ocr';
          out.ocrSample = (r.lines || []).slice(0, 12).map((l) => l.text);
          out.hint = 'No UIA controls here (Electron/Qt/canvas UI). Use desktop_read for the text, or desktop_click{text} to click by OCR text.';
        } catch (e) {
          out.hint = 'No UIA controls, and the OCR fallback failed: ' + (e && e.message);
        }
      }
      return plain(out);
    },
  });

  reg({
    name: 'desktop_invoke',
    lock: true,
    description: 'Trigger a UIA control by its name — Invoke a button/menu item, Toggle a checkbox, Select a tab/list item, Expand a menu, or Focus an input. This is the most reliable way to press a control: it does not move the mouse or need the window in front. Use desktop_tree first to see which names and patterns exist.',
    output: textOutput,
    parameters: {
      window: { type: 'string', required: true, description: 'Target window: hwnd or title substring.' },
      text: { type: 'string', required: true, description: 'Visible name of the control (alias: name). Matched case-insensitively: an exact name wins, otherwise the unique substring. If several controls match, nothing is invoked and the candidates are returned.' },
      name: { type: 'string', description: 'Alias of text.' },
      action: { type: 'string', description: 'invoke | toggle | select | expand | focus (default invoke).' },
      match: { type: 'string', description: 'Name matching: auto (default: exact first, then unique substring) | exact | substring.' },
      role: { type: 'string', description: 'Optional control type filter, e.g. "Button", "MenuItem".' },
      depth: { type: 'number', description: 'Search depth (default 6).' },
    },
    async execute({ window, text, name, action, match, role, depth }) {
      const label = text || name;
      // 兼容：有人把控件名写进 match（match 只在 auto/exact/substring 时才是匹配模式）
      const matchIsMode = match === undefined || ['auto', 'exact', 'substring'].includes(match);
      const ctrlName = label || (matchIsMode ? '' : match);
      const matchMode = matchIsMode ? (match || 'auto') : 'auto';
      if (!ctrlName) throw new Error('desktop_invoke needs the control name: pass text (or name), e.g. {window:"记事本", text:"保存"}');
      const text2 = ctrlName;
      const w = resolveWindowDefault(window);
      if (!w) throw new Error('window not found: ' + window);
      const refused = refusalFor(w, 'desktop_invoke');
      if (refused) return refused;
      pulse('触发「' + text2 + '」', { reset: true });
      const t0 = Date.now();
      const res = uiaAct(w.hwnd, { match: text2, action: action || 'invoke', depth: depth ?? 6, matchMode, role: role || '' });
      const out = plain({
        ok: !!(res.ok && res.done),
        window: w.hwnd,
        title: w.title,
        matched: res.matched,
        matchedRole: res.matchedRole,
        matchKind: res.matchKind,
        rect: res.rect,
        action: res.action,
        patterns: res.patterns,
        done: !!res.done,
        ambiguous: !!res.ambiguous,
        candidates: res.candidates,
        suggestions: res.suggestions,
        error: res.error,
        ms: Date.now() - t0,
      });
      settle(out.ok, out.ok ? '已触发' : '未触发');
      logTool('desktop_invoke', { ok: out.ok, matched: out.matched, matchedRole: out.matchedRole, ambiguous: out.ambiguous, error: out.error });
      return out;
    },
  });

  reg({
    name: 'desktop_sequence',
    lock: true,
    description: 'Run several desktop actions in ONE call: focus, click (control/text/x,y), type, key, scroll, wait, read, screenshot. Add settle:true to a click step to wait until that area stops changing before the next step. Each step is an object {action, ...}. dryRun returns the plan without touching anything; stopOnError (default true) halts on the first failure; a step limit (maxSteps, 24) bounds runaway loops; the user can abort at any moment by holding Esc. Prefer this for any multi-step task: it replaces N round trips with one.',
    parameters: {
      window: { type: 'string', required: true, description: 'Target window: hwnd or a title substring.' },
      steps: { type: 'array', items: { type: 'object' }, description: 'Steps: {action:"click",ref|name|control|text|x,y|fx,fy} | {action:"type",text,submit} | {action:"key",key} | {action:"scroll",clicks,direction} | {action:"wait",ms} | {action:"focus"} | {action:"read"} | {action:"screenshot"}.' },
      dryRun: { type: 'boolean', description: 'Only validate and describe the steps, do not execute them.' },
      watchSteer: { type: 'boolean', description: 'Default true: check the user steering file (desktop_steer) before every step and stop as soon as they type something. Pass false to ignore it.' },
      stopOnError: { type: 'boolean', description: 'Stop at the first failing step (default true).' },
      maxSteps: { type: 'number', description: 'Hard limit on step count (default and max 24).' },
    },
    async execute({ window, steps, dryRun, stopOnError, maxSteps, watchSteer }) {
      const w = resolveWindowDefault(window);
      if (!w) throw new Error('window not found: ' + window);
      const refused = refusalFor(w, 'desktop_sequence');
      if (refused) return refused;
      const planned = Array.isArray(steps) ? steps.length : 0;
      pulse('准备执行 ' + planned + ' 步', { reset: true });
      const rect0 = windowClientRect(w);
      const keyMap = { enter: 0x0d, esc: 0x1b, tab: 0x09, space: 0x20, backspace: 0x08, delete: 0x2e, up: 0x26, down: 0x28, left: 0x25, right: 0x27, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22 };
      let stepNo = 0;
      const watch = watchSteer !== false;
      const pollSteerCmd = () => { try { return pollSteer({ stableMs: 650 }); } catch { return null; } };
      const primitives = {
        cancelled: () => { const stop = escPending() || win32.escapePressed(); if (stop) consumeEsc(); return stop; },
        // 用户随时可以在 steer.txt 里写一句话指挥我；下一步开始前读一次。
        pollSteer: () => (watch ? pollSteerCmd() : null),
        sleep: (ms) => sleep(Math.max(0, Math.min(Number(ms) || 0, 15000))),
        // 上一次点击落点：{settle:true} 靠它判断“这一片像素稳定下来没有”。
        lastAt: null,
        waitSettled: async (timeoutMs) => {
          const at = primitives.lastAt;
          if (!at) { await sleep(320); return { ok: true, waited: 320 }; }
          const probe = () => { try { const g = grabScreen(at.x - 170, at.y - 26, 340, 52); return hash(g.rgb); } catch { return null; } };
          const t0 = Date.now();
          const limit = Math.max(400, Math.min(Number(timeoutMs) || 3000, 8000));
          let prev = probe();
          let stableSince = 0;
          while (Date.now() - t0 < limit) {
            await sleep(140);
            const now = probe();
            if (now && prev && now === prev) {
              if (!stableSince) stableSince = Date.now();
              if (Date.now() - stableSince >= 260) return { ok: true, waited: Date.now() - t0 };
            } else stableSince = 0;
            prev = now;
          }
          return { ok: Boolean(stableSince), waited: Date.now() - t0 };
        },
        exec: async (action, step) => {
          stepNo++;
          pulse('第 ' + stepNo + ' 步 · ' + String(action), { progress: planned ? { done: stepNo - 1, total: planned } : null });
          if (action === 'focus') return { ok: ensureForeground(w.hwnd) };
          if (action === 'wait') { await sleep(step.ms ?? 300); return { ok: true }; }
          if (action === 'read') {
            if (!ensureForeground(w.hwnd)) return { ok: false, error: 'cannot focus' };
            await sleep(100);
            const cap = captureWindow(w, 1400);
            const r = ocrBuffer(cap.png, { scale: 1.2, prep: true });
            return { ok: true, lines: (r.lines || []).slice(0, step.limit || 40).map((l) => l.text) };
          }
          if (action === 'screenshot') {
            const ref = await attach(grabPng(rect0.x, rect0.y, rect0.w, rect0.h, 1400).png, 'seq-' + Date.now() + '.png');
            return { ok: true, image: ref || undefined, path: ref ? undefined : 'attachments service unavailable' };
          }
          if (action === 'key') {
            if (!ensureForeground(w.hwnd)) return { ok: false, error: 'cannot focus' };
            let chord;
            try { chord = parseKeyChord(step.key); } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
            const n = Math.max(1, Math.min(20, Number(step.repeat || 1)));
            for (let i = 0; i < n; i++) { win32.pressCombo(chord.vk, chord.mods.includes('ctrl') || chord.mods.includes('win'), chord.mods.includes('shift'), chord.mods.includes('alt')); await sleep(70); }
            return { ok: true, key: chord.key, mods: chord.mods };
          }
          if (action === 'scroll') {
            const n = Math.max(1, Math.min(20, Number(step.clicks || step.amount || 3)));
            const down = String(step.direction || 'down').toLowerCase() !== 'up';
            const vk = down ? 0x22 : 0x21;
            if (!ensureForeground(w.hwnd)) return { ok: false, error: 'cannot focus' };
            for (let i = 0; i < n; i++) { win32.pressCombo(vk, false, false, false); await sleep(90); }
            return { ok: true };
          }
          if (action === 'type') {
            if (!ensureForeground(w.hwnd)) return { ok: false, error: 'cannot focus' };
            win32.setClipboardText(String(step.text ?? ''));
            await sleep(400);
            try { const ed = win32.findEditableChild(w.hwnd); if (ed) win32.sendPaste(ed.hwnd); else win32.pressCombo(0x56, true, false, false); }
            catch { win32.pressCombo(0x56, true, false, false); }
            await sleep(220);
            if (step.submit) { win32.pressCombo(0x0d, false, false, false); await sleep(150); }
            return { ok: true, text: String(step.text ?? '').slice(0, 40) };
          }
          if (action === 'click') {
            if (!ensureForeground(w.hwnd)) return { ok: false, error: 'cannot focus' };
            await sleep(100);
            let cx, cy, label = '';
            if (step.ref) {
              const got = lookupRef(w.hwnd, step.ref);
              if (!got || got.error) return { ok: false, error: (got && got.error) || 'ref not found', ref: step.ref };
              const r = got.hit.rect;
              if (!(r && r.w > 0 && r.h > 0)) return { ok: false, error: 'that control has no clickable rect', ref: step.ref };
              cx = Math.round(r.x + r.w / 2); cy = Math.round(r.y + r.h / 2); label = got.hit.name;
            } else if (step.control !== undefined && step.control !== null) {
              const tree = uiaTree(w.hwnd, { depth: 6, max: 600 });
              const el = (tree.elements || [])[Number(step.control)];
              if (!el) return { ok: false, error: 'control index out of range' };
              const want = step.expect;
              if (want) {
                const wn = typeof want === 'string' ? want : String(want.name || '');
                const wr = typeof want === 'object' ? String(want.role || '') : '';
                if ((wn && !String(el.name || '').toLowerCase().includes(wn.toLowerCase())) || (wr && String(el.role) !== wr)) {
                  return { ok: false, error: 'control identity mismatch', actual: el.role + ' "' + el.name + '"' };
                }
              }
              cx = Math.round(el.x + el.w / 2); cy = Math.round(el.y + el.h / 2); label = el.name;
            } else if (step.name) {
              const found = findControl(w.hwnd, { name: step.name, role: step.role || '', matchMode: step.match || 'exact' });
              if (!found.ok || !found.rect) return { ok: false, error: found.error || 'control not found', suggestions: found.suggestions, candidates: found.candidates };
              const r = found.rect;
              cx = Math.round(r.x + r.w / 2); cy = Math.round(r.y + r.h / 2); label = found.matched;
            } else if (step.text) {
              const cap = captureWindow(w, 1400);
              const res = ocrBuffer(cap.png, { scale: 1.5, prep: true });
              const hit = findLine(res, step.text);
              if (!hit) return { ok: false, error: 'text not found: ' + step.text };
              const kx = cap.width ? cap.rect.w / cap.width : 1, ky = cap.height ? cap.rect.h / cap.height : 1;
              cx = cap.rect.x + Math.round((hit.x + hit.w / 2) * kx);
              cy = cap.rect.y + Math.round((hit.y + hit.h / 2) * ky);
              label = hit.text;
            } else if (step.x !== undefined && step.y !== undefined) {
              const r = windowClientRect(w);
              cx = r.x + Number(step.x); cy = r.y + Number(step.y);
            } else if (step.fx !== undefined || step.fy !== undefined) {
              const r = windowClientRect(w);
              cx = r.x + Math.round((step.fx ?? 0.5) * r.w); cy = r.y + Math.round((step.fy ?? 0.5) * r.h);
            } else {
              return { ok: false, error: 'click step needs control, text, x/y or fx/fy' };
            }
            pulse('点击 ' + (label ? '「' + label + '」' : '(' + cx + ', ' + cy + ')'), { progress: planned ? { done: stepNo - 1, total: planned } : null });
            win32.screenClick(cx, cy);
            primitives.lastAt = { x: cx, y: cy };
            // settle:true = 等这一片像素自己稳定（答题页点完要约 1s 才让「下一题」可点，固定 sleep 会被吞）
            if (step.settle === true) return { ok: true, at: { x: cx, y: cy }, text: label };
            await sleep(step.settle ?? 350);
            return { ok: true, at: { x: cx, y: cy }, text: label };
          }
          return { ok: false, error: 'unknown action: ' + action };
        },
      };
      const res = await runSequence({ steps, dryRun: !!dryRun, stopOnError: stopOnError !== false, maxSteps, primitives });
      consumeEsc();
      const out = plain({ ...res, window: { hwnd: w.hwnd, title: w.title } });
      settle(out.ok !== false && !out.cancelled, out.cancelled ? '已按 Esc 停止' : (out.ok !== false ? '执行完成' : '中途停止'));
      logTool('desktop_sequence', { ok: out.ok !== false, executed: out.executed, failed: out.failed, cancelled: out.cancelled, window: w.hwnd, title: w.title });
      return out;
    },
  });

  reg({
    name: 'desktop_scroll',
    description: 'Scroll inside a window with the real mouse wheel (no focus needed: the wheel goes to whatever is under the pointer). Give client coordinates or fractions to pick the spot to scroll over; defaults to the window centre. Returns whether the pixels actually changed, so you can tell "scrolled to the end" from "this list does not scroll".',
    parameters: {
      window: { type: 'string', required: true, description: 'Target window: hwnd or a title substring.' },
      amount: { type: 'number', description: 'Wheel clicks (default 3). Larger scrolls further.' },
      direction: { type: 'string', description: 'up | down | left | right (default down).' },
      x: { type: 'number', description: 'Client-area x to scroll over (default: window centre).' },
      y: { type: 'number', description: 'Client-area y to scroll over.' },
      fx: { type: 'number', description: 'Fractional x 0..1 of the client area.' },
      fy: { type: 'number', description: 'Fractional y 0..1 of the client area.' },
      restore: { type: 'boolean', description: 'Put the mouse cursor back afterwards (default true).' },
    },
    lock: true,
    async execute({ window, amount, direction, x, y, fx, fy, restore }) {
      const w = resolveWindowDefault(window);
      if (!w) throw new Error('window not found: ' + window);
      const refused = refusalFor(w, 'desktop_scroll');
      if (refused) return refused;
      const rect = windowClientRect(w);
      const px = rect.x + Math.round(x !== undefined ? Number(x) : (fx !== undefined ? fx * rect.w : rect.w / 2));
      const py = rect.y + Math.round(y !== undefined ? Number(y) : (fy !== undefined ? fy * rect.h : rect.h / 2));
      const dir = String(direction || 'down').toLowerCase();
      const n = Math.max(1, Math.abs(Number(amount) || 3));
      const vertical = dir === 'up' || dir === 'down';
      const sign = dir === 'up' || dir === 'left' ? 1 : -1;
      const step = 120 * sign;
      const probe = { x: Math.max(0, px - 200), y: Math.max(0, py - 160), w: Math.min(400, rect.w), h: Math.min(320, rect.h) };
      const before = hash(grabPng(probe.x, probe.y, probe.w, probe.h).png);
      const prevCursor = win32.cursorPos();
      pulse('滚动 ' + (vertical ? '上下' : '左右'));
      for (let i = 0; i < n; i++) {
        win32.scrollAt(px, py, { delta: step, horizontal: !vertical });
        await sleep(60);
      }
      await sleep(220);
      const after = hash(grabPng(probe.x, probe.y, probe.w, probe.h).png);
      if (restore !== false && prevCursor) win32.setCursor(prevCursor.x, prevCursor.y);
      const changed = before !== after;
      settle(changed, changed ? '已滚动' : '滚不动了');
      logTool('desktop_scroll', { hwnd: w.hwnd, at: { x: px, y: py }, amount: n, direction: dir, changed });
      return {
        ok: true, window: w.hwnd, title: w.title, at: { x: px, y: py }, amount: n, direction: dir, changed,
        observe: verdict({ comparable: true, changed, scrolled: true }),
        hint: changed ? undefined : 'The area did not move: either it is already at the end, or this content does not scroll by wheel (use the scrollbar, or a control that scrolls).',
      };
    },
  });

  // 用户中途插话指挥：一个普通文本文件，长操作每一步之间读它。
  reg({
    name: 'desktop_steer',
    description: '用户随时可以给你下新指令的通道：一个普通文本文件。开始一段长操作前先 open 一下，用户就能边看边打字指挥；desktop_sequence / desktop_course 会在每一步之间自动读它，读到新指令就停下并以 interrupted:true 返回，你据此修正再继续。',
    parameters: {
      action: { type: 'string', description: 'open (打开那个文件给用户写) | read (现在写了什么) | poll (有没有新指令) | clear (清空) | status (路径与状态)' },
    },
    async execute({ action }) {
      const a = String(action || 'status').toLowerCase();
      if (a === 'open') { const r = openSteer(); return { ok: r.ok !== false, ...r, how: '让用户在这个文件里打字，写完 Ctrl+S；我会在下一步看到。' }; }
      if (a === 'read') return { ok: true, ...readSteer() };
      if (a === 'poll') { const hit = pollSteer({ stableMs: 650 }); return hit ? { ok: true, found: true, ...hit } : { ok: true, found: false, path: steerPath() }; }
      if (a === 'clear') { const r = clearSteer(); return { ok: r.ok !== false, ...r }; }
      const p = ensureSteerFile();
      return { ok: true, action: 'status', path: p, exists: true, hint: 'action=open 可以打开它让用户写指令。' };
    },
  });

  reg({
    name: 'desktop_drag',
    description: 'Drag with the real mouse from one point to another inside a window (client coordinates or fractions): press, move in small steps, release. Use it for sliders, selecting text, moving files or resizing by handle. The window is focused first.',
    parameters: {
      window: { type: 'string', required: true, description: 'Target window: hwnd or a title substring.' },
      fromX: { type: 'number', description: 'Client x where the drag starts.' },
      fromY: { type: 'number', description: 'Client y where the drag starts.' },
      toX: { type: 'number', description: 'Client x where the drag ends.' },
      toY: { type: 'number', description: 'Client y where the drag ends.' },
      fromFx: { type: 'number', description: 'Fractional start x 0..1 (alternative to fromX).' },
      fromFy: { type: 'number', description: 'Fractional start y 0..1.' },
      toFx: { type: 'number', description: 'Fractional end x 0..1 (alternative to toX).' },
      toFy: { type: 'number', description: 'Fractional end y 0..1.' },
      steps: { type: 'number', description: 'Intermediate mouse moves (default 12). More steps help apps that need a real drag gesture.' },
    },
    lock: true,
    async execute({ window, fromX, fromY, toX, toY, fromFx, fromFy, toFx, toFy, steps }) {
      const w = resolveWindowDefault(window);
      if (!w) throw new Error('window not found: ' + window);
      const refused = refusalFor(w, 'desktop_drag');
      if (refused) return refused;
      ensureForeground(w.hwnd);
      await sleep(120);
      const rect = windowClientRect(w);
      const ax = rect.x + Math.round(fromX !== undefined ? Number(fromX) : (fromFx ?? 0.5) * rect.w);
      const ay = rect.y + Math.round(fromY !== undefined ? Number(fromY) : (fromFy ?? 0.5) * rect.h);
      const bx = rect.x + Math.round(toX !== undefined ? Number(toX) : (toFx ?? 0.5) * rect.w);
      const by = rect.y + Math.round(toY !== undefined ? Number(toY) : (toFy ?? 0.5) * rect.h);
      const vs = virtualScreen();
      const inside = (x, y) => x >= vs.x && y >= vs.y && x < vs.x + vs.w && y < vs.y + vs.h;
      if (!inside(ax, ay) || !inside(bx, by)) {
        return {
          ok: false,
          error: `drag point is outside the screen (from ${ax},${ay} to ${bx},${by}; screen is ${vs.w}x${vs.h})`,
          hint: 'Use client coordinates inside the window, or fx/fy fractions in 0..1.',
        };
      }
      const before = hash(grabPng(rect.x, rect.y, rect.w, rect.h).png);
      pulse('拖拽');
      win32.dragFromTo(ax, ay, bx, by, { steps: Number(steps) || 12 });
      await sleep(320);
      const after = hash(grabPng(rect.x, rect.y, rect.w, rect.h).png);
      const changed = before !== after;
      settle(changed, changed ? '已拖拽' : '拖完没变化');
      logTool('desktop_drag', { hwnd: w.hwnd, at: { x: ax, y: ay }, to: { x: bx, y: by }, changed });
      return { ok: true, window: w.hwnd, title: w.title, from: { x: ax, y: ay }, to: { x: bx, y: by }, changed };
    },
  });

  // 选项题专用：按「标签」找整行，点这一行的中心。
  // 以前只能把 OCR 出来的碎片坐标交给模型自己猜 x/y，猜偏就点到两行之间的空白（真实考试日志 Q10 就是这么错的）。
  reg({
    name: 'desktop_pick',
    description: 'Pick choices by their label instead of guessing pixels: pass labels ("B", or ["A","C"] for a multi-select) and it reads the window, finds the row that starts with each label, clicks the middle of that row, and reports which row it used. Use it for exams, quizzes, surveys and any list of labelled options (A/B/C/D, 对/错, 是/否, 1/2/3/4).',
    parameters: {
      window: { type: 'string', description: 'Target window: hwnd or a title substring (default: the window used last).' },
      labels: { type: 'array', items: { type: 'string' }, required: true, description: 'Labels to pick, e.g. ["B"], or ["A","C"] for a multi-select question.' },
      choices: { type: 'array', items: { type: 'string' }, description: 'Every label on screen, in order (default ["A","B","C","D"]). Used to infer the row when OCR misses that label.' },
      verify: { type: 'boolean', description: 'Check that the row pixels change after the click (default true).' },
      dryRun: { type: 'boolean', description: 'Only find the rows and report where it would click; do not click.' },
      restore: { type: 'boolean', description: 'Put the mouse cursor back afterwards (default true).' },
    },
    lock: true,
    async execute({ window, labels, choices, verify, dryRun, restore }) {
      const w = resolveWindowDefault(window);
      if (!w) throw new Error('window not found: ' + window);
      const refused = refusalFor(w, 'desktop_pick');
      if (refused) return refused;
      const squeezed = minimizedGuard(w, false, 'its option rows cannot be read');
      if (squeezed) return squeezed;
      const all = (Array.isArray(choices) && choices.length ? choices : ['A', 'B', 'C', 'D']).map((v) => String(v));
      const want = (Array.isArray(labels) ? labels : [labels]).map((v) => String(v == null ? '' : v)).filter((v) => v.trim());
      if (!want.length) throw new Error('labels is empty: give at least one label, e.g. ["B"]');
      const unknown = want.filter((l) => !all.some((c) => normLabel(c) === normLabel(l)));
      if (unknown.length) {
        return { ok: false, window: w.hwnd, title: w.title, error: 'these labels are not in choices: ' + unknown.join(', '), choices: all, hint: 'pass choices:[...] with the labels this page actually uses' };
      }
      if (!ensureForeground(w.hwnd)) return { ok: false, window: w.hwnd, title: w.title, error: 'could not bring the window forward, so I did not click' };
      await sleep(120);
      // 行距密、字号小时 OCR 会把相邻几行并成一行：按几种切法各读一次，取“认出来的行最多”的那次。
      // 每一档都只多花约 300ms，但比让模型自己猜 y 靠谱得多。
      const attempts = [
        { bands: 6, scale: 2.6 },
        { bands: 8, scale: 3.2 },
        { bands: 4, scale: 3.6 },
      ];
      let read = null;
      let rows = new Map();
      // 刚敲完字/刚翻页时，窗口可能还没重绘完，OCR 会读到旧画面（看起来一行选项都没有）。
      // 所以零结果时等一拍再读一次，而不是立刻告诉模型“屏幕上没有选项”。
      for (let pass = 0; pass < 2; pass++) {
        for (const a of attempts) {
          const rd = readWindowText(w, a);
          const rr = rowsFromLines(rd.lines, all);
          if (!read || rr.size > rows.size) { read = rd; rows = rr; }
          if (rows.size >= all.length) break;
        }
        if (rows.size > 0) break;
        if (pass === 0) await sleep(320);
      }
      if (!read) read = readWindowText(w, { bands: 6 });
      const labelsOrder = all.map((c) => normLabel(c));
      const filled = interpolateRow(rows, labelsOrder) || rows;
      const rect = read.rect || windowClientRect(w);
      const cur0 = (() => { try { return win32.cursorPos(); } catch { return null; } })();
      const picks = [];
      for (const label of want) {
        const key = normLabel(label);
        const row = filled.get(key);
        if (!row) { picks.push({ label, ok: false, error: 'that row is not on screen' }); continue; }
        // 点行的水平中线：x 落在文字里（不是左边缘的小圆点，命中区常常比看上去小），
        // y 落在行框垂直中心（上下各留余量），这样绝不会掉进两行之间的缝里。
        const px = rect.x + Math.round(row.x + Math.min(Math.max(40, row.w * 0.5), 320));
        const py = rect.y + Math.round(row.y + (row.h || 16) / 2);
        const at = { x: px, y: py };
        if (dryRun) {
          picks.push({ label, ok: true, dryRun: true, inferred: !!row.inferred, row: { text: String(row.text || '').slice(0, 60), x: row.x, y: row.y, w: row.w, h: row.h }, at });
          continue;
        }
        const probe = () => { try { const g = grabScreen(px - 160, py - 20, 320, 40); return hash(g.rgb); } catch { return null; } };
        const before = verify === false ? null : probe();
        pulse('选 ' + label, { sub: String(row.text || '').slice(0, 30) });
        win32.screenClick(px, py);
        let changed = null;
        if (verify !== false) {
          changed = false;
          const t0 = Date.now();
          while (Date.now() - t0 < 1100) {
            await sleep(130);
            const now = probe();
            if (now && before && now !== before) { changed = true; break; }
          }
        }
        // x/y 是屏幕坐标（desktop_type 会用它“先点进去再打字”），at 是时间戳（判断新鲜度）。
        LAST_CLICK = { hwnd: w.hwnd, x: px, y: py, at: Date.now(), via: 'pick', text: String(row.text || label).slice(0, 80) };
        picks.push({ label, ok: true, inferred: !!row.inferred, row: { text: String(row.text || '').slice(0, 60), y: row.y, h: row.h }, at, changed });
        await sleep(360);
      }
      if (restore !== false && cur0) { try { win32.setCursor(cur0.x, cur0.y); } catch {} }
      const done = picks.filter((p) => p.ok !== false);
      const out = {
        ok: done.length === want.length,
        window: w.hwnd,
        title: w.title,
        via: dryRun ? 'dry-run' : 'ocr-row',
        picks,
        rowsSeen: [...filled.entries()].map(([label, r]) => ({ label, y: r.y, inferred: !!r.inferred, text: String(r.text || '').slice(0, 40) })),
        coordinates: mappingOf(w, read),
      };
      if (!done.length) {
        out.error = 'no option rows were found on screen';
        out.saw = (read.lines || []).slice(0, 24).map((l) => l.text);
        out.hint = 'Look at what the OCR sees (desktop_read first); if the labels are not A/B/C/D, pass choices:[...].';
      } else if (picks.some((p) => p.ok && p.changed === false)) {
        out.hint = 'The click landed on the row but its pixels did not change — some pages mark a choice only faintly. Read the question back (desktop_read) before moving on.';
      }
      return out;
    },
  });

  reg({
    name: 'desktop_page',
    description: 'Read what is ON a web page through the Windows accessibility tree (UIA), so a click can be aimed at an element instead of a guessed pixel. Returns each element with role, name, its screen rect and the exact centre to click (screenX/screenY). This is the accurate route for pages; it only works when the browser exposes the page (Edge/Chrome started with --force-renderer-accessibility, or accessibility already on). When the page is not exposed it says so and tells you the fallbacks: desktop_pick (option rows by label) or desktop_click{text}.',
    parameters: {
      window: { type: 'string', description: 'Browser window: hwnd or a title substring. Omit to use the last window a desktop tool touched.' },
      query: { type: 'string', description: 'Only keep elements whose name or role contains this text.' },
      max: { type: 'number', description: 'How many elements to list (default 120, max 400).' },
      click: { type: 'string', description: 'Instead of just listing, click the first element whose name matches this text (exact first, then contains).' },
      dryRun: { type: 'boolean', description: 'With click: only report which element would be clicked, do not click.' },
    },
    async execute({ window, query, max, click, dryRun }) {
      const w = resolveWindowDefault(window);
      if (!w) throw new Error('window not found: ' + window);
      const refused = refusalFor(w, 'desktop_page');
      if (refused) return refused;
      const minGuard = minimizedGuard(w, true, 'reading the page');
      if (minGuard) return minGuard;
      const limit = Math.max(1, Math.min(400, Number(max) || 120));
      const page = uiaPage(w.hwnd, { max: limit });
      if (!page || page.ok === false) {
        const why = (page && page.error) || 'page-not-exposed';
        return {
          ok: false, window: w.hwnd, title: w.title, error: why,
          hint: 'This browser does not expose the page to Windows. Two ways forward: '
            + '(1) restart the browser with accessibility on — close it, then start it with --force-renderer-accessibility (add it to the shortcut target); '
            + '(2) stay with what works right now: desktop_read to see the text, desktop_pick{labels:["B"]} for option rows, or desktop_click{text:"..."} for a label.',
        };
      }
      const INTERACTIVE = /^(Button|CheckBox|RadioButton|Tab|TabItem|Hyperlink|Link|ListItem|MenuItem|ComboBox|Edit|Slider|Spinner|TreeItem|DataItem|TextField)$/i;
      const JUNK = /^(Pane|Window|Group|Custom|Document|Text|ScrollBar|Separator|Image|TitleBar|ToolBar|StatusBar)$/i;
      const raw = Array.isArray(page.elements) ? page.elements : [];
      let els = raw.filter((e) => e && e.rect && e.rect.w > 0 && e.rect.h > 0);
      els = els.filter((e) => INTERACTIVE.test(String(e.role || '')) || (e.name && String(e.name).trim() && !JUNK.test(String(e.role || ''))));
      if (query) {
        const q = String(query).toLowerCase();
        els = els.filter((e) => String(e.name || '').toLowerCase().includes(q) || String(e.role || '').toLowerCase().includes(q));
      }
      const shrink = (e) => ({
        role: e.role,
        name: String(e.name || '').slice(0, 120),
        at: { x: Math.round(e.rect.x + e.rect.w / 2), y: Math.round(e.rect.y + e.rect.h / 2) },
        rect: { x: Math.round(e.rect.x), y: Math.round(e.rect.y), w: Math.round(e.rect.w), h: Math.round(e.rect.h) },
        ...(Array.isArray(e.patterns) && e.patterns.length ? { does: e.patterns } : {}),
        ...(e.offscreen ? { offscreen: true } : {}),
      });
      const list = els.slice(0, limit).map(shrink);
      const out = {
        ok: true, window: w.hwnd, title: w.title,
        page: { title: page.title || null, exposed: true, elements: raw.length, interactive: els.length },
        elements: list,
        hint: list.length ? 'Click with desktop_click{screenX:<at.x>, screenY:<at.y>} — "at" is already the element centre in screen pixels.' : 'Nothing interactive matched. Drop the query, or read the text with desktop_read.',
      };
      if (click) {
        const want = String(click);
        const exact = els.find((e) => String(e.name || '').trim() === want);
        const loose = exact || els.find((e) => String(e.name || '').toLowerCase().includes(want.toLowerCase()));
        if (!loose) {
          return { ...out, ok: false, error: 'no element named "' + want + '" on this page', hint: 'List first (drop click) and copy a name from elements[].name.' };
        }
        const target = shrink(loose);
        if (dryRun === true) return { ...out, dryRun: true, wouldClick: target, hint: 'dryRun: nothing was clicked.' };
        ensureForeground(w.hwnd);
        await sleep(120);
        const probe = { x: Math.max(0, target.at.x - 40), y: Math.max(0, target.at.y - 30), w: 120, h: 90 };
        let before = null, after = null;
        try { before = hash(grabPng(probe.x, probe.y, probe.w, probe.h).png); } catch {}
        pulse('点网页元素 ' + (target.name || target.role));
        win32.screenClick(target.at.x, target.at.y, { settle: 70 });
        await sleep(420);
        try { after = hash(grabPng(probe.x, probe.y, probe.w, probe.h).png); } catch {}
        const changed = !!(before && after && before !== after);
        LAST_CLICK = { hwnd: w.hwnd, x: target.at.x, y: target.at.y, at: Date.now(), via: 'page', text: target.name || null };
        return {
          ...out, ok: true, clicked: target, changed, verified: changed,
          hint: changed ? 'Clicked it and the area around it changed.' : 'The click was sent but nothing changed around it — the element may need a double click, or the page blocked it. Read the page again (desktop_read) before retrying.',
        };
      }
      return out;
    },
  });

  reg({
    name: 'desktop_window',
    description: 'Manage one window without touching the mouse: activate (bring to front), minimize, maximize, restore, move/resize, or close it. Use it instead of clicking the title-bar buttons.',
    parameters: {
      window: { type: 'string', required: true, description: 'Target window: hwnd or a title substring.' },
      action: { type: 'string', required: true, description: 'activate | minimize | maximize | restore | move | close' },
      x: { type: 'number', description: 'With action=move: new screen x.' },
      y: { type: 'number', description: 'With action=move: new screen y.' },
      width: { type: 'number', description: 'With action=move: new width.' },
      height: { type: 'number', description: 'With action=move: new height.' },
    },
    lock: true,
    async execute({ window, action, x, y, width, height }) {
      const w = resolveWindowDefault(window);
      if (!w) throw new Error('window not found: ' + window);
      const refused = refusalFor(w, 'desktop_window');
      if (refused) return refused;
      const act = String(action || '').toLowerCase();
      // 别把宿主自己（DSH 主窗口）关掉：那是用户正在用的界面，模型点错一次就没了
      const ACTIONS = ['activate', 'minimize', 'maximize', 'restore', 'move', 'close'];
      if (!ACTIONS.includes(act)) throw new Error('unknown action "' + act + '"; use one of: ' + ACTIONS.join(', '));
      // DSH 是用户正在用的界面：不关、也不最小化。
      // 以前只拦 close，模型就会“为了腾地方”把 DSH 最小化 —— 用户正在指挥台打字，窗口直接消失（实测最反感）。
      const hostWindow = Number(w.pid) === Number(process.pid) || /deepseek harness/i.test(String(w.app || '') + ' ' + String(w.title || ''));
      if (hostWindow && (act === 'close' || act === 'minimize')) {
        return {
          ok: false, refused: true, window: w.hwnd, title: w.title, action: act,
          error: 'refused: that is the DeepSeek Harness window the user is typing in — I do not close or minimize it',
          hint: 'If another window has to be in front, bring that one forward (desktop_window{action:"activate"}) instead of hiding DSH.',
        };
      }
      let ok = false;
      let restoredFirst = false;
      if (act === 'activate') {
        // 最小化的窗口不能直接“激活”：先还原再前置，否则调用方看到 ok:false 却又不知道该怎么办
        // （实测：折叠在任务栏里的记事本，activate 一定失败，接着打字就全丢）。
        try {
          if (win32.windowState(w.hwnd).minimized) { win32.windowAction(w.hwnd, 'restore'); restoredFirst = true; await sleep(120); }
        } catch {}
        ok = ensureForeground(w.hwnd);
      }
      else if (act === 'close') ok = Boolean(win32.closeWindow(w.hwnd));
      else if (act === 'move') {
        const b = w.bounds || {};
        const target = { x: x !== undefined ? Number(x) : b.x || 0, y: y !== undefined ? Number(y) : b.y || 0, w: width !== undefined ? Number(width) : b.width || 600, h: height !== undefined ? Number(height) : b.height || 400 };
        ok = win32.windowAction(w.hwnd, 'move', target);
      } else ok = win32.windowAction(w.hwnd, act);
      await sleep(160);
      const state = win32.windowState(w.hwnd);
      logTool('desktop_window', { hwnd: w.hwnd, at: act, ok, restoredFirst });
      // 失败时给能照着做的结论：最常见的原因是目标程序用了管理员权限（UIPI 会静默挡掉低权限窗口操作）
      let hint;
      if (!ok) {
        if (win32.isElevated && win32.isElevated(w.pid)) {
          hint = '这个程序是以管理员权限运行的，普通权限的 DSH 改不了它的窗口。要么用管理员身份重新运行 DSH，要么手动操作它。';
        } else {
          hint = '窗口没有接受这个操作（可能正忙、卡住，或属于另一个登录会话）。稍等重试，或先用 desktop_look 确认它还在。';
        }
      } else if (act === 'restore' && state && state.minimized) {
        hint = '窗口仍然是最小化状态，恢复没有生效。';
      }
      return { ok, window: w.hwnd, title: w.title, action: act, state, ...(hint ? { hint, ...(ok ? {} : { error: hint }) } : {}) };
    },
  });

  reg({
    name: 'desktop_doctor',
    description: '诊断本机是否具备桌面控制条件：平台 / OCR 引擎与语言 / 前台锁 / 可见窗口数 / 可编辑控件。首次使用前先跑一次，失败项会给出修复建议。report:true 还会生成一段可以直接复制给别人的自检报告（系统版本、缩放、OCR 语言、最近失败记录）。',
    parameters: {
      report: { type: 'boolean', description: '生成一段可直接复制粘贴的自检报告（默认 false）。' },
      force: { type: 'boolean', description: '重新探测环境（默认用 24 小时缓存）。' },
    },
    async execute({ report, force } = {}) {
      const checks = [];
      const add = (id, ok, detail, hint) => checks.push({ id, ok, detail, hint: ok ? undefined : hint });
      const sd = secureDesktop(null);
      const locked = !!(sd && sd.active);
      add('platform', process.platform === 'win32', process.platform + ' / ' + process.arch + ' / node ' + process.version, 'This plugin supports Windows only');
      try {
        const os = process.getSystemVersion ? process.getSystemVersion() : '';
        const psVer = powershellVersion();
        add('powershell', !!psVer, (psVer ? 'v' + psVer : '?') + ' · ' + powershellPath(), 'PowerShell 不可用会让读控件/OCR 全部失败：确认 %SystemRoot%\System32\WindowsPowerShell1.0\powershell.exe 存在，且组策略没有禁用脚本（本插件调用时都带 -ExecutionPolicy Bypass）。');
      } catch (e) { add('powershell', false, String(e && e.message || e), null); }
      {
        // UIA 脚本能不能被这台机器的 PowerShell 解析（用户反馈里出现过“脚本语法错误导致读不到控件树”）
        const pc = uiaParseCheck();
        add('uia-script', !!(pc && pc.ok), pc && pc.ok ? 'uia.ps1 解析正常' : String((pc && pc.detail) || '解析失败'),
          '控件树读不到通常就是这个：把上面这行报错贴到 issue，或把 lib/uia.ps1 另存为 UTF-8 with BOM。');
      }
      {
        const lv = dpiState.level;
        let detail = dpiState.mode + (lv === undefined || lv === null ? ' (来源 ' + dpiState.source + ')' : ' (level ' + lv + ', ' + dpiState.source + ')');
        if (dpiState.ok && dpiState.setterOk === false) {
          detail += ' · ' + dpiState.setter + ' 返回失败，但进程本身已具备 DPI 感知（宿主预设），属正常';
        } else if (!dpiState.ok) {
          detail += ' · ' + (dpiState.error || dpiState.setterInfo || '未知');
        }
        add('dpi', !!dpiState.ok, detail, '进程没有 DPI 感知：在 125%/150% 缩放下所有点击都会按比例偏。请用正常的用户会话启动，并确认没有外部工具重置 DPI 上下文。');
      }
      try {
        const ms = monitors();
        const vs = virtualScreen();
        add('monitors', ms.length > 0, ms.length + ' monitor(s), virtual screen ' + vs.w + 'x' + vs.h + ' @ ' + vs.x + ',' + vs.y, 'Monitor enumeration returned nothing: check the display driver; coordinates fall back to the primary screen.');
      } catch (e) { add('monitors', false, String(e && e.message || e), 'Monitor enumeration failed.'); }
      if (locked) { add('ocr', true, '锁屏中，跳过（解锁后重跑可验证）；不影响点击与输入本身', null); }
      try {
        if (locked) throw { skip: true };
        // 只用“没最小化”的窗口做截图测试：最小化窗口本来就截不到，那不算故障。
        const cands = win32.listWindows({ onScreenOnly: true })
          .filter((x) => x.bounds.width > 400 && x.bounds.height > 200 && !x.iconic)
          .filter((x) => !/^(TextInputHost|LockApp|NVIDIA Overlay|SearchHost|StartMenuExperienceHost|ShellExperienceHost)\.exe$/i.test(x.app || ''));
        const w = cands.sort((a, b) => b.bounds.width * b.bounds.height - a.bounds.width * a.bounds.height)[0];
        if (!w) throw { skip: true };
        const cap = captureWindow(w, 0);
        const r = ocrBuffer(cap.png, { scale: 1.3, prep: true });
        add('ocr', (r.lines || []).length > 0, `${(r.lines || []).length} 行 / ${r.ocrMs ?? 0}ms / ${r.language || '?'}`, '确认系统已安装「中文(简体)」OCR 语言包（设置 → 时间和语言 → 语言）');
      } catch (e) {
        if (e && e.skip) add('ocr', true, '当前没有可截的非最小化窗口，跳过（有窗口时才会真正跑 OCR）', null);
        else add('ocr', false, String(e && e.message || e), '同上；若报 OCR 脚本缺失，重装插件');
      }
      if (locked) { add('foreground', true, '锁屏中，跳过（解锁后重跑可验证前台锁）', null); }
      try {
        if (locked) throw { skip: true };
        const cands = win32.listWindows({ onScreenOnly: true }).filter((x) => x.bounds.width > 400 && x.bounds.height > 200);
        const w = cands.sort((a, b) => b.bounds.width * b.bounds.height - a.bounds.width * a.bounds.height)[0];
        const own = Number(win32.foregroundWindow());
        const cands2 = win32.listWindows({ onScreenOnly: true }).filter((x) => x.bounds.width > 400 && x.bounds.height > 200 && (x.title || '').trim() && !/^(TextInputHost|LockApp|NVIDIA Overlay|SearchHost|StartMenuExperienceHost|ShellExperienceHost)\.exe$/i.test(x.app || ''));
        const wf = (cands2.find((x) => Number(x.hwnd) === own) || cands2[0] || w);
        const f = ensureForeground(wf.hwnd);
        // 后台程序抢前台被系统拒绝是 Windows 的正常行为（前台锁），不是插件坏了。
        // 这里只当作信息：能做就报“可抢前台”，不能做就说清楚原因，不要让整份体检变红。
        add('foreground', true, f ? '可抢前台' : '系统拒绝抢前台（后台程序常见，需要时会先等你停手，或由你手动切过去）', null);
      } catch (e) { if (!(e && e.skip)) add('foreground', false, String(e && e.message || e), '同上'); }
      try {
        const ws = win32.listWindows({ onScreenOnly: true }).slice(0, 10);
        let found = null;
        for (const w of ws) { const ed = win32.findEditableChild(w.hwnd); if (ed) { found = { ...ed, title: w.title }; break; } }
        add('editable-child', true, found ? `${found.cls} 在「${found.title}」` : '当前没有带输入框的窗口（本次不用输入即可）', null);
      } catch (e) { add('editable-child', true, '跳过: ' + String(e && e.message || e), null); }
      // 状态条要“真的画在屏幕上”才算可用：建窗口成功但看不见（被裁到屏幕外、alpha 全 0）
      // 是用户实际遇到过的情况，所以这里真显示一次、读窗口状态、再抓一块屏幕找它。
      try {
        const hudMod = await import('./hud.mjs');
        const h = hudMod.hud();
        const st = hudMod.hudState ? hudMod.hudState() : null;
        const logDir = (hudMod.hudState && hudMod.hudState().dir) || '%LOCALAPPDATA%';
        if (!h) {
          add('hud', false, '状态条创建失败' + (st && st.brokenReason ? '：' + st.brokenReason : '') + (st && st.retryInMs ? '（' + st.retryInMs + 'ms 后自动重试）' : ''),
            '只影响屏幕提示，不影响点击与输入。把 hud-error.log 的最后几行贴出来就能定位，目录：' + logDir);
        } else {
          h.show({ text: 'DSH 自检', sub: '状态条可见性检查', tone: 'ok' });
          await sleep(260);
          const d = h._diag ? h._diag() : null;
          let seen = null;
          try {
            const r = d && d.rect;
            if (r && r.w > 0 && r.h > 0) {
              const shot = grabScreen(r.x, r.y, r.w, r.h);
              // 自己画的条底色很深：整块平均亮度明显低于桌面背景，说明它确实画上去了
              let sum = 0, n = 0;
              for (let i = 0; i < shot.rgb.length; i += 21) { sum += (shot.rgb[i] + shot.rgb[i + 1] + shot.rgb[i + 2]) / 3; n += 1; }
              seen = n ? Math.round(sum / n) : null;
            }
          } catch {}
          const offscreen = d && d.rect ? (d.rect.x + d.rect.w <= 0 || d.rect.y + d.rect.h <= 0) : false;
          const okHud = !!(d && d.isVisible && d.rect && d.rect.w > 0 && !offscreen && (seen === null || seen < 160));
          add('hud', okHud,
            (okHud ? '状态条可用，且确实显示在屏幕上' : '状态条窗口建出来了，但看起来没显示出来')
              + (d && d.rect ? ' · 位置 ' + d.rect.x + ',' + d.rect.y + ' ' + d.rect.w + 'x' + d.rect.h : '')
              + (seen === null ? '' : ' · 该区域平均亮度 ' + seen)
              + (d && d.lastDraw ? ' · 最近一次绘制 ' + (d.lastDraw.ok ? 'ok' : 'error ' + d.lastDraw.err) : ''),
            '看 ' + logDir + ' 下的 hud-error.log：多半是显卡驱动不接受分层窗口（UpdateLayeredWindow 失败）。把日志贴出来即可。');
          try { h.hide(); } catch {}
        }
      } catch (e) { add('hud', false, '状态条检查异常：' + String(e && e.message || e) + '（不影响主功能）', null); }
      try {
        const lg = readLog(1);
        const st = logStatus();
        add('action-log', !!st.writable,
          (lg.total ? (lg.total + ' 条记录 · ' + lg.file) : ('等待第一次操作 · ' + lg.file)) + (st.writable ? '' : (' · 目录不可写：' + (st.error || '?'))),
          '日志目录不可写：检查 ' + st.dir + ' 的权限（杀毒软件有时会锁住 %LOCALAPPDATA% 下新建的目录）。');
      } catch (e) { add('action-log', false, '日志不可用：' + String(e && e.message || e), null); }
      add('secure-desktop', true, locked ? ('当前是锁屏 / 安全界面（' + (sd.app || '?') + '），模拟输入会被拒绝；解锁后即可正常操作') : '可正常操作（不在锁屏或安全桌面上）', null);
      // UIA 这条路是否被系统/杀软挡住，以及我们自己有没有管理员权限。
      try {
        const uh = uiaHealth();
        add('uia', uh.ok, uh.ok ? ('控件树可读（' + uh.powershell + '）') : ('控件树暂时读不到：' + String(uh.lastError || '连续失败')).slice(0, 160),
          uh.ok ? null : '截图 / 点击 / 打字仍然可用；先跑一次 desktop_doctor{report:true} 把报告发出来。要是安全软件拦了 PowerShell，把插件目录和 powershell.exe 加白名单。');
      } catch (e) { add('uia', false, String((e && e.message) || e), null); }
      try {
        const selfElev = win32.isElevated(process.pid);
        const wsNow = win32.listWindows({ minW: 0, minH: 0 }).slice(0, 40);
        const eleved = wsNow.filter((w) => { try { return win32.isElevated(w.pid); } catch { return false; } });
        add('elevation', true,
          (selfElev ? '本插件以管理员身份运行' : '本插件普通权限运行') +
          (eleved.length ? ('；当前有 ' + eleved.length + ' 个管理员权限的窗口，对它们发按键会被系统拒绝（' + eleved.slice(0, 3).map((w) => w.app).join(', ') + '）') : '；当前没有管理员权限的窗口'),
          selfElev ? null : '真要操作管理员程序（任务管理器、部分专业软件），需要以管理员身份重开 DSH。');
      } catch (e) { add('elevation', true, '权限检查跳过：' + String((e && e.message) || e), null); }
      let envInfo = null;
      try {
        envInfo = envProfile({ force: !!force });
        add('environment', true, envInfo.summary, null);
        for (const n of (envInfo.notes || [])) add('environment-note', true, n, null);
      } catch (e) { add('environment', true, '环境探测跳过：' + String(e && e.message || e), null); }
      const okAll = checks.every((c) => c.ok);
      const base = { ok: okAll, checks, windows: win32.listWindows({ onScreenOnly: true }).length, note: okAll ? '可以直接使用' : '按 hint 修复后重跑 desktop_doctor' };
      if (!report) return base;
      let ver = '?';
      try { ver = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version; } catch {}
      const L = [];
      L.push('### dsh-desktop-sidecar 自检报告');
      L.push('- 时间：' + new Date().toLocaleString());
      L.push('- 插件版本：' + ver);
      L.push('- 系统：' + ((envInfo && envInfo.os && (envInfo.os.release + ' build ' + envInfo.os.build)) || '?') + ' · ' + ((envInfo && envInfo.os && envInfo.os.arch) || process.arch) + ' · node ' + ((envInfo && envInfo.os && envInfo.os.node) || process.version));
      L.push('- 环境：' + ((envInfo && envInfo.summary) || '未探测'));
      L.push(''); L.push('检查项：');
      for (const c of checks) L.push('- ' + (c.ok ? 'OK  ' : 'FAIL') + ' ' + c.id + ' — ' + String(c.detail || ''));
      const bad = checks.filter((c) => !c.ok);
      if (bad.length) { L.push(''); L.push('需要处理的：'); for (const c of bad) L.push('- ' + c.id + '：' + String(c.hint || '按提示处理后重跑 desktop_doctor')); }
      try {
        const lg = readLog(20);
        const errs = (lg.entries || []).filter((e) => e && e.ok === false).slice(0, 5);
        if (errs.length) { L.push(''); L.push('最近失败记录：'); for (const e of errs) L.push('- ' + (e.at || '') + ' ' + (e.tool || '?') + ' — ' + String(e.error || e.why || '').slice(0, 120)); }
      } catch {}
      L.push(''); L.push('（整段复制发给插件作者即可定位问题。）');
      return { ...base, report: L.join(String.fromCharCode(10)) };
    },
  });

  reg({
    name: 'desktop_log',
    description: '查看桌面操作日志：每一次工具调用都会记一条（时间、工具、入参摘要、结果、耗时、是否重试），新的在前。日志文件优先放在 %LOCALAPPDATA%\\dsh-sidecar\\actions.jsonl（那里 DSH 进程一定写得进去），写不进去才退回临时目录。clear:true 会把当前日志归档成 .1 后清空。',
    output: textOutput,
    parameters: {
      limit: { type: 'number', description: '返回多少条，默认 30，最多 500。' },
      clear: { type: 'boolean', description: '归档并清空现有日志（默认 false）。' },
      verbose: { type: 'boolean', description: '连入参摘要一起返回（默认只给时间/工具/结果/耗时）。' },
    },
    async execute({ limit, clear, verbose }) {
      if (clear) {
        const c = clearLog();
        return plain({ ok: !!c.cleared, cleared: !!c.cleared, archived: c.archived, file: c.file, previousEntries: c.total, error: c.error });
      }
      const r = readLog(limit ?? 30);
      const st = logStatus();
      return plain({
        ok: true,
        file: r.file,
        dir: st.dir,
        writable: st.writable,
        total: r.total,
        returned: r.entries.length,
        entries: verbose === false
          ? r.entries.map((e) => ({ at: e.at, tool: e.tool, ok: e.ok, ms: e.ms, steps: e.steps ? e.steps.length : undefined }))
          : r.entries,
        // 空的时候要说清楚“为什么空”：以前只说“还没有记录”，用户看到的是“我明明点了 5 次”。
        hint: r.total ? undefined
          : !st.writable ? ('日志目录不可写（' + (st.error || 'unknown') + '），所以一条都没能记下来。目录：' + st.dir)
          : '还没有记录：执行一次 desktop_click / desktop_type / desktop_sequence 之后再看。',
      });
    },
  });

  reg({
    name: 'desktop_course',
    lock: true,
    description: '平台无关的网课盯课：帧差判断是否在播放、自动点播放恢复、按词表切下一节、遇到弹题按 onQuiz 处理（ask=返回题目交给人决定 / auto=自行作答 / skip=关闭弹窗 / pause=暂停等人）。只作用于用户已打开的课程页，不登录、不猜题。',
    parameters: {
      window: { type: 'string', description: '课程窗口标题片段；省略则取当前前台窗口。' },
      rounds: { type: 'number', description: '本轮盯课轮数，默认 5。' },
      interval: { type: 'number', description: '轮询间隔毫秒，默认 4000。' },
      onQuiz: { type: 'string', description: 'ask | auto | skip | pause，默认 ask。' },
      nextWords: { type: 'array', items: { type: 'string' }, description: '自定义「下一节」按钮文字，覆盖内置词表。' },
      dryRun: { type: 'boolean', description: '只观察不点击。' },
    },
    async execute({ window, rounds, interval, onQuiz, nextWords, dryRun }) {
      // 盯课会真的点“播放/下一节”，绝不能顺手作用到随便哪个前台窗口（曾经把聊天窗口当成课程点了一下）。
      // 规则：必须明确指定窗口，或者前台/最大窗口本身就是浏览器/播放器，否则直接拒绝。
      // 只观察（dryRun）可以顺手拿前台浏览器；一旦要真点击，就必须由用户点名窗口。
      if (!window && !dryRun) {
        return {
          ok: false,
          refused: true,
          error: 'desktop_course needs window: it clicks play/next on the page, so it will not guess which window you mean.',
          hint: 'Pass window: the browser/media window playing the course (see desktop_windows). Use dryRun:true to only observe without clicking.',
        };
      }
      const MEDIA = /^(msedge|chrome|firefox|brave|opera|vivaldi|360se|360chrome|qqbrowser|sogouexplorer|vlc|potplayermini64|potplayermini|mpc-hc64|mpc-be64|wmplayer|bilibili|youku|iqiyi|qq|mgtv)\.exe$/i;
      const ws = win32.listWindows({ onScreenOnly: true });
      let w = null;
      if (window) w = resolveWindow(window);
      if (!w) {
        const fg = ws.find((x) => Number(x.hwnd) === Number(win32.foregroundWindow()));
        if (fg && MEDIA.test(fg.app || '')) w = fg;
        else {
          const big = ws.filter((x) => x.bounds.width * x.bounds.height > 200000 && MEDIA.test(x.app || ''))
            .sort((a, b) => b.bounds.width * b.bounds.height - a.bounds.width * a.bounds.height)[0];
          w = big || null;
        }
      }
      if (!w) {
        return {
          ok: false,
          refused: true,
          error: 'desktop_course only runs on a course window you name, or on a browser/media player that is already in front. Nothing was clicked.',
          hint: 'Pass window:"<课程窗口标题>" (see desktop_windows). If your course runs in a browser, make that browser window the front window first.',
        };
      }
      if (!dryRun && !MEDIA.test(w.app || '')) {
        return {
          ok: false,
          refused: true,
          error: 'refused: "' + String(w.title || w.app) + '" does not look like a browser or a media player, so it is not a course page. Nothing was clicked.',
          hint: 'Name the browser/media window that is playing the course, or set dryRun:true to only observe.',
        };
      }
      const refused = refusalFor(w, 'desktop_course');
      if (refused) return refused;
      consumeEsc();
      const total = Number(rounds) || 5;
      const res = await courseTick({
        hwnd: w.hwnd,
        rounds: total,
        interval: Number(interval) || 4000,
        onQuiz: onQuiz || 'ask',
        nextWords,
        dryRun: !!dryRun,
        cancelled: () => escPending(),
        // 用户中途插话：每轮之间读一次指挥文件。
        pollSteer: () => pollSteer({ stableMs: 650 }),
        onRound: (i) => pulse('盯课 ' + i + '/' + total, { progress: { done: i - 1, total } }),
      });
      consumeEsc();
      settle(!res.stoppedByUser, res.stoppedByUser ? '已按 Esc 停止' : '本轮盯课结束');
      logTool('desktop_course', { ok: true, rounds: res.executedRounds, stoppedByUser: res.stoppedByUser, onQuiz });
      return { ...res, window: { hwnd: w.hwnd, title: w.title } };
    },

  });

  // ── 网页通道 ────────────────────────────────────────────────────────────
  // 借 dsh-pilot / dsh-computer-use-win 的做法：后台浏览器 + 结构化文本快照 + 元素编号，
  // 纯文本模型也能用；不抢鼠标、不动前台。开始前必须先问用户用哪个浏览器。
  const WEB_ACTIONS = ['tabs','newtab','switchtab','closetab','upload','dialog','open', 'snapshot', 'click', 'type', 'fill', 'press', 'scroll', 'back', 'forward', 'reload', 'wait', 'screenshot', 'close', 'status', 'reset'];
  const MODES = ['internal', 'screen'];

  const askWhichBrowser = (url) => ({
    ok: false,
    needChoice: true,
    question:
      '网页这块你想用哪种浏览器？两种各有取舍，你挑一个：\n' +
      '\n' +
      'A) 插件内置浏览器（mode:"internal"）\n' +
      '   优点：在后台跑，不抢你的鼠标、不动你正在看的窗口；我读的是网页真实文字（不靠截图认字），快且不会认错；用独立配置，可以记住登录，同时不碰你日常浏览器的账号。\n' +
      '   缺点：它是另一个浏览器实例，你现有浏览器里的登录/插件不在这里（第一次要在里面登一下）；纯图片/画布类的页面（验证码、网页版地图）读不到字。\n' +
      '\n' +
      'B) 你屏幕上的浏览器（mode:"screen"）\n' +
      '   优点：用的是你平时那个浏览器，登录、书签、插件都在；你能亲眼看着每一步，随时接手。\n' +
      '   缺点：我得靠模拟鼠标键盘去点，会抢前台、挡住你正在做的事，可能点错位置；只能靠截图认字，小字容易认错；你动一下鼠标就可能打断。',
    options: [
      {
        mode: 'internal',
        label: '插件内置浏览器（后台跑，不动你的鼠标）',
        good: ['不抢鼠标、不动前台', '读网页真实文字，快且不认错字', '独立配置，可记住登录，不碰你日常账号'],
        bad: ['现有登录/插件不在里面（首次要登一次）', '纯图片/画布页面读不到字'],
        bestFor: '登录、填表、抓资料、批量点',
        how: 'desktop_web {action:"open", mode:"internal", url:"..."}',
      },
      {
        mode: 'screen',
        label: '你屏幕上的浏览器（看得见，我模拟鼠标键盘操作）',
        good: ['用你平时的浏览器，登录/书签/插件都在', '你能看着每一步，随时接手'],
        bad: ['会抢前台、可能打断你', '靠截图认字，小字可能认错', '你一动鼠标就可能被打断'],
        bestFor: '需要你盯着、或者必须用你已登录账号的页面',
        how: 'desktop_web {action:"open", mode:"screen", url:"..."}',
      },
    ],
    url: url || null,
    hint: '把 A / B 各自的优点和缺点都讲给用户听（不要只报一句“选哪个”），等他明确选一个再重调本工具；不要替他决定。',
  });

  reg({
    name: 'desktop_web',
    lock: true,
    description:
      'Drive a web page. Two modes, and you MUST let the user pick before the first navigation: ' +
      'mode:"internal" runs a background Edge/Chrome the user does not have to watch (no mouse stealing, text-first snapshots, click/type by element ref) — best for logging in, filling forms, scraping; ' +
      'mode:"screen" opens the URL in the browser already on the user screen and you continue with desktop_look/desktop_click instead. ' +
      'Call with action:"open" and no mode first: it returns a ready-made question listing the pros AND cons of both options - relay both sides to the user, then use the mode they pick. ' +
      '然后：action:"snapshot" 拿编号元素（ref）→ action:"click"/"type"/"fill" 用 ref 操作。页面跳转后 ref 失效，重新 snapshot。',
    parameters: {
      action: { type: 'string', enum: WEB_ACTIONS, description: 'open | snapshot | click | type | fill | press | scroll | back | forward | reload | wait | screenshot | close | status | reset（reset = 清空登录态）' },
      mode: { type: 'string', enum: MODES, description: 'open 时必填：internal（插件内置后台浏览器）或 screen（用户屏幕上的浏览器）。不给就返回一个问用户的选择题。' },
      url: { type: 'string', description: 'open 的网址，可省略协议（example.com 会补成 https://）。只接受 http/https。' },
      ref: { type: 'number', description: 'snapshot 里元素前面的编号。' },
      selector: { type: 'string', description: '备用：CSS 选择器（有 ref 就用 ref）；upload 时指向 <input type="file">。' },
      tabId: { type: 'string', description: 'switchtab/closetab 要操作的标签 id（先 action:"tabs" 拿列表）。' },
      files: { type: 'array', description: 'upload：要放进文件输入框的本机绝对路径数组。' },
      accept: { type: 'boolean', description: 'dialog：true 同意（确定）/ false 取消；不传则只回报当前弹窗内容。' },
      text: { type: 'string', description: 'type 要写入的内容；click 时可改成按可见文字匹配。' },
      value: { type: 'string', description: 'type 的备用字段（与 text 同义）。' },
      fields: { type: 'array', description: 'fill 用：[{label:"邮箱", value:"a@b.c"}]，按输入框的标签/占位符/name 匹配。' },
      key: { type: 'string', description: 'press 的按键：enter / tab / esc / ctrl+a 等。' },
      delta: { type: 'number', description: 'scroll 的像素，正数向下（默认 600）。' },
      waitText: { type: 'string', description: 'wait：页面文字里出现这个就返回。' },
      waitSelector: { type: 'string', description: 'wait：这个选择器可见就返回。' },
      waitUrl: { type: 'string', description: 'wait：地址里包含这个就返回。' },
      timeoutMs: { type: 'number', description: 'wait 的超时，默认 10000。' },
      maxText: { type: 'number', description: 'snapshot 正文最多多少字，默认 6000。' },
      maxElements: { type: 'number', description: 'snapshot 最多列多少元素，默认 120。' },
      fullPage: { type: 'boolean', description: 'screenshot 是否整页（默认只截可视区）。' },
      headed: { type: 'boolean', description: 'internal 模式是否显示浏览器窗口（默认 false，后台跑）。' },
      replace: { type: 'boolean', description: 'type 是否覆盖原内容（默认 true；false 表示追加）。' },
    },
    async execute(args = {}) {
      const action = String(args.action || 'open').toLowerCase();
      const b = webBrowser({ headed: args.headed === true, profile: args.profile === 'temp' ? 'temp' : 'persistent' });

      if (!WEB_ACTIONS.includes(action)) {
        return { ok: false, error: 'action 只能是：' + WEB_ACTIONS.join(' | ') };
      }

      if (action === 'status') {
        const st = b.state();
        return {
          ok: true,
          ...st,
          profileNote: st.profile === 'temp' ? '临时配置：关掉就删，下次等于全新' : '固定配置：登录/cookie 都留着，action:"reset" 可清空',
        };
      }

      if (action === 'open') {
        if (args.url) {
          try {
            const checked = assertWebUrl(args.url);
            args.url = checked;
          } catch (e) {
            return { ok: false, error: String((e && e.message) || e) };
          }
        }
        const mode = args.mode ? String(args.mode).toLowerCase() : '';
        if (!MODES.includes(mode)) {
          let openBrowsers = [];
          try {
            openBrowsers = win32.listWindows()
              .filter((w) => /^(msedge|chrome|firefox|brave|opera|vivaldi|360se|360chrome|qqbrowser|sogouexplorer)\.exe$/i.test(w.app || ''))
              .slice(0, 5)
              .map((w) => ({ hwnd: w.hwnd, title: w.title }));
          } catch {}
          return { ...askWhichBrowser(args.url), openBrowsers };
        }
        if (mode === 'screen') {
          const target = args.url ? assertWebUrl(args.url) : '';
          if (!target) return { ok: false, error: 'mode:"screen" 需要 url：先告诉我要打开的地址' };
          spawnSafe('cmd.exe', ['/c', 'start', '', target], { detached: true, stdio: 'ignore', windowsHide: true });
          return {
            ok: true,
            mode: 'screen',
            url: target,
            next: '已经在你的默认浏览器里打开。接下来用 desktop_look 看画面、desktop_click / desktop_type 操作那个窗口。',
          };
        }
        const res = await b.goto(args.url || 'about:blank');
        return { ok: true, mode: 'internal', ...res };
      }

      if (action === 'tabs') {
        const list = await b.tabs();
        return { ok: true, count: list.length, tabs: list, note: list.length ? '要切到某个标签：desktop_web{action:"switchtab", tabId:"…"}' : '还没有打开任何标签' };
      }

      if (action === 'newtab') {
        return await b.newTab(args.url || 'about:blank');
      }

      if (action === 'switchtab') {
        return await b.switchTab(args.tabId || args.tab || args.id);
      }

      if (action === 'closetab') {
        return await b.closeTab(args.tabId || args.tab || args.id);
      }

      if (action === 'upload') {
        return await b.upload(args.selector, args.files || args.paths || (args.path ? [args.path] : []));
      }

      if (action === 'dialog') {
        if (args.accept === undefined && args.dismiss === undefined) {
          const d = b.pendingDialog();
          return d ? { ok: true, pending: d, note: '网页弹了一个确认框；要同意传 accept:true，取消传 accept:false' } : { ok: true, pending: null, note: '现在没有待处理的网页弹窗' };
        }
        const accept = args.dismiss === true ? false : args.accept !== false;
        return await b.answerDialog({ accept, promptText: args.promptText });
      }

      if (action === 'close') {
        const st = b.state();
        await _resetWeb();
        return {
          ok: true,
          closed: true,
          was: st,
          loginKept: st.profile !== 'temp',
          note: st.profile === 'temp' ? '临时配置，已随关掉删除' : '登录状态留在 ' + st.profileDir + '，下次接着用',
        };
      }

      if (action === 'reset') {
        const was = b.state();
        const out = await b.resetProfile();
        return { ok: true, ...out, was, note: '登录态已清空，下次打开等于全新浏览器' };
      }

      if (action === 'snapshot') {
        return await b.snapshot({ maxText: args.maxText, maxElements: args.maxElements });
      }

      if (action === 'screenshot') {
        const png = await b.screenshot({ fullPage: args.fullPage === true });
        const img = await attach(png, 'web-' + Date.now() + '.png');
        const dim = decodePng(png);
        return { ok: true, url: b.url, title: b.title, image: img, width: dim.width, height: dim.height };
      }

      if (action === 'click') {
        let target = args.ref;
        if (target === undefined || target === null) {
          if (args.selector) target = String(args.selector);
          else if (args.text) {
            const snap = await b.snapshot({ maxElements: 200 });
            const hit = snap.elements.find((e) => String(e.label || '').toLowerCase().includes(String(args.text).toLowerCase()));
            if (!hit) return { ok: false, error: '页面上没有文字包含“' + args.text + '”的可点元素', candidates: snap.elements.slice(0, 15) };
            target = hit.ref;
          } else return { ok: false, error: 'click 需要 ref / selector / text 之一（先 snapshot 拿 ref）' };
        }
        return await b.click(target);
      }

      if (action === 'type') {
        const value = args.text !== undefined ? args.text : args.value;
        if (value === undefined || value === null) return { ok: false, error: 'type 需要 text（要写入的内容）' };
        let target = args.ref;
        if (target === undefined || target === null) {
          if (args.selector) target = String(args.selector);
          else return { ok: false, error: 'type 需要 ref 或 selector（先 snapshot 拿 ref）' };
        }
        return await b.type(target, String(value), { replace: args.replace !== false });
      }

      if (action === 'fill') {
        return await b.fill(args.fields || []);
      }

      if (action === 'press') {
        if (!args.key) return { ok: false, error: 'press 需要 key，例如 enter / tab / ctrl+a' };
        return await b.press(String(args.key));
      }

      if (action === 'scroll') {
        return await b.scroll(args.delta === undefined ? 600 : args.delta);
      }

      if (action === 'back') return await b.back();
      if (action === 'forward') return await b.forward();
      if (action === 'reload') return await b.reload();

      if (action === 'wait') {
        return await b.waitFor({ text: args.waitText, selector: args.waitSelector, urlIncludes: args.waitUrl, timeoutMs: args.timeoutMs });
      }

      return { ok: false, error: 'unknown action ' + action };
    },
  });
}
