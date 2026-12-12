(function () {
  "use strict";

  const services = window.services;

  const S = {
    settings: null,
    roots: [],
    taskId: null,
    timer: null,
    result: null,
    tab: "exact",
    selected: new Set(),
    strategy: "auto",
    scanning: false,
    collapsed: new Set(),
    allMembers: new Map(),
    loadingToast: null,
    renderLimit: 80,
    setupManual: false
  };

  const $ = (id) => document.getElementById(id);
  const dom = {
    chips: $("chips"),
    pathInput: $("pathInput"),
    optSub: $("optSub"),
    optMinSize: $("optMinSize"),
    optMode: $("optMode"),
    panelSetup: $("panelSetup"),
    setupMini: $("setupMini"),
    setupMiniText: $("setupMiniText"),
    btnExpandSetup: $("btnExpandSetup"),
    btnCollapseSetup: $("btnCollapseSetup"),
    btnRescan: $("btnRescan"),
    optExt: $("optExt"),
    optExtExclude: $("optExtExclude"),
    optTime: $("optTime"),
    optExWords: $("optExWords"),
    typeChips: $("typeChips"),
    typeClear: $("typeClear"),
    optMaxSize: $("optMaxSize"),
    optInclude: $("optInclude"),
    optExclude: $("optExclude"),
    optMaxFiles: $("optMaxFiles"),
    optHidden: $("optHidden"),
    advFilter: $("advFilter"),
    optFrames: $("optFrames"),
    optScope: $("optScope"),
    optSimilar: $("optSimilar"),
    optSim: $("optSim"),
    simVal: $("simVal"),
    btnScan: $("btnScan"),
    btnAddDir: $("btnAddDir"),
    btnAddFiles: $("btnAddFiles"),
    btnClearCache: $("btnClearCache"),
    panelProgress: $("panelProgress"),
    pgPhase: $("pgPhase"),
    pgPct: $("pgPct"),
    pgFill: $("pgFill"),
    pgDetail: $("pgDetail"),
    btnCancelScan: $("btnCancelScan"),
    panelSummary: $("panelSummary"),
    stFiles: $("stFiles"),
    stSize: $("stSize"),
    stGroups: $("stGroups"),
    stReclaim: $("stReclaim"),
    resultbar: $("resultbar"),
    tabs: $("tabs"),
    cntExact: $("cntExact"),
    cntSimilar: $("cntSimilar"),
    keepStrategy: $("keepStrategy"),
    btnCheckDup: $("btnCheckDup"),
    btnClearSel: $("btnClearSel"),
    btnIgnored: $("btnIgnored"),
    btnCleanup: $("btnCleanup"),
    cleanupPanel: $("cleanupPanel"),
    cleanupList: $("cleanupList"),
    cleanupSum: $("cleanupSum"),
    btnClearCleanup: $("btnClearCleanup"),
    btnCloseCleanup: $("btnCloseCleanup"),
    btnReport: $("btnReport"),
    btnReportTxt: $("btnReportTxt"),
    list: $("list"),
    empty: $("empty"),
    actionbar: $("actionbar"),
    selCount: $("selCount"),
    selSize: $("selSize"),
    btnDelete: $("btnDelete"),
    deleteMode: $("deleteMode"),
    modal: $("modal"),
    modalTitle: $("modalTitle"),
    modalText: $("modalText"),
    modalOk: $("modalOk"),
    modalCancel: $("modalCancel"),
    toasts: $("toasts")
  };

  /* ---------------- 基础工具 ---------------- */

  function esc(text) {
    return String(text == null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + " B";
    const units = ["KB", "MB", "GB", "TB"];
    let value = n / 1024;
    let idx = 0;
    while (value >= 1024 && idx < units.length - 1) {
      value /= 1024;
      idx++;
    }
    return value.toFixed(value >= 100 ? 0 : 1) + " " + units[idx];
  }

  function fmtDate(ms) {
    if (!ms) return "-";
    const d = new Date(ms);
    const pad = (v) => String(v).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function fmtDuration(seconds) {
    const s = Math.round(Number(seconds) || 0);
    if (!s) return "";
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const pad = (v) => String(v).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
  }

  function toast(message, isError, sticky) {
    const node = document.createElement("div");
    node.className = "toast" + (isError ? " error" : "");
    node.textContent = message;
    dom.toasts.appendChild(node);
    if (!sticky) {
      setTimeout(() => node.remove(), 2600);
    }
    return node;
  }

  function confirmDialog(options) {
    return new Promise((resolve) => {
      dom.modalTitle.textContent = options.title || "确认";
      dom.modalText.textContent = options.text || "";
      dom.modalOk.textContent = options.okText || "确定";
      dom.modal.classList.remove("hidden");
      const done = (value) => {
        dom.modal.classList.add("hidden");
        dom.modalOk.onclick = null;
        dom.modalCancel.onclick = null;
        resolve(value);
      };
      dom.modalOk.onclick = () => done(true);
      dom.modalCancel.onclick = () => done(false);
    });
  }

  /* ---------------- 路径与设置 ---------------- */

  function renderChips() {
    if (S.roots.length === 0) {
      dom.chips.innerHTML = "";
      return;
    }
    dom.chips.innerHTML = S.roots
      .map(
        (p, i) =>
          `<span class="chip"><span title="${esc(p)}">${esc(p)}</span><button data-remove="${i}" title="移除">×</button></span>`
      )
      .join("");
  }

  function addRoots(list) {
    let added = false;
    for (const item of list || []) {
      const value = String(item || "").trim();
      if (!value) continue;
      if (S.roots.includes(value)) continue;
      S.roots.push(value);
      added = true;
    }
    if (added) renderChips();
    return added;
  }

  function splitList(value) {
    return String(value || "")
      .split(/[;,，；\n]/)
      .map((v) => v.trim())
      .filter(Boolean);
  }

  function readOptions() {
    const mode = dom.optMode.value === "files" ? "files" : "video";
    const extensions = splitList(dom.optExt.value)
      .map((v) => v.replace(/^\*?\./, "").trim().toLowerCase())
      .filter(Boolean);
    return {
      mode,
      paths: S.roots.slice(),
      includeSubdirs: dom.optSub.checked,
      minSizeMB: Math.max(0, Number(dom.optMinSize.value) || 0),
      maxSizeMB: Math.max(0, Number(dom.optMaxSize.value) || 0),
      extensions,
      excludeExtensions: splitList(dom.optExtExclude.value)
        .map((v) => v.replace(/^\*?\./, "").trim().toLowerCase())
        .filter(Boolean),
      excludeKeywords: splitList(dom.optExWords.value),
      modifiedWithinDays: Math.max(0, Number(dom.optTime.value) || 0),
      includeDirs: splitList(dom.optInclude.value),
      excludeDirs: splitList(dom.optExclude.value),
      excludeHidden: dom.optHidden.checked,
      maxFiles: Math.max(0, Math.floor(Number(dom.optMaxFiles.value) || 0)),
      enableSimilar: mode === "video" && dom.optSimilar.checked,
      similarity: Number(dom.optSim.value) / 100,
      similarFrames: Number(dom.optFrames.value) || 3,
      similarScope: dom.optScope.value,
      deleteMode: dom.deleteMode.value
    };
  }

  function persistSettings() {
    if (!services) return;
    const options = readOptions();
    S.settings = services.saveSettings({
      lastPaths: S.roots.slice(),
      mode: options.mode,
      includeSubdirs: options.includeSubdirs,
      minSizeMB: options.minSizeMB,
      maxSizeMB: options.maxSizeMB,
      extensions: options.extensions,
      excludeExtensions: options.excludeExtensions,
      excludeKeywords: options.excludeKeywords,
      modifiedWithinDays: options.modifiedWithinDays,
      includeDirs: options.includeDirs,
      excludeDirs: options.excludeDirs,
      excludeHidden: options.excludeHidden,
      maxFiles: options.maxFiles,
      enableSimilar: options.enableSimilar,
      similarity: options.similarity,
      similarFrames: options.similarFrames,
      similarScope: options.similarScope,
      deleteMode: options.deleteMode,
      advOpen: dom.advFilter ? dom.advFilter.open : false
    });
  }

  function syncModeUi() {
    const isFiles = dom.optMode.value === "files";
    document.querySelectorAll(".video-only").forEach((node) => node.classList.toggle("hidden", isFiles));
    document.querySelectorAll(".video-word").forEach((node) => node.classList.toggle("hidden", isFiles));
    document.querySelectorAll(".files-word").forEach((node) => node.classList.toggle("hidden", !isFiles));
    dom.btnAddFiles.textContent = isFiles ? "选择文件" : "选择视频";
    dom.pathInput.placeholder = isFiles
      ? "粘贴文件夹或文件路径后回车，或使用右侧按钮选择"
      : "粘贴文件夹或视频路径后回车，或使用右侧按钮选择";
  }

  function setupSummaryText() {
    const isFiles = dom.optMode.value === "files";
    const parts = [];
    parts.push(`<b>${S.roots.length}</b> 个扫描范围`);
    parts.push(isFiles ? "全部文件（精确去重）" : "视频（含内容相似）");
    parts.push(`最小 ${Math.max(0, Number(dom.optMinSize.value) || 0)} MB`);
    const exts = splitList(dom.optExt.value);
    if (isFiles && exts.length) parts.push(`${exts.length} 类扩展名`);
    if (!isFiles) parts.push(`相似 ${dom.optSim.value}%`);
    return parts.join(" · ");
  }

  function collapseSetup(collapsed) {
    dom.panelSetup.classList.toggle("collapsed", collapsed);
    if (collapsed) dom.setupMiniText.innerHTML = setupSummaryText();
  }

  function syncDeleteUi() {    const permanent = dom.deleteMode.value === "permanent";
    dom.btnDelete.textContent = permanent ? "永久删除" : "移入回收站";
    dom.btnDelete.classList.toggle("permanent", permanent);
  }

  function currentExtSet() {
    return new Set(
      splitList(dom.optExt.value)
        .map((v) => v.replace(/^\*?\./, "").trim().toLowerCase())
        .filter(Boolean)
    );
  }

  function syncTypeChips() {
    const set = currentExtSet();
    dom.typeChips.querySelectorAll(".chipbtn[data-exts]").forEach((btn) => {
      const exts = btn.dataset.exts.split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
      btn.classList.toggle("active", exts.length > 0 && exts.every((ext) => set.has(ext)));
    });
  }

  function toggleTypeChip(btn) {
    const exts = btn.dataset.exts.split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
    const set = currentExtSet();
    const allOn = exts.length > 0 && exts.every((ext) => set.has(ext));
    for (const ext of exts) {
      if (allOn) set.delete(ext);
      else set.add(ext);
    }
    dom.optExt.value = Array.from(set).join(";");
    syncTypeChips();
    persistSettings();
  }

  /* ---------------- 扫描 ---------------- */

  function setProgressVisible(visible) {
    dom.panelProgress.classList.toggle("hidden", !visible);
  }

  function fmtClock(seconds) {
    const s = Math.max(0, Math.round(Number(seconds) || 0));
    if (s < 60) return s + " 秒";
    const m = Math.floor(s / 60);
    if (m < 60) return m + " 分 " + (s % 60) + " 秒";
    return Math.floor(m / 60) + " 时 " + (m % 60) + " 分";
  }

  function renderTask(task) {
    dom.pgPhase.textContent = task.phaseLabel || "处理中";
    const pct = Math.round((task.progress || 0) * 100);
    dom.pgPct.textContent = pct + "%";
    dom.pgFill.style.width = pct + "%";
    let detail = task.detail || "";
    if (task.phase === "walk" && task.scannedDirs) {
      detail = `${detail} · 已遍历 ${task.scannedDirs} 个目录`;
    }
    // 进度推算：跑够 5 秒、进度过 3% 之后估算剩余时间，便于判断"是不是卡住了"
    if (S.scanStartedAt && pct >= 3 && pct < 100) {
      const elapsed = (Date.now() - S.scanStartedAt) / 1000;
      if (elapsed > 5) {
        const eta = (elapsed * (100 - pct)) / pct;
        detail = `${detail} · 已用 ${fmtClock(elapsed)} · 预计还需 ${fmtClock(eta)}`;
      }
    }
    dom.pgDetail.textContent = detail || "—";
  }

  async function startScan() {
    if (!services) {
      toast("插件桥接未加载，无法扫描", true);
      return;
    }
    if (S.scanning) return;
    if (S.roots.length === 0) {
      toast("请先选择要扫描的文件夹或视频");
      return;
    }
    const options = readOptions();
    persistSettings();
    S.selected.clear();
    updateSelectionBar();
    dom.resultbar.classList.add("hidden");
    dom.panelSummary.classList.add("hidden");
    dom.empty.classList.add("hidden");
    dom.list.innerHTML = "";
    setProgressVisible(true);
    if (!S.setupManual) collapseSetup(true);
    dom.btnScan.disabled = true;
    dom.btnScan.textContent = "扫描中…";
    dom.pgPhase.textContent = "准备中";
    dom.pgPct.textContent = "0%";
    dom.pgFill.style.width = "0%";
    dom.pgDetail.textContent = "正在读取文件列表…";
    S.scanning = true;
    S.scanStartedAt = Date.now();
    S.taskId = services.startScan(options);
    pollTask();
  }

  function pollTask() {
    if (!S.taskId) return;
    const task = services.getTask(S.taskId);
    if (!task) {
      finishScan(false, "任务已失效");
      return;
    }
    renderTask(task);
    if (!task.done) {
      S.timer = setTimeout(pollTask, 260);
      return;
    }
    if (task.error) {
      finishScan(false, task.error);
      return;
    }
    finishScan(true, task.cancelled ? "扫描已停止" : "");
  }

  function finishScan(success, message) {
    S.scanning = false;
    if (S.timer) {
      clearTimeout(S.timer);
      S.timer = null;
    }
    dom.btnScan.disabled = false;
    dom.btnScan.textContent = "开始扫描";
    setProgressVisible(false);
    if (!success) {
      collapseSetup(false);
      dom.empty.classList.remove("hidden");
      dom.empty.querySelector(".empty-title").textContent = "扫描未完成";
      dom.empty.querySelector(".empty-sub").textContent = message || "请重试";
      toast(message || "扫描失败", true);
      return;
    }
    S.result = services.getResult(S.taskId);
    if (S.result) {
      renderResult(S.result);
      if (message) toast(message);
      if (S.result.warning) {
        toast(S.result.warning, true);
        dom.pgDetail.textContent = S.result.warning;
      }
    } else {
      showEmpty("扫描已停止", "没有生成结果，可以调整条件后重新扫描");
      if (message) toast(message);
    }
  }

  function showEmpty(title, sub) {
    const icon = dom.optMode.value === "files" ? "🗂️" : "🎬";
    dom.list.innerHTML = `<div class="empty"><div class="empty-icon">${icon}</div><p class="empty-title">${esc(title)}</p><p class="empty-sub">${esc(sub || "")}</p></div>`;
  }

  function cancelScan() {
    if (!S.taskId || !S.scanning) return;
    services.cancelTask(S.taskId);
    dom.pgPhase.textContent = "正在停止…";
  }

  /* ---------------- 结果渲染 ---------------- */

  const COPY_RE = /(\(\s*\d+\s*\)|（\s*\d+\s*）|副本|拷贝|\bcopy\b|复制)/i;

  // 每组保留哪一个：按策略表逐项比较，越大越优先，同分交给下一个指标兜底
  const STRATEGY_KEYS = {
    largest: [["size", 1], ["mtime", -1]],
    smallest: [["size", -1], ["mtime", -1]],
    oldest: [["mtime", -1], ["size", 1]],
    newest: [["mtime", 1], ["size", 1]],
    highestRes: [["res", 1], ["bitrate", 1], ["size", 1], ["mtime", -1]],
    highestBitrate: [["bitrate", 1], ["res", 1], ["size", 1], ["mtime", -1]],
    longest: [["duration", 1], ["size", 1], ["mtime", -1]],
    noCopy: [["clean", 1], ["size", 1], ["mtime", -1]],
    shallow: [["depthInv", 1], ["size", 1], ["mtime", -1]]
  };

  function metricsOf(member) {
    const duration = member.duration || 0;
    const size = member.size || 0;
    const path = member.path || "";
    return {
      res: (member.width || 0) * (member.height || 0),
      bitrate: duration > 0 ? (size * 8) / duration : 0,
      duration,
      size,
      mtime: member.mtime || 0,
      clean: COPY_RE.test(member.name || "") ? 0 : 1,
      depthInv: -path.split(/[\\/]/).filter(Boolean).length
    };
  }

  function keepFor(group) {
    const members = group.members || [];
    if (members.length === 0) return null;
    const keys = STRATEGY_KEYS[S.strategy];
    if (!keys) {
      return members.find((m) => m.path === group.keepPath) || members[0];
    }
    let best = members[0];
    let bestMetrics = metricsOf(best);
    for (let i = 1; i < members.length; i++) {
      const cur = members[i];
      const curMetrics = metricsOf(cur);
      let better = false;
      for (const [key, dir] of keys) {
        const a = curMetrics[key];
        const b = bestMetrics[key];
        if (a === b) continue;
        better = dir > 0 ? a > b : a < b;
        break;
      }
      if (better) {
        best = cur;
        bestMetrics = curMetrics;
      }
    }
    return best;
  }

  function renderResult(result) {
    const stats = result.stats || {};
    S.renderLimit = 80;
    const isFiles = stats.mode === "files";
    if (isFiles && S.tab === "similar") S.tab = "exact";
    dom.tabs.querySelectorAll(".tab").forEach((tab) => {
      const active = tab.dataset.tab === S.tab;
      tab.classList.toggle("active", active);
    });
    S.allMembers = new Map();
    for (const group of result.groups || []) {
      for (const member of group.members || []) {
        S.allMembers.set(member.path, member);
      }
    }
    dom.stFiles.textContent = String(result.filesCount || 0);
    dom.stSize.textContent = fmtBytes(result.totalBytes);
    dom.stGroups.textContent = isFiles
      ? String(stats.exactGroups || 0)
      : `${stats.exactGroups || 0} / ${stats.similarGroups || 0}`;
    dom.stReclaim.textContent = fmtBytes(stats.reclaimBytes || 0);
    dom.panelSummary.classList.remove("hidden");
    dom.cntExact.textContent = stats.exactGroups || 0;
    dom.cntSimilar.textContent = stats.similarGroups || 0;
    renderIgnoredTip(stats.ignoredGroups || 0);
    dom.resultbar.classList.remove("hidden");
    renderList();
    updateSelectionBar();
    // 有结果时自动收起设置区，把高度让给列表；用户手动展开过就尊重其选择
    if ((result.groups || []).length > 0) {
      if (!S.setupManual) collapseSetup(true);
    } else {
      collapseSetup(false);
    }
    if (stats.similarSkipped) {
      toast(`已跳过 ${stats.similarSkipped} 个时长独一无二的视频（不可能与其他视频相似）`);
    }
  }

  /* ---------------- 清理记录 ---------------- */

  function readCleanup() {
    try {
      const data = services.cleanupLog ? services.cleanupLog() : null;
      if (data && Array.isArray(data.ops)) {
        return { ops: data.ops, summary: data.summary || { files: 0, bytes: 0, ops: 0 } };
      }
    } catch (err) {
      /* 读取失败按空处理 */
    }
    return { ops: [], summary: { files: 0, bytes: 0, ops: 0 } };
  }

  function refreshCleanup() {
    const data = readCleanup();
    S.cleanup = data;
    const summary = data.summary;
    if (summary.files > 0) {
      dom.btnCleanup.textContent = `清理记录 ${summary.files}`;
      dom.btnCleanup.classList.remove("hidden");
      dom.btnCleanup.title = `累计删除 ${summary.files} 个文件 · 释放 ${fmtBytes(summary.bytes)}`;
    } else {
      dom.btnCleanup.classList.add("hidden");
      dom.cleanupPanel.classList.add("hidden");
    }
    if (!dom.cleanupPanel.classList.contains("hidden")) renderCleanupList();
  }

  function renderCleanupList() {
    const data = S.cleanup || readCleanup();
    S.cleanup = data;
    dom.cleanupSum.textContent = data.summary.files
      ? `累计 ${data.summary.files} 个文件 · 释放 ${fmtBytes(data.summary.bytes)} · ${data.summary.ops} 次操作`
      : "还没有删除过文件";
    const rows = [];
    for (let i = data.ops.length - 1; i >= 0; i--) {
      const op = data.ops[i];
      for (const item of op.items || []) rows.push({ ...item, at: op.at });
    }
    rows.sort((a, b) => b.at - a.at);
    if (!rows.length) {
      dom.cleanupList.innerHTML =
        '<div class="cleanup-empty">还没有清理记录。删除重复文件后，每次删除都会记在这里，导出报告时也会附上。</div>';
      return;
    }
    dom.cleanupList.innerHTML = rows
      .slice(0, 200)
      .map((item) => {
        const kindText =
          item.kind === "exact" ? "完全重复" : item.kind === "similar" ? `相似 ${(item.score * 100 || 0).toFixed(1)}%` : "-";
        return `<div class="cleanup-row">
          <span class="c-time">${fmtDate(item.at)}</span>
          <span class="c-name" title="${esc(item.path)}">${esc(item.name || item.path)}</span>
          <span class="c-size">${fmtBytes(item.size)}</span>
          <span class="c-kind">${kindText}</span>
          <span class="c-keep" title="${esc(item.keepPath || "")}">${item.keepName ? "保留 " + esc(item.keepName) : "-"}</span>
        </div>`;
      })
      .join("");
  }

  function renderIgnoredTip(count) {
    if (!dom.btnIgnored) return;
    if (count > 0) {
      dom.btnIgnored.textContent = `已忽略 ${count} 组`;
      dom.btnIgnored.classList.remove("hidden");
    } else {
      dom.btnIgnored.classList.add("hidden");
    }
  }

  async function ignoreGroup(groupId) {
    if (!S.taskId) return;
    try {
      const res = services.ignoreGroup(S.taskId, groupId);
      if (!res || !res.ok) {
        toast("忽略失败：" + ((res && res.error) || "未知错误"), true);
        return;
      }
      S.result = services.getResult(S.taskId);
      if (S.result) {
        const alive = new Set();
        for (const group of S.result.groups || []) {
          for (const member of group.members || []) alive.add(member.path);
        }
        for (const p of Array.from(S.selected)) if (!alive.has(p)) S.selected.delete(p);
        renderResult(S.result);
      }
      toast(`已忽略该组（累计 ${res.count} 组，下次扫描不再出现）`);
    } catch (err) {
      toast("忽略失败：" + (err && err.message ? err.message : err), true);
    }
  }

  function renderList() {
    const result = S.result;
    if (!result || !result.groups || result.groups.length === 0) {
      dom.list.innerHTML = "";
      const empty = document.createElement("div");
      empty.className = "empty";
      const isFiles = result.stats && result.stats.mode === "files";
      empty.innerHTML = isFiles
        ? '<div class="empty-icon">🗂️</div><p class="empty-title">没有发现内容相同的文件</p><p class="empty-sub">同一内容的不同文件名、不同目录都会命中；如需扩大范围，可放宽类型或体积筛选后重新扫描</p>'
        : '<div class="empty-icon">✅</div><p class="empty-title">没有发现重复或相似的视频</p><p class="empty-sub">可以尝试降低最小体积限制，或调整相似阈值后重新扫描</p>';
      dom.list.appendChild(empty);
      return;
    }
    const groups = result.groups.filter((g) => g.kind === S.tab);
    if (groups.length === 0) {
      dom.list.innerHTML = '<div class="empty"><div class="empty-icon">✅</div><p class="empty-title">该分类下没有结果</p></div>';
      return;
    }
    const visible = groups.slice(0, S.renderLimit);
    const html = visible
      .map((group) => {
        const keep = keepFor(group);
        const collapsed = S.collapsed.has(group.id);
        const scoreText =
          group.kind === "exact" ? "内容完全相同" : `相似度 ${(group.score * 100).toFixed(1)}%`;
        const dupCount = group.members.reduce((sum, m) => sum + (m.dups ? m.dups.length : 0), 0);
        const dupTip = dupCount > 0 ? ` · 另有 ${dupCount} 个完全副本` : "";
        const rows = group.members
          .map((member) => {
            const isKeep = member.path === keep.path;
            const checked = S.selected.has(member.path);
            const dur = fmtDuration(member.duration);
            const res = member.width && member.height ? `${member.width}×${member.height}` : "";
            return `<div class="member${isKeep ? " keep" : ""}">
              <input type="checkbox" data-path="${esc(member.path)}" ${checked ? "checked" : ""} />
              <div class="thumb-box" data-thumb="${esc(member.path)}" data-dur="${member.duration || 0}">
                <div class="placeholder">预览</div>
                ${dur ? `<span class="dur">${dur}</span>` : ""}
              </div>
              <div class="minfo">
                <div class="mname" title="${esc(member.path)}">${esc(member.name)}</div>
                <div class="mpath" title="${esc(member.dir)}">${esc(member.dir)}</div>
              </div>
              <div class="mmeta">
                <span class="size">${fmtBytes(member.size)}</span>
                ${res ? `<span class="res">${res}</span>` : ""}
                <span class="date">${fmtDate(member.mtime)}</span>
                ${isKeep ? '<span class="tag keep">保留</span>' : ""}
              </div>
              <div class="mops">
                <button class="iconbtn" data-act="open" data-path="${esc(member.path)}" title="播放">▶</button>
                <button class="iconbtn" data-act="folder" data-path="${esc(member.path)}" title="打开所在文件夹">📁</button>
                <button class="iconbtn" data-act="copy" data-path="${esc(member.path)}" title="复制路径">⧉</button>
              </div>
            </div>`;
          })
          .join("");
        return `<section class="group" data-group="${group.id}">
          <div class="group-head" data-toggle="${group.id}">
            <span class="badge ${group.kind}">${group.kind === "exact" ? "完全重复" : "内容相似"}</span>
            <span class="gcount">${group.members.length} 个文件</span>
            <span class="gscore">${scoreText}${dupTip}</span>
            <span class="gwaste">可释放 ${fmtBytes(group.wasted)}</span>
            <button class="gignore" data-ignore="${group.id}" title="这组不算重复，忽略它（以后扫描不再显示，可在工具条恢复）">忽略</button>
            <span class="gcaret">${collapsed ? "▸" : "▾"}</span>
          </div>
          <div class="members" ${collapsed ? 'style="display:none"' : ""}>${rows}</div>
        </section>`;
      })
      .join("");

    const rest = groups.length - visible.length;
    const moreHtml =
      rest > 0
        ? `<div class="loadmore"><button class="btn ghost small" id="btnMore">显示更多分组（剩余 ${rest} 组）</button></div>`
        : "";
    dom.list.innerHTML = html + moreHtml;
    const moreBtn = dom.list.querySelector("#btnMore");
    if (moreBtn) {
      moreBtn.addEventListener("click", () => {
        S.renderLimit += 80;
        renderList();
      });
    }
    observeThumbs();
  }

  /* ---------------- 缩略图懒加载 ---------------- */

  let thumbObserver = null;

  function observeThumbs() {
    const boxes = Array.prototype.slice.call(dom.list.querySelectorAll(".thumb-box[data-thumb]"));
    if (!("IntersectionObserver" in window)) {
      boxes.forEach(loadThumb);
      return;
    }
    if (!thumbObserver) {
      thumbObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              thumbObserver.unobserve(entry.target);
              loadThumb(entry.target);
            }
          }
        },
        { root: dom.list, rootMargin: "160px" }
      );
    }
    boxes.forEach((box) => {
      if (box.__thumbDone) return;
      thumbObserver.observe(box);
    });
    // 首屏兜底：立即加载视口内及紧随其后的若干项，避免观察器未触发时一直空着
    requestAnimationFrame(() => {
      const listRect = dom.list.getBoundingClientRect();
      let budget = 10;
      for (const box of boxes) {
        if (budget <= 0) break;
        if (box.__thumbDone) continue;
        const rect = box.getBoundingClientRect();
        if (rect.top <= listRect.bottom + 160) {
          thumbObserver.unobserve(box);
          loadThumb(box);
          budget--;
        }
      }
    });
  }

  async function loadThumb(box) {
    if (!box || box.__thumbDone || !services) return;
    box.__thumbDone = true;
    const filePath = box.dataset.thumb;
    const member = S.allMembers.get(filePath);
    if (!member) return;
    const url = await services.getThumb(filePath, member.duration || 0, member.size, member.mtime);
    if (!url) return;
    const placeholder = box.querySelector(".placeholder");
    if (placeholder) placeholder.remove();
    const img = document.createElement("img");
    img.src = url;
    img.alt = "";
    img.loading = "lazy";
    box.insertBefore(img, box.firstChild);
  }

  /* ---------------- 选择与删除 ---------------- */

  function updateSelectionBar() {
    const count = S.selected.size;
    let size = 0;
    for (const p of S.selected) {
      const member = S.allMembers.get(p);
      if (member) size += member.size || 0;
    }
    dom.selCount.textContent = String(count);
    dom.selSize.textContent = fmtBytes(size);
    dom.actionbar.classList.toggle("hidden", count === 0);
  }

  function toggleSelect(filePath, checked) {
    if (checked) S.selected.add(filePath);
    else S.selected.delete(filePath);
    updateSelectionBar();
  }

  function checkDeletable() {
    if (!S.result) return;
    const groups = S.result.groups.filter((g) => g.kind === S.tab);
    let added = 0;
    for (const group of groups) {
      const keep = keepFor(group);
      for (const member of group.members) {
        if (member.path === keep.path) continue;
        if (!S.selected.has(member.path)) {
          S.selected.add(member.path);
          added++;
        }
      }
    }
    renderList();
    updateSelectionBar();
    toast(added > 0 ? `已勾选 ${added} 个可删除文件` : "没有新增可勾选的文件");
  }

  async function deleteSelected() {
    const paths = Array.from(S.selected);
    if (paths.length === 0) return;
    let size = 0;
    for (const p of paths) {
      const member = S.allMembers.get(p);
      if (member) size += member.size || 0;
    }
    const permanent = dom.deleteMode.value === "permanent";
    if (!permanent) {
      const ok = await confirmDialog({
        title: "移入回收站",
        text: `将 ${paths.length} 个文件（${fmtBytes(size)}）移入系统回收站。删除后仍可从回收站还原，确定继续？`,
        okText: "移入回收站"
      });
      if (!ok) return;
    }
    dom.btnDelete.disabled = true;
    dom.btnDelete.textContent = "处理中…";
    try {
      const keeps = {};
      for (const group of S.result.groups || []) {
        const keep = keepFor(group);
        if (keep) keeps[group.id] = keep.path;
      }
      const res = await services.deleteFiles(paths, S.taskId, keeps, permanent ? "permanent" : "trash");
      if (res.cancelled) {
        toast(res.unconfirmed ? "当前环境无法弹出确认框，已取消永久删除；请改用「移到回收站」" : "已取消删除");
        return;
      }
      for (const p of res.deleted) S.selected.delete(p);
      S.result = services.getResult(S.taskId);
      if (S.result) renderResult(S.result);
      else {
        renderList();
        updateSelectionBar();
      }
      if (res.failed.length > 0) {
        toast(`已删除 ${res.deleted.length} 个，${res.failed.length} 个失败：${res.failed[0].error}`, true);
      } else {
        toast(`${permanent ? "已永久删除" : "已移入回收站"} ${res.deleted.length} 个文件`);
      }
      refreshCleanup();
    } catch (err) {
      toast("删除失败：" + (err && err.message ? err.message : err), true);
    } finally {
      dom.btnDelete.disabled = false;
      syncDeleteUi();
    }
  }

  /* ---------------- 报告 ---------------- */

  async function exportReport(format) {
    if (!S.taskId || !S.result) return;
    const isTxt = format === "txt";
    const button = isTxt ? dom.btnReportTxt : dom.btnReport;
    button.disabled = true;
    const loading = toast(isTxt ? "正在生成 TXT 报告…" : "正在生成可视化报告…", false, true);
    try {
      const keeps = (S.result.groups || []).map((group) => {
        const keep = keepFor(group);
        return keep ? keep.path : group.keepPath;
      });
      const res = await services.exportReport(
        S.taskId,
        (p) => {
          if (loading) loading.textContent = `正在生成报告 ${p.done}/${p.total}…`;
        },
        keeps,
        isTxt ? "txt" : "html"
      );
      loading.remove();
      if (res.cancelled) return;
      if (!res.ok) {
        toast("导出失败：" + (res.error || "未知错误"), true);
        return;
      }
      toast("报告已保存：" + res.path);
    } catch (err) {
      loading.remove();
      toast("导出失败：" + (err && err.message ? err.message : err), true);
    } finally {
      button.disabled = false;
    }
  }

  /* ---------------- 事件绑定 ---------------- */

  function bindEvents() {
    dom.btnAddDir.addEventListener("click", () => {
      const list = services.pickFolder();
      if (list.length) addRoots(list);
    });

    dom.btnAddFiles.addEventListener("click", () => {
      const list = services.pickFiles(dom.optMode.value);
      if (list.length) addRoots(list);
    });

    dom.pathInput.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const value = dom.pathInput.value.trim();
      if (!value) return;
      addRoots([value]);
      dom.pathInput.value = "";
    });

    dom.chips.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-remove]");
      if (!btn) return;
      const index = Number(btn.dataset.remove);
      S.roots.splice(index, 1);
      renderChips();
    });

    dom.optSim.addEventListener("input", () => {
      dom.simVal.textContent = dom.optSim.value + "%";
    });

    dom.btnScan.addEventListener("click", startScan);
    dom.btnCancelScan.addEventListener("click", cancelScan);

    dom.tabs.addEventListener("click", (e) => {
      const btn = e.target.closest(".tab");
      if (!btn) return;
      S.tab = btn.dataset.tab;
      S.renderLimit = 80;
      dom.tabs.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === btn));
      renderList();
    });

    dom.keepStrategy.addEventListener("change", () => {
      S.strategy = dom.keepStrategy.value;
      try {
        localStorage.setItem("keepStrategy", S.strategy);
      } catch (err) {
        /* 忽略存储失败 */
      }
      S.selected.clear();
      renderList();
      updateSelectionBar();
    });

    dom.btnCheckDup.addEventListener("click", checkDeletable);
    dom.btnCleanup.addEventListener("click", () => {
      const nowHidden = dom.cleanupPanel.classList.toggle("hidden");
      if (!nowHidden) renderCleanupList();
    });
    dom.btnCloseCleanup.addEventListener("click", () => dom.cleanupPanel.classList.add("hidden"));
    dom.btnClearCleanup.addEventListener("click", async () => {
      const info = (S.cleanup || readCleanup()).summary;
      if (!info.files) {
        toast("还没有清理记录");
        return;
      }
      const ok = await confirmDialog({
        title: "清空清理记录",
        text: `将清除 ${info.ops} 次操作、${info.files} 个文件的删除记录（不影响已删除的文件）。确定清空？`,
        okText: "清空"
      });
      if (!ok) return;
      services.clearCleanupLog();
      refreshCleanup();
      renderCleanupList();
      toast("清理记录已清空");
    });
    dom.btnIgnored.addEventListener("click", async () => {
      const info = services.ignoredInfo ? services.ignoredInfo() : { count: 0 };
      if (!info.count) {
        renderIgnoredTip(0);
        return;
      }
      const ok = await confirmDialog({
        title: "恢复已忽略的分组",
        text: `当前已忽略 ${info.count} 组。恢复后需要重新扫描一次，这些分组才会重新出现在结果里。确定恢复？`,
        okText: "恢复"
      });
      if (!ok) return;
      services.restoreIgnores();
      renderIgnoredTip(0);
      toast("已清除忽略记录，重新扫描后这些分组会重新出现");
    });
    dom.btnClearSel.addEventListener("click", () => {
      S.selected.clear();
      renderList();
      updateSelectionBar();
    });
    dom.btnReport.addEventListener("click", () => exportReport("html"));
    dom.btnReportTxt.addEventListener("click", () => exportReport("txt"));
    dom.btnDelete.addEventListener("click", deleteSelected);
    dom.btnCollapseSetup.addEventListener("click", () => {
      S.setupManual = false;
      collapseSetup(true);
    });
    dom.btnExpandSetup.addEventListener("click", () => {
      S.setupManual = true;
      collapseSetup(false);
    });
    dom.btnRescan.addEventListener("click", () => {
      startScan();
    });
    dom.deleteMode.addEventListener("change", syncDeleteUi);
    dom.optMode.addEventListener("change", () => {
      syncModeUi();
      persistSettings();
    });
    dom.optHidden.addEventListener("change", persistSettings);
    [dom.optExt, dom.optExtExclude, dom.optTime, dom.optExWords, dom.optMaxSize, dom.optInclude, dom.optExclude, dom.optMaxFiles].forEach((node) => {
      node.addEventListener("change", persistSettings);
    });
    dom.optExt.addEventListener("input", syncTypeChips);
    dom.typeChips.addEventListener("click", (e) => {
      const btn = e.target.closest(".chipbtn[data-exts]");
      if (btn) {
        toggleTypeChip(btn);
        return;
      }
      if (e.target.closest("#typeClear")) {
        dom.optExt.value = "";
        syncTypeChips();
        persistSettings();
      }
    });

    dom.list.addEventListener("change", (e) => {
      const input = e.target.closest('input[type="checkbox"][data-path]');
      if (!input) return;
      toggleSelect(input.dataset.path, input.checked);
    });

    dom.list.addEventListener("click", (e) => {
      const ignoreBtn = e.target.closest("button[data-ignore]");
      if (ignoreBtn) {
        e.stopPropagation();
        ignoreGroup(ignoreBtn.dataset.ignore);
        return;
      }
      const opBtn = e.target.closest("button[data-act]");
      if (opBtn) {
        const filePath = opBtn.dataset.path;
        const act = opBtn.dataset.act;
        if (act === "open") services.openPath(filePath);
        if (act === "folder") services.showInFolder(filePath);
        if (act === "copy") {
          services.copyPath(filePath);
          toast("路径已复制");
        }
        return;
      }
      const thumb = e.target.closest(".thumb-box[data-thumb]");
      if (thumb) {
        services.openPath(thumb.dataset.thumb);
        return;
      }
      const head = e.target.closest(".group-head[data-toggle]");
      if (head) {
        const id = head.dataset.toggle;
        const body = head.parentElement.querySelector(".members");
        if (S.collapsed.has(id)) S.collapsed.delete(id);
        else S.collapsed.add(id);
        const collapsed = S.collapsed.has(id);
        body.style.display = collapsed ? "none" : "";
        const caret = head.querySelector(".gcaret");
        if (caret) caret.textContent = collapsed ? "▸" : "▾";
      }
    });

    dom.btnClearCache.addEventListener("click", async () => {
      const ok = await confirmDialog({
        title: "清理本地缓存",
        text: "将清除已记录的哈希、指纹与预览图缓存。下次扫描需要重新计算，耗时会更长。确定继续？",
        okText: "清理"
      });
      if (!ok) return;
      services.clearCache();
      toast("缓存已清理");
    });

    window.addEventListener("video-dedup-enter", (event) => {
      handleEnterPayload(event.detail);
    });

    window.addEventListener("beforeunload", () => {
      if (S.taskId && S.scanning) services.cancelTask(S.taskId);
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !dom.modal.classList.contains("hidden")) {
        dom.modalCancel.click();
      }
    });
  }

  function handleEnterPayload(payload) {
    if (!payload || !payload.files || payload.files.length === 0) return;
    S.roots = [];
    addRoots(payload.files);
    startScan();
  }

  /* ---------------- 初始化 ---------------- */

  function init() {
    if (!services) {
      document.body.innerHTML =
        '<div class="empty"><div class="empty-icon">⚠️</div><p class="empty-title">插件桥接未加载</p><p class="empty-sub">请在 uTools 中重新进入插件应用</p></div>';
      return;
    }
    const settings = services.getSettings() || {};
    S.settings = settings;
    S.roots = Array.isArray(settings.lastPaths) ? settings.lastPaths.slice() : [];
    dom.optSub.checked = settings.includeSubdirs !== false;
    dom.optMinSize.value = String(settings.minSizeMB == null ? 5 : settings.minSizeMB);
    dom.optMode.value = settings.mode === "files" ? "files" : "video";
    dom.optMaxSize.value = settings.maxSizeMB ? String(settings.maxSizeMB) : "";
    dom.optExt.value = Array.isArray(settings.extensions) ? settings.extensions.join(";") : "";
    dom.optExtExclude.value = Array.isArray(settings.excludeExtensions) ? settings.excludeExtensions.join(";") : "";
    dom.optExWords.value = Array.isArray(settings.excludeKeywords) ? settings.excludeKeywords.join(";") : "";
    dom.optTime.value = String(settings.modifiedWithinDays || 0);
    dom.optInclude.value = Array.isArray(settings.includeDirs) ? settings.includeDirs.join(";") : "";
    dom.optExclude.value = Array.isArray(settings.excludeDirs) ? settings.excludeDirs.join(";") : "";
    dom.optMaxFiles.value = settings.maxFiles ? String(settings.maxFiles) : "";
    dom.optHidden.checked = settings.excludeHidden !== false;
    dom.deleteMode.value = settings.deleteMode === "permanent" ? "permanent" : "trash";
    syncDeleteUi();
    const advOpen = settings.advOpen;
    if (advOpen) dom.advFilter.setAttribute("open", "");
    dom.advFilter.addEventListener("toggle", () => {
      try {
        services.saveSettings(Object.assign({}, services.getSettings() || {}, { advOpen: dom.advFilter.open }));
      } catch (err) {
        /* 折叠状态存不下来不影响使用 */
      }
    });
    dom.optFrames.value = String(settings.similarFrames || 3);
    dom.optScope.value = settings.similarScope === "all" ? "all" : "name";
    dom.optSimilar.checked = settings.enableSimilar !== false;
    const sim = Math.round((settings.similarity || 0.9) * 100);
    dom.optSim.value = String(sim);
    dom.simVal.textContent = sim + "%";
    try {
      const saved = localStorage.getItem("keepStrategy");
      if (saved && (saved === "auto" || STRATEGY_KEYS[saved])) {
        S.strategy = saved;
        dom.keepStrategy.value = saved;
      }
    } catch (err) {
      /* 忽略读取失败 */
    }
    renderChips();
    bindEvents();
    syncModeUi();
    syncTypeChips();
    refreshCleanup();

    const payload = services.getEnterPayload();
    if (payload && payload.files && payload.files.length > 0) {
      handleEnterPayload(payload);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();

