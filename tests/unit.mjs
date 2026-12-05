// 纯逻辑单元测试：不碰真实桌面、不发任何输入，可以在 CI 或任何 Windows 机器上跑。
// 用法：node tests/unit.mjs
import assert from 'node:assert/strict';
import { parseKeyChord } from '../lib/keys.mjs';
import { decideLocked } from '../lib/guard.mjs';
import { findLine } from '../lib/ocr.mjs';
import { encodePng } from '../lib/png.mjs';
import { runSequence } from '../lib/sequence.mjs';
import { panelDecision } from '../lib/panel.mjs';
import { beginCall, endCall, logTool } from '../lib/activity.mjs';
import { readLog, clearLog } from '../lib/actions-log.mjs';
import { explain, shortNotice } from '../lib/humanize.mjs';
import { buildTuning } from '../lib/env.mjs';
import { normLabel, matchLabel, rowsFromLines, interpolateRow, splitMergedLine } from '../lib/pick.mjs';
import { classifyHit, worthRetry } from '../lib/hit.mjs';

let passed = 0;
const fails = [];
const test = (name, fn) => {
  try { fn(); passed += 1; } catch (e) { fails.push(name + ': ' + (e && e.message)); }
};
// 异步用例单独收集，最后统一等，避免抛出到 unhandledRejection
const pending = [];
const atest = (name, fn) => {
  pending.push((async () => {
    try { await fn(); passed += 1; } catch (e) { fails.push(name + ': ' + (e && e.message)); }
  })());
};
const _unused = () => {

};

// ---- 按键解析 -------------------------------------------------------------
test('single plus is the plus key itself', () => {
  const k = parseKeyChord('+');
  assert.equal(k.vk, 0xbb);
  assert.ok(k.mods.includes('shift'), 'plus needs shift');
});

test('plain equals key does not press shift', () => {
  const k = parseKeyChord('=');
  assert.equal(k.vk, 0xbb);
  assert.equal(k.mods.includes('shift'), false);
});

test('ctrl++ keeps ctrl and adds shift', () => {
  const k = parseKeyChord('ctrl++');
  assert.equal(k.vk, 0xbb);
  assert.ok(k.mods.includes('ctrl'));
  assert.ok(k.mods.includes('shift'));
});

test('named keys and function keys', () => {
  assert.equal(parseKeyChord('enter').vk, 0x0d);
  assert.equal(parseKeyChord('esc').vk, 0x1b);
  assert.equal(parseKeyChord('f5').vk, 0x74);
  assert.ok(parseKeyChord('ctrl+shift+esc').mods.includes('shift'));
});

test('unknown key is rejected, not silently ignored', () => {
  assert.throws(() => parseKeyChord('sub+'));
  assert.throws(() => parseKeyChord(''));
});

// ---- 锁屏判断 -------------------------------------------------------------
test('locked only when flags say 0 AND a lock process exists', () => {
  assert.equal(decideLocked(0, { logonui: true, lockapp: false }).locked, true);
  assert.equal(decideLocked(0, { logonui: false, lockapp: true }).locked, true);
  assert.equal(decideLocked(0, { logonui: false, lockapp: false }).locked, false);
  assert.equal(decideLocked(1, { logonui: false, lockapp: false }).locked, false);
});

test('either lock host alone is enough, both is certain', () => {
  assert.equal(decideLocked(1, { logonui: true, lockapp: true }).locked, true);
  assert.equal(decideLocked(1, { logonui: true, lockapp: true }).source, 'process');
});

test('unreadable process list with flags 0 stays on the safe side', () => {
  assert.equal(decideLocked(0, { known: false }).locked, true);
  assert.equal(decideLocked(null, null).locked, false);
});

// ---- 文字定位 -------------------------------------------------------------
test('findLine matches loosely and returns the box', () => {
  const lines = [
    { text: '文件', x: 0, y: 0, w: 40, h: 20 },
    { text: '确定 取消', x: 100, y: 50, w: 120, h: 24 },
  ];
  const hit = findLine({ lines }, '确定');
  assert.ok(hit, 'should find 确定');
  assert.equal(hit.y, 50);
  assert.equal(findLine({ lines }, '取消'), null == null ? findLine({ lines }, '取消') : null);
  assert.ok(findLine({ lines }, '取消'));
  assert.equal(findLine({ lines }, '不存在'), null);
});

