"use strict";

/*
 * 唱词对位台前端
 *
 * 长谱虚拟化渲染：
 * - 所有行共用同一格号坐标系：第 g 格的左缘 = g * PITCH px，格宽 PITCH - GAP。
 * - 滚动容器 #scoreScroll 内是宽度 = totalGrids * PITCH 的完整画布（滚动条因此能
 *   直达全谱任一格），但每个滚动帧只构建 [w0, w1) 窗口内的 DOM：
 *     · 刻度行：窗口内每格一个 .tick（O(可见格数)）；
 *     · 唱词行：只构建对位格落在窗口内的 .word-chip；
 *     · 声部行：用前缀起拍二分找到与窗口相交的音符，按完整时值铺块
 *       （块几何仍是全宽，长音从屏外伸入时标签贴可见段左缘，序号/音高/时值完整）。
 * - 滚动路径不遍历全谱音符/全谱字；DOM 节点数上限由视口格数 + 两侧缓冲决定。
 * - 改谱/锁定成功后只用响应里的同一份 state 调 render()；滚动容器是持久节点，
 *   scrollLeft 不被重置，故此刻最左格保持。失败时不调用 render()，谱面与位置照旧。
 */

const $ = (id) => document.getElementById(id);

const PITCH = 30;    // 每格的节距（px）
const GAP = 2;       // 格间间隙（px）：单格块宽 = PITCH - GAP
const BUFFER = 6;    // 视口左右各多渲染的格数

let STATE = null;                 // 最近一次服务端快照（仅成功响应 / 初次 state）
let INDEX = null;                 // 由 STATE 派生的索引（起拍前缀、格→字映射）
let winKey = "";                  // 上一次构建的窗口键，避免同窗口重复重建
let rafQueued = false;

const DEMO = {
  lyrics: "茉莉花开时",
  voiceA: "C4:2 D4:2 E4:2 C4:2 G4:2 A4:2 E4:2 G4:2",
  voiceB: "C3:2 C3:2 E3:2 G3:2 C3:4 G3:4",
};

// 1920 格长谱：A 首音 C4×240 是跨屏长音（其后 14 个 120 格音），
// B 为 16 个 120 格音；两声部起拍集合在 [0,240,360,...,1800] 相交，
// 8 个字落在前 8 个共有起拍 [0,240,360,480,600,720,840,960]。
const DEMO_LONG = {
  lyrics: "长音跨屏对位演示",
  voiceA: "C4:240 D4:120 E4:120 F4:120 G4:120 A4:120 B4:120 C4:120 D4:120 " +
          "E4:120 F4:120 G4:120 A4:120 B4:120 C4:120",
  voiceB: "C3:120 G3:120 C3:120 E3:120 G3:120 C3:120 E3:120 G3:120 " +
          "C3:120 G3:120 C3:120 E3:120 G3:120 C3:120 E3:120 G3:120",
};

async function api(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

function toast(msg, isErr) {
  const t = $("toast");
  t.textContent = msg;
  t.className = isErr ? "err" : "ok";
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add("hidden"), 6000);
  t.classList.remove("hidden");
}

// ------------------------------------------------------------ 状态索引

function buildIndex(state) {
  const voiceIndex = {};
  for (const key of ["A", "B"]) {
    const notes = state.voices[key].notes;
    const starts = new Array(notes.length);
    let acc = 0;
    for (let i = 0; i < notes.length; i++) {
      starts[i] = acc;
      acc += notes[i].dur;
    }
    voiceIndex[key] = { starts, total: acc };
  }
  // 格号 -> 字序号（同一格至多一个字，服务端保证严格递增）
  const wordAtGrid = new Map();
  state.alignment.forEach((p, i) => wordAtGrid.set(p, i));
  return { voiceIndex, wordAtGrid };
}

/** 二分：返回第一个 start >= g 的音符下标；没有则返回 notes.length。 */
function lowerBoundStart(starts, g) {
  let lo = 0, hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] < g) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// ------------------------------------------------------------ 窗口计算与绘制

function currentWindow() {
  const sc = $("scoreScroll");
  const T = STATE.totalGrids;
  const sl = sc.scrollLeft;
  const vw = sc.clientWidth || 1;
  const firstGrid = Math.floor(sl / PITCH);
  const lastGrid = Math.ceil((sl + vw) / PITCH);
  const w0 = Math.max(0, firstGrid - BUFFER);
  const w1 = Math.min(T, lastGrid + BUFFER);
  return { sl, vw, firstGrid, lastGrid, w0, w1 };
}