// ---- PNG 编码 -------------------------------------------------------------
test('encodePng writes a valid signature and IHDR', () => {
  const w = 2, h = 2;
  const rgb = Buffer.alloc(w * h * 3, 0x7f);
  const png = encodePng(w, h, rgb);
  assert.equal(png.slice(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), w);
  assert.equal(png.readUInt32BE(20), h);
});


// ---- 序列的动作名校验（写错动作不能静默通过） -----------------------------
atest('runSequence rejects unknown actions even in dryRun', async () => {
  const { runSequence } = await import('../lib/sequence.mjs');
  const r = await runSequence({ steps: [{ action: 'fly' }], dryRun: true, primitives: { cancelled: () => false } });
  assert.equal(r.ok, false);
  assert.match(String((r.log && r.log[0] && r.log[0].error) || r.hint || ''), /unknown .*action/i);
});

atest('runSequence dryRun output has no undefined holes', async () => {
  const { runSequence } = await import('../lib/sequence.mjs');
  const r = await runSequence({ steps: [{ action: 'click', name: '发送' }, { action: 'type', text: 'hi' }], dryRun: true, primitives: { cancelled: () => false } });
  assert.ok(!/undefined/.test(JSON.stringify(r.log)), 'dryRun log must not contain undefined: ' + JSON.stringify(r.log));
});


// ---- 锁屏判断（issue #5：残留 LockApp 曾被误判成锁屏） ----------------------
test('orphan LockApp on the Default desktop is NOT locked', () => {
  const d = decideLocked(0, { logonui: false, lockapp: true }, 'Default');
  assert.equal(d.locked, false);
  assert.equal(d.source, 'desktop+orphan-lockapp');
});
test('LogonUI present means locked', () => {
  assert.equal(decideLocked(0, { logonui: true, lockapp: false }, 'Default').locked, true);
});
test('a non-Default input desktop means locked', () => {
  assert.equal(decideLocked(1, { logonui: false, lockapp: false }, 'Winlogon').locked, true);
});
test('Default desktop with no lock process is unlocked', () => {
  assert.equal(decideLocked(0, { logonui: false, lockapp: false }, 'Default').locked, false);
});
test('unknown desktop name still blocks when a lock process is around', () => {
  assert.equal(decideLocked(0, { logonui: false, lockapp: true }, null).locked, true);
});

atest('sequence stops on a user steer and carries the command', async () => {
  const r = await runSequence({
    steps: [{ action: 'wait', ms: 1 }, { action: 'wait', ms: 1 }],
    primitives: { cancelled: () => false, pollSteer: () => ({ command: '先补第 3 题' }), execute: async () => ({ ok: true }) },
  });
  assert.equal(r.interrupted, true);
  assert.equal(r.executed, 1);
  assert.equal(r.steer.command, '先补第 3 题');
  assert.equal(r.ok, false);
});

// 人话报错：每个失败码都要能翻译成“发生了什么 / 要不要你动手”。
atest('humanize explains a user-active block', () => {
  const ex = explain({ ok: false, blocked: 'user-active' });
  assert.ok(ex && ex.title && ex.todo, 'explain returned nothing');
  assert.ok(ex.needFromUser === null || ex.needFromUser === false || typeof ex.needFromUser === 'string');
});
atest('humanize explains a missing window', () => {
  const ex = explain({ ok: false, error: 'window handle 12345 is not available any more (it was closed or the number is stale)' });
  assert.ok(ex && /窗口/.test(ex.title), 'got ' + JSON.stringify(ex));
});
atest('humanize stays quiet on success', () => {
  assert.equal(explain({ ok: true }), null);
});
atest('humanize gives a one-line notice', () => {
  const ex = explain({ ok: false, blocked: 'focus' });
  const n = shortNotice(ex);
  assert.ok(n && n.length <= 24, 'notice too long: ' + n);
});

// 调参：DPI 高就把 OCR 放大倍数降下来，没中文 OCR 就少切几刀。
atest('tuning lowers ocr scale on high dpi', () => {
  const t = buildTuning({ dpi: { scale: 2 }, ocr: { zh: true }, ps: { ok: true } });
  assert.ok(t.ocr.scale <= 2.2, 'scale ' + t.ocr.scale);
});
atest('tuning reduces bands without chinese ocr', () => {
  const t = buildTuning({ dpi: { scale: 1 }, ocr: { zh: false }, ps: { ok: true } });
  assert.equal(t.ocr.bands, 2);
});
atest('tuning turns off uia when powershell is broken', () => {
  const t = buildTuning({ dpi: { scale: 1 }, ocr: { zh: true }, ps: { ok: false } });
  assert.equal(t.uia.preferUia, false);
});
atest('tuning slows down ocr when the machine is slow', () => {
  const t = buildTuning({ dpi: { scale: 1 }, ocr: { zh: true }, ps: { ok: true }, learned: { ocrMs: 3200, focusMs: 0 } });
  assert.equal(t.ocr.bands, 2);
});

atest('digest: same screen keeps ids and says so', async () => {
  const { screenDigest } = await import('../lib/screen.mjs');
  const a = [{ role: 'Button', name: 'OK', rect: { x: 1, y: 2, w: 3, h: 4 }, pats: ['Invoke'] }];
  const d = screenDigest(a, a.map((x) => ({ ...x })));
  assert(d.mode === 'same' && d.sameCount === 1 && /编号不变/.test(d.note));
});
atest('digest: few changes only lists them', async () => {
  const { screenDigest } = await import('../lib/screen.mjs');
  const base = [1, 2, 3, 4, 5, 6].map((i) => ({ role: 'Button', name: 'b' + i, rect: { x: i, y: 0, w: 10, h: 10 }, pats: [] }));
  const now = base.map((x, i) => (i === 2 ? { ...x, name: 'changed' } : x));
  const d = screenDigest(base, now);
  assert(d.mode === 'diff' && d.changed.length === 1 && d.changed[0] === 3);
});
atest('digest: too many changes falls back to full', async () => {
  const { screenDigest } = await import('../lib/screen.mjs');
  const base = [1, 2, 3, 4].map((i) => ({ role: 'Button', name: 'b' + i, rect: { x: i, y: 0, w: 10, h: 10 }, pats: [] }));
  const now = base.map((x) => ({ ...x, name: x.name + 'z' }));
  assert(screenDigest(base, now).mode === 'full');
});
atest('verdict: unverifiable never claims "no change"', async () => {
  const { verdict } = await import('../lib/screen.mjs');
  const v = verdict({ comparable: false });
  assert(v.comparable === false && v.changed === false && /无法验证/.test(v.note));
  assert(/没有明显变化/.test(verdict({ comparable: true, changed: false }).note));
  assert(/到头/.test(verdict({ comparable: true, changed: false, scrolled: true }).note));
});
atest('poorTree flags a nearly empty tree', async () => {
  const { poorTree } = await import('../lib/screen.mjs');
  assert(poorTree([{ name: 'x' }]).poor === true);
  assert(poorTree(Array.from({ length: 12 }, (_, i) => ({ name: 'n' + i }))).poor === false);
});
atest('fitBudget keeps head and tail', async () => {
  const { fitBudget } = await import('../lib/screen.mjs');
  const list = Array.from({ length: 100 }, (_, i) => ({ n: i }));
  const r = fitBudget(list, 10);
  assert(r.kept.length === 10 && r.hidden === 90 && r.kept[r.kept.length - 1] === 100);
});