function render(state, opts = {}) {
  STATE = state;
  const has = !!state;
  $("score").classList.toggle("hidden", !has);
  $("edit").classList.toggle("hidden", !has);
  if (!has) {
    for (const id of ["laneA", "laneB", "laneTicks", "laneWords"]) $(id).innerHTML = "";
    $("meta").textContent = "";
    $("scrollInfo").textContent = "尚未加载谱面";
    INDEX = null;
    winKey = "";
    return;
  }

  $("meta").textContent =
    `共 ${state.totalGrids} 格（${state.totalGrids / 2} 拍），` +
    `${state.lyrics.length} 字，${state.sharedOnsets.length} 个共有起拍`;

  INDEX = buildIndex(state);
  const canvas = $("scoreCanvas");
  canvas.style.setProperty("--pitch", `${PITCH}px`);
  canvas.style.width = `${state.totalGrids * PITCH}px`;

  // 录入新作品时回到第 0 格；改谱/锁定刷新保持当前 scrollLeft（最左格不变）。
  if (opts.resetScroll) $("scoreScroll").scrollLeft = 0;

  winKey = ""; // 强制按当前滚动位置重建窗口
  paintFrame();
}

/** 滚动/缩放时 rAF 调度：窗口跨格才重建 DOM，每帧只微调长音标签位置。 */
function schedulePaint() {
  if (rafQueued) return;
  rafQueued = true;
  requestAnimationFrame(() => {
    rafQueued = false;
    paintFrame();
  });
}

function paintFrame() {
  if (!STATE || !INDEX) return;
  const w = currentWindow();
  const key = `${w.w0}-${w.w1}`;
  if (key !== winKey) {
    winKey = key;
    paintNotes("laneA", "A", w);
    paintNotes("laneB", "B", w);
    paintTicks(w);
    paintWords(w);
  }
  positionNoteLabels(w);
  updateScrollInfo(w);
}

/** 声部行：只创建与 [w0,w1) 相交的音符块，块按完整时值定位/定宽。 */
function paintNotes(laneId, voiceKey, w) {
  const lane = $(laneId);
  lane.innerHTML = "";
  const notes = STATE.voices[voiceKey].notes;
  const { starts } = INDEX.voiceIndex[voiceKey];

  // 可能有一个起于 w0 左侧、延伸进窗口的长音，所以从 lower_bound(w0) 前一个开始。
  let i = lowerBoundStart(starts, w.w0) - 1;
  if (i < 0) i = 0;

  const frag = document.createDocumentFragment();
  for (; i < notes.length; i++) {
    const n = notes[i];
    const s = starts[i];
    const end = s + n.dur; // 音符最后一格之后的格号
    if (s >= w.w1) break;
    if (end <= w.w0) continue;

    const block = document.createElement("div");
    block.className = `note c${n.midi % 12}`;
    block.dataset.index = String(i);
    block.dataset.start = String(s);
    block.dataset.dur = String(n.dur);
    block.style.left = `${s * PITCH}px`;
    block.style.width = `${n.dur * PITCH - GAP}px`;
    block.title = `音符 #${i}：${n.pitch}，${n.dur} 格（起于第 ${s} 格）`;

    const label = document.createElement("span");
    label.className = "note-label";
    label.textContent = `#${i} ${n.pitch}×${n.dur}`;
    block.appendChild(label);
    frag.appendChild(block);
  }
  lane.appendChild(frag);
}

/** 刻度行：窗口内每格一个刻度，共有起拍高亮，data-grid 即格号。 */
function paintTicks(w) {
  const lane = $("laneTicks");
  lane.innerHTML = "";
  const shared = new Set(STATE.sharedOnsets);
  const frag = document.createDocumentFragment();
  for (let g = w.w0; g < w.w1; g++) {
    const t = document.createElement("div");
    t.className = "tick" + (shared.has(g) ? " shared" : "");
    t.dataset.grid = String(g);
    t.style.left = `${g * PITCH}px`;
    t.style.width = `${PITCH - GAP}px`;
    t.textContent = String(g);
    if (shared.has(g)) t.title = `第 ${g} 格：两声部共有起拍`;
    frag.appendChild(t);
  }
  lane.appendChild(frag);
}