atest('channelFor: 学习结论要够保守', async () => {
  const { channelFor } = await import('../lib/env.mjs');
  assert.equal(channelFor('x.exe', {}), null, 'no stats -> null');
  assert.equal(channelFor('x.exe', { 'x.exe': { uia: 4, ocr: 0, pixels: 0 } }), null, '4 次样本不够');
  assert.equal(channelFor('x.exe', { 'x.exe': { uia: 5, ocr: 0, pixels: 0 } }), 'uia', 'uia 领先 -> uia');
  assert.equal(channelFor('x.exe', { 'x.exe': { uia: 4, ocr: 4, pixels: 0 } }), null, '打平 -> 不下结论');
  assert.equal(channelFor('x.exe', { 'x.exe': { uia: 0, ocr: 3, pixels: 0 } }), null, '3 次样本不够下结论');
  assert.equal(channelFor('x.exe', { 'x.exe': { uia: 0, ocr: 5, pixels: 0 } }), 'image', '只能看图 -> image');
  assert.equal(channelFor('X.EXE', { 'x.exe': { uia: 5, ocr: 0, pixels: 0 } }), 'uia', '大小写不敏感');
});

for (const p of pending) await p;

// ---- 结果 ---------------------------------------------------------------
// 指挥台开合策略：重点是“不许闪”——刚开不能马上收，短间隔要忍住，连续空几次才收。
test('panel opens when the agent starts working', () => {
  assert.equal(panelDecision({ open: false, active: true }).action, 'open');
});
test('panel stays closed when nothing is happening', () => {
  assert.equal(panelDecision({ open: false, active: false }).action, 'keep');
});
test('panel never closes right after opening', () => {
  const now = 100000;
  const d = panelDecision({ open: true, active: false, idleMs: 100000, openedAt: now - 2000, now, absentPolls: 9 });
  assert.equal(d.reason, 'just-opened');
});
test('panel survives a short gap between tool calls', () => {
  const now = 100000;
  const d = panelDecision({ open: true, active: false, idleMs: 9000, openedAt: now - 60000, now, absentPolls: 9 });
  assert.equal(d.reason, 'short-gap');
});
test('panel debounces a single idle poll', () => {
  const now = 100000;
  const d = panelDecision({ open: true, active: false, idleMs: 60000, openedAt: now - 60000, now, absentPolls: 1 });
  assert.equal(d.reason, 'debounce');
});
test('panel closes after a real idle period', () => {
  const now = 100000;
  const d = panelDecision({ open: true, active: false, idleMs: 60000, openedAt: now - 60000, now, absentPolls: 4 });
  assert.equal(d.action, 'close');
});



// ---- 操作日志：一次工具调用只写一行 ----------------------------------------------
// 以前各分支各记一笔，一次点击留下 2~3 行，看日志的人以为点了好几次。
atest('branch logs of one call merge into a single entry', async () => {
  clearLog(); // 日志有 500 行上限，先清空，否则“总数 +1”在满盘时永远不成立
  const before = readLog(1).total;
  beginCall('unit-check');
  const a = logTool('unit-check', { step: 'click', ms: 1 });
  const b = logTool('unit-check', { step: 'settle', ms: 2, tag: String(Math.random()) });
  assert.equal(a.buffered, true);
  assert.equal(b.buffered, true);
  const entry = endCall({ tool: 'unit-check', ok: true, ms: 7 });
  const after = readLog(5);
  assert.equal(after.total, before + 1);
  assert.equal(entry.logged, true);
  const newest = after.entries[0];
  assert.equal(newest.tool, 'unit-check');
  assert.equal(Array.isArray(newest.steps), true);
  assert.equal(newest.steps.length, 2);
  assert.equal(newest.ms, 7);
});

atest('logs written outside a call still go straight to the file', async () => {
  clearLog();
  const before = readLog(1).total;
  const r = logTool('unit-outside', { ok: true, tag: String(Math.random()) });
  assert.equal(r.buffered, undefined);
  assert.equal(readLog(1).total, before + 1);
});

// 指挥台开合策略：重点是“不许闪”——刚开不能马上收，短间隔要忍住，连续空几次才收。
atest('panel opens when the agent starts working', () => {
  const d = panelDecision({ open: false, active: true });
  assert.equal(d.action, 'open');
});
atest('panel stays closed when nothing is happening', () => {
  const d = panelDecision({ open: false, active: false });
  assert.equal(d.action, 'keep');
});
atest('panel never closes right after opening', () => {
  const now = 100000;
  const d = panelDecision({ open: true, active: false, idleMs: 100000, openedAt: now - 2000, now, absentPolls: 9 });
  assert.equal(d.action, 'keep');
  assert.equal(d.reason, 'just-opened');
});
atest('panel survives a short gap between tool calls', () => {
  const now = 100000;
  const d = panelDecision({ open: true, active: false, idleMs: 9000, openedAt: now - 60000, now, absentPolls: 9 });
  assert.equal(d.action, 'keep');
  assert.equal(d.reason, 'short-gap');
});
atest('panel debounces a single idle poll', () => {
  const now = 100000;
  const d = panelDecision({ open: true, active: false, idleMs: 60000, openedAt: now - 60000, now, absentPolls: 1 });
  assert.equal(d.action, 'keep');
  assert.equal(d.reason, 'debounce');
});
atest('panel closes after a real idle period', () => {
  const now = 100000;
  const d = panelDecision({ open: true, active: false, idleMs: 60000, openedAt: now - 60000, now, absentPolls: 4 });
  assert.equal(d.action, 'close');
});


// ---- 命中测试分类（desktop_click 不敢乱吸附的原因）------------------------
test('a real button is snapped to its clickable centre', () => {
  const c = classifyHit({ role: 'Button', name: '提交', patterns: ['Invoke'], rect: { x: 300, y: 200, w: 90, h: 32 }, clickable: { x: 345, y: 216 } }, 1920 * 1032);
  assert.deepEqual(c.snap, { x: 345, y: 216 });
  assert.equal(c.blank, false);
});

test('a whole-page group is never snapped (that is the "clicked empty space" bug)', () => {
  const c = classifyHit({ role: 'Group', name: '页面', patterns: ['Invoke'], rect: { x: 0, y: 0, w: 1900, h: 1000 }, clickable: { x: 950, y: 500 } }, 1920 * 1032);
  assert.equal(c.snap, null);
  assert.equal(c.container, true);
  assert.equal(c.blank, true);
});

test('a page-sized pane is reported as blank, a text document is not', () => {
  const pane = classifyHit({ role: 'Pane', patterns: [], rect: { x: 0, y: 0, w: 1900, h: 1000 } }, 1920 * 1032);
  assert.equal(pane.blank, true);
  const doc = classifyHit({ role: 'Document', patterns: ['TextPattern'], rect: { x: 0, y: 0, w: 1900, h: 1000 } }, 1920 * 1032);
  assert.equal(doc.blank, false);
  assert.equal(doc.textArea, true);
  assert.equal(doc.snap, null);
});

test('a control that is bigger than a fifth of the window is not snapped', () => {
  const c = classifyHit({ role: 'ListItem', patterns: ['SelectionItem'], rect: { x: 0, y: 0, w: 1200, h: 600 }, clickable: { x: 600, y: 300 } }, 1920 * 1032);
  assert.equal(c.smallEnough, false);
  assert.equal(c.snap, null);
});

test('a hairline control is not snapped', () => {
  const c = classifyHit({ role: 'Button', patterns: ['Invoke'], rect: { x: 10, y: 10, w: 2, h: 16 }, clickable: { x: 11, y: 18 } }, 1920 * 1032);
  assert.equal(c.tiny, true);
  assert.equal(c.snap, null);
});

test('the retry rule refuses documents and containers', () => {
  assert.equal(worthRetry({ role: 'Button', clickable: { x: 1, y: 1 } }), true);
  assert.equal(worthRetry({ role: 'Button', clickable: { x: 1, y: 1 }, container: true }), false);
  assert.equal(worthRetry({ role: 'Document', clickable: { x: 1, y: 1 } }), false);
  assert.equal(worthRetry({ role: 'Edit', clickable: { x: 1, y: 1 } }), false);
  assert.equal(worthRetry(null), false);
});