/** 唱词行：只创建对位格落在窗口内的字；按钮带 data-index / data-grid，事件委托。 */
function paintWords(w) {
  const lane = $("laneWords");
  lane.innerHTML = "";
  const frag = document.createDocumentFragment();
  for (let g = w.w0; g < w.w1; g++) {
    const i = INDEX.wordAtGrid.get(g);
    if (i === undefined) continue;
    const ch = STATE.lyrics[i];
    const locked = !!STATE.locked[i];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "word-chip" + (locked ? " locked" : "");
    btn.dataset.index = String(i);
    btn.dataset.grid = String(g);
    btn.style.left = `${g * PITCH}px`;
    btn.style.width = `${PITCH - GAP}px`;
    btn.textContent = ch;
    if (locked) {
      const badge = document.createElement("span");
      badge.className = "lock-badge";
      badge.setAttribute("aria-hidden", "true");
      btn.appendChild(badge);
    }
    btn.setAttribute("aria-pressed", locked ? "true" : "false");
    btn.setAttribute(
      "aria-label",
      `第 ${i + 1} 字「${ch}」，第 ${g} 格起拍${locked ? "，已锁定，点击解锁" : "，点击锁定"}`
    );
    btn.title = `第 ${i + 1} 字「${ch}」· 第 ${g} 格起拍` +
      (locked ? "（🔒 已锁定，点击解锁）" : "（点击锁定）");
    frag.appendChild(btn);
  }
  lane.appendChild(frag);
}

/**
 * 长音标签贴位：标签始终放在「音符与当前视口可见交集」的左缘内侧，
 * 并夹在音符块几何内。滚动时只遍历当前已渲染的少量 .note 节点。
 * 这样长音从屏外延伸进来时，#序号 音高×完整时值 始终在屏内可读。
 */
function positionNoteLabels(w) {
  const sc = $("scoreScroll");
  const vl = w.sl;
  const vr = w.sl + sc.clientWidth;
  for (const laneId of ["laneA", "laneB"]) {
    const blocks = $(laneId).children;
    for (let k = 0; k < blocks.length; k++) {
      const block = blocks[k];
      const label = block.firstElementChild;
      if (!label) continue;
      const s = Number(block.dataset.start);
      const d = Number(block.dataset.dur);
      const nl = s * PITCH;
      const nr = nl + d * PITCH - GAP;
      if (!label._w) label._w = label.offsetWidth || label.textContent.length * 8 + 10;
      const lw = label._w;
      let x = Math.max(nl + 5, vl + 5);          // 期望的标签左缘（画布坐标）
      const maxX = nr - lw - 4;                 // 不超出音符块右缘
      if (x > maxX) x = Math.max(nl + 4, maxX); // 音符太窄时靠右/回退
      if (x < nl + 3) x = nl + 3;
      label.style.left = `${x - nl}px`;
      // 窄音符里标签最多占到块右缘，超出部分由 CSS 省略号处理；长音则完整显示。
      label.style.maxWidth = `${Math.max(24, nr - x - 4)}px`;
    }
  }
}

function updateScrollInfo(w) {
  const info = $("scrollInfo");
  const end = Math.min(STATE.totalGrids, w.lastGrid);
  info.textContent =
    `视口第 ${w.firstGrid}–${end} 格 · 全谱 ${STATE.totalGrids} 格 · ` +
    `本窗绘制 ${w.w0}–${w.w1}（缓冲 ${BUFFER} 格）`;
}

// ------------------------------------------------------------ 数据加载与操作

async function refresh() {
  try {
    const r = await fetch("/api/state").then((x) => x.json());
    render(r.empty ? null : r.state);
  } catch (e) {
    toast(`加载当前谱面失败：${e.message}`, true);
  }
}

$("btnDemo").onclick = () => {
  $("lyrics").value = DEMO.lyrics;
  $("voiceA").value = DEMO.voiceA;
  $("voiceB").value = DEMO.voiceB;
};

$("btnDemoLong").onclick = () => {
  $("lyrics").value = DEMO_LONG.lyrics;
  $("voiceA").value = DEMO_LONG.voiceA;
  $("voiceB").value = DEMO_LONG.voiceB;
  toast("已填入 1920 格长谱示例，点「录入并首次对位」后拖动滚动条试试");
};