// ---- 选项行识别（desktop_pick 的核心逻辑）--------------------------------
test('a labelled row is recognised by its label', () => {
  assert.equal(matchLabel('B、顺序存储结构', ['A', 'B', 'C', 'D']), 'B');
  assert.equal(matchLabel('C．链式存储', ['A', 'B', 'C', 'D']), 'C');
  assert.equal(matchLabel('D. 线性表', ['A', 'B', 'C', 'D']), 'D');
  assert.equal(matchLabel('A', ['A', 'B', 'C', 'D']), 'A');
  assert.equal(matchLabel('对、正确', ['对', '错']), '对');
});

test('a row without its label is not guessed', () => {
  assert.equal(matchLabel('顺序存储结构', ['A', 'B', 'C', 'D']), null);
  // 「B超检查」不是选项 B：没有标点时不认（宽松模式才认）
  assert.equal(matchLabel('B超检查结果', ['A', 'B', 'C', 'D']), null);
  assert.equal(matchLabel('B超检查结果', ['A', 'B', 'C', 'D'], { loose: true }), 'B');
});

test('rows are collected by label and the first hit wins', () => {
  const lines = [
    { text: '1、以下哪个是线性表', x: 100, y: 10, w: 300, h: 20 },
    { text: 'A、顺序存储结构', x: 110, y: 40, w: 260, h: 20 },
    { text: 'B、链式存储结构', x: 110, y: 74, w: 260, h: 20 },
    { text: 'A、重复出现的干扰行', x: 110, y: 900, w: 200, h: 20 },
  ];
  const rows = rowsFromLines(lines, ['A', 'B', 'C', 'D']);
  assert.equal(rows.size, 2);
  assert.equal(rows.get('A').y, 40);
  assert.equal(rows.get('B').y, 74);
});

test('a label OCR missed is inferred from the rows around it', () => {
  const rows = new Map([
    ['A', { text: 'A、一', x: 110, y: 40, w: 260, h: 20 }],
    ['C', { text: 'C、三', x: 110, y: 108, w: 260, h: 20 }],
  ]);
  const filled = interpolateRow(rows, ['A', 'B', 'C', 'D']);
  assert.equal(filled.get('B').y, 74);
  assert.equal(filled.get('B').inferred, true);
  // 间距整齐（40 -> 108，每格 34）时可以往外推一格
  assert.equal(filled.get('D').y, 142);
  assert.equal(filled.get('D').inferred, true);
});

test('a missing first label is extrapolated only when row spacing is tidy', () => {
  const tidy = interpolateRow(new Map([
    ['B', { text: 'B、二', x: 100, y: 70, w: 200, h: 20 }],
    ['C', { text: 'C、三', x: 100, y: 104, w: 200, h: 20 }],
    ['D', { text: 'D、四', x: 100, y: 138, w: 200, h: 20 }],
  ]), ['A', 'B', 'C', 'D']);
  assert.equal(tidy.get('A').y, 36);
  // 行距忽大忽小（40 与 200）：不猜
  const messy = interpolateRow(new Map([
    ['B', { text: 'B、二', x: 100, y: 70, w: 200, h: 20 }],
    ['C', { text: 'C、三', x: 100, y: 110, w: 200, h: 20 }],
    ['D', { text: 'D、四', x: 100, y: 310, w: 200, h: 20 }],
  ]), ['A', 'B', 'C', 'D']);
  assert.equal(messy.has('A'), false);
});

test('several rows swallowed into one OCR line are split by label count', () => {
  const merged = { text: 'B、香蕉 C、橘子 D、葡萄', x: 100, y: 40, w: 300, h: 60 };
  const parts = splitMergedLine(merged, ['A', 'B', 'C', 'D']);
  assert.equal(parts.length, 3);
  assert.deepEqual(parts.map((x) => x.label), ['B', 'C', 'D']);
  // 纵向上均分：行中心分别落在 1/6、3/6、5/6 处
  assert.equal(parts[0].y + parts[0].h / 2, 50);
  assert.equal(parts[1].y + parts[1].h / 2, 70);
  assert.equal(parts[2].y + parts[2].h / 2, 90);
  assert.equal(parts[0].merged, true);
});

test('a single labelled row is not treated as a merged line', () => {
  assert.equal(splitMergedLine({ text: 'A、顺序表', x: 10, y: 10, w: 200, h: 20 }, ['A', 'B', 'C', 'D']), null);
});

test('labels are normalised before comparing', () => {
  assert.equal(normLabel(' B '), 'B');
  assert.equal(normLabel('对　'), '对');
});

// 客户端插件的惰性取值约定：guide 条目的 title / description 必须是函数。
// 传字符串会让渲染侧 entry.description?.() 抛 TypeError，把整页「开始」页打崩（issue #12）。
atest('composer guide entries use lazy getters, not plain strings', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../lib/composer.js', import.meta.url), 'utf8');
  const bad = src.match(/\b(?:title|description|icon)\s*:\s*['"`]/g) || [];
  assert.equal(bad.length, 0, 'composer.js 里有非函数的惰性取值: ' + bad.join(', '));
});

// 「指挥台」关掉之后还能再自动打开（0.13.6 及更早：opened 只在自己 close 时清零，
// 用户手动关掉标签页后 openTab 分支永远进不去，于是再也不自动出现）。
// 这段判断在渲染进程里，e2e 驱动不了，所以用静态约束守住四个要点：
//   1) 每次决策前按「侧栏真的展开、当前页就是指挥台」校准 opened；
//   2) 自动收起优先 hide（折叠、保留标签页），close 只作找不到 id 时的兜底；
//   3) 用户亲手收起后，本轮不再抢着打开；
//   4) 只有刚动过手（idleMs 小）才自动开，避免收起后立刻弹回来。
atest('composer reconciles the open tab and hides it instead of closing', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../lib/composer.js', import.meta.url), 'utf8');
  const from = src.indexOf("ctx.inject(['sidebarRight']");
  const to = src.indexOf("ctx.inject(['slots']", from);
  assert.ok(from > 0 && to > from, '找不到自动开合那段代码');
  const autoOpen = src.slice(from, to);
  assert.match(autoOpen, /isExpanded\(\)/, '每轮要用侧栏是否展开来校准“我开着”');
  assert.match(autoOpen, /sr\.hide\(/, '自动收起要 hide 折叠，不能直接 close 删掉标签页');
  assert.match(autoOpen, /ignoring/, '用户亲手收起后，本轮不应再抢着打开');
  assert.match(autoOpen, /idleMs/, '只有刚动过手才自动开，否则收起后会立刻弹回');
});
// 「强制发送」：面板里要把这句话交给 DSH 的会话提示词通道，在下一轮返回给模型时带上。
// 同时守住文案：强制发送的说明只讲「用户补充」，不能暗示电脑操作（否则模型会困惑）。
atest('composer force-send delivers through the session prompt channel', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../lib/composer.js', import.meta.url), 'utf8');
  assert.match(src, /强制发送/, '面板里要有「强制发送」按钮');
  assert.match(src, /Ctrl\+Shift\+Enter/, '强制发送要标出 Ctrl+Shift+Enter');
  assert.match(src, /在下一轮给模型返回时自动发送/, '按钮后要有功能说明');
  assert.match(src, /\.prompt\(/, '强制发送要走会话提示词通道');
  assert.match(src, /'steer'/, '正在跑时用 steer（下一轮返回给模型）');
  assert.match(src, /'queue'/, '空闲时用 queue');
  const note = /const FORCE_NOTE = '([^']*)'/.exec(src);
  assert.ok(note, '强制发送的提示词注入要单独成句（FORCE_NOTE）');
  assert.match(note[1], /这是用户的补充要求/, '提示词注入要讲用户补充');
  assert.equal(note[1].includes('电脑操作'), false, '不能把补充要求说成电脑操作');
  assert.match(src, /FORCE_NOTE \+/, '发送内容要真的带上这句话');
  assert.match(src, /sessionId/, '强制发送需要当前会话 id');
});
// 异步用例（atest）统一等完再结算：以前这里在它们跑之前就结算并 exit，
// 后面的用例即使失败也永远不会被报出来。
await Promise.all(pending);
if (fails.length) {
  console.error('FAILED ' + fails.length + ' / ' + (passed + fails.length));
  for (const f of fails) console.error('  - ' + f);
  process.exit(1);
}
console.log('unit ok: ' + passed + ' tests');