$("btnCreate").onclick = async () => {
  const btn = $("btnCreate");
  btn.disabled = true;
  try {
    const r = await api("/api/song", {
      lyrics: $("lyrics").value,
      voiceA: $("voiceA").value,
      voiceB: $("voiceB").value,
    });
    $("result").innerHTML = "";
    render(r.state, { resetScroll: true });
    toast("已录入并完成首次对位");
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
  }
};

$("btnReset").onclick = async () => {
  try {
    await api("/api/reset");
    $("result").innerHTML = "";
    render(null);
    toast("已清空");
  } catch (e) {
    toast(e.message, true);
  }
};

$("editOp").onchange = () =>
  $("offsetWrap").classList.toggle("hidden", $("editOp").value !== "split");

// 唱词点击：事件委托到持久的唱词行；虚拟窗口重建后新移入的字照样可点。
$("laneWords").addEventListener("click", async (ev) => {
  const chip = ev.target.closest(".word-chip");
  if (!chip || !STATE) return;
  const i = Number(chip.dataset.index);
  if (!Number.isInteger(i) || !STATE.lyrics[i]) return;
  const nextLocked = !STATE.locked[i];
  chip.classList.add("is-pending");
  try {
    const r = await api("/api/lock", { index: i, locked: nextLocked });
    // 成功：用响应里的同一份谱面刷新；render 不重置 scrollLeft，最左格保留。
    render(r.state);
  } catch (e) {
    chip.classList.remove("is-pending");
    toast(e.message, true);
  }
});

$("btnEdit").onclick = async () => {
  const body = {
    voice: $("editVoice").value,
    op: $("editOp").value,
    index: parseInt($("editIndex").value, 10),
  };
  if (body.op === "split") body.offset = parseInt($("editOffset").value, 10);

  const btn = $("btnEdit");
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = "改谱中…（可继续滚动谱面）";
  $("result").innerHTML = `<p class="ok">正在提交改谱并重新对位，等待结果时仍可拖动滚动条浏览…</p>`;
  try {
    const r = await api("/api/edit", body);
    // 成功：只使用响应中的同一份谱面刷新窗口，并保留此刻最左格（scrollLeft 不动）。
    render(r.state);
    const moved = r.moved;
    const lines = STATE.alignment.map((p, i) =>
      `${i + 1}.${esc(STATE.lyrics[i])}→第${p}格`).join("，");
    $("result").innerHTML =
      `<p class="ok">改谱成功，已用响应谱面刷新并重新对位；各字相对改谱前共挪动 ` +
      `<b>${moved}</b> 格（锁定字未动），浏览位置保持在第 ${Math.floor($("scoreScroll").scrollLeft / PITCH)} 格附近。</p>` +
      `<p>当前对位：${lines}</p>`;
  } catch (e) {
    // 失败：提示原因；不 render、不清空、不滚动——仍显示上次成功的谱面与浏览位置。
    $("result").innerHTML = `<p class="err">改谱失败：${esc(e.message)}</p>` +
      `<p class="hint">已保留上次成功的谱面与对位，滚动位置不变。</p>`;
    toast(e.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
};

// 滚动驱动虚拟化重绘（rAF 合并）。
$("scoreScroll").addEventListener("scroll", schedulePaint, { passive: true });
window.addEventListener("resize", schedulePaint);

// 格号跳转：滚动条之外的精确直达入口（同样走同一坐标）。
function jumpToGrid() {
  if (!STATE) return;
  let g = parseInt($("jumpGrid").value, 10);
  if (!Number.isInteger(g)) { toast("请输入要跳转的格号（整数）", true); return; }
  g = Math.max(0, Math.min(STATE.totalGrids - 1, g));
  $("scoreScroll").scrollLeft = g * PITCH;
  $("jumpGrid").value = String(g);
  schedulePaint();
  $("scoreScroll").focus();
}
$("btnJump").onclick = jumpToGrid;
$("jumpGrid").addEventListener("keydown", (e) => { if (e.key === "Enter") jumpToGrid(); });

// 便于自动化核对的只读钩子（不影响页面行为）。
window.__score = {
  get state() { return STATE; },
  PITCH, BUFFER,
  paint: paintFrame,
  window: currentWindow,
};

refresh();
