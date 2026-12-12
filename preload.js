const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const { execFile } = require("node:child_process");

const engine = require("./libs/engine");
const store = require("./libs/store");
const fingerprint = require("./libs/fingerprint");
const report = require("./libs/report");
const { VIDEO_EXTS } = require("./libs/scanner");

const MAX_CONCURRENT_THUMBS = 3;

const tasks = new Map();
let taskSeq = 0;
let pendingEnterPayload = null;

function timestamp() {
  const d = new Date();
  const pad = (v) => String(v).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function publicTask(task) {
  return {
    id: task.id,
    phase: task.phase,
    phaseLabel: task.phaseLabel,
    detail: task.detail,
    progress: Math.max(0, Math.min(1, task.progress || 0)),
    scannedFiles: task.scannedFiles,
    scannedDirs: task.scannedDirs,
    totalFiles: task.totalFiles,
    processed: task.processed,
    totalProcess: task.totalProcess,
    cancelled: task.cancelled,
    done: task.done,
    error: task.error,
    warning: task.warning || ""
  };
}

function recomputeStats(result) {
  const groups = result.groups || [];
  const previous = result.stats || {};
  const stats = {
    exactGroups: 0,
    similarGroups: 0,
    redundantFiles: 0,
    exactBytes: 0,
    similarBytes: 0,
    reclaimBytes: 0,
    skipped: previous.skipped || 0,
    similarSkipped: previous.similarSkipped || 0,
    nameMatched: previous.nameMatched || 0,
    ignoredGroups: previous.ignoredGroups || 0,
    mode: previous.mode || "video",
    emptyFiles: previous.emptyFiles || 0,
    unreadableDirs: previous.unreadableDirs || 0,
    unreadableFiles: previous.unreadableFiles || 0,
    truncated: !!previous.truncated,
    elapsedMs: previous.elapsedMs || { walk: 0, exact: 0, similar: 0 }
  };
  for (const group of groups) {
    if (group.kind === "exact") stats.exactGroups++;
    else stats.similarGroups++;
    stats.redundantFiles += Math.max(0, group.members.length - 1);
    stats.reclaimBytes += group.wasted || 0;
    if (group.kind === "exact") stats.exactBytes += group.wasted || 0;
    else stats.similarBytes += group.wasted || 0;
  }
  result.stats = stats;
  return stats;
}

function pruneGroups(result, deletedPaths) {
  if (!result) return;
  const deleted = new Set(deletedPaths);
  const groups = [];
  for (const group of result.groups || []) {
    const members = group.members.filter((m) => !deleted.has(m.path));
    group.members = members;
    if (members.length < 2) continue;
    if (!members.some((m) => m.path === group.keepPath)) {
      group.keepPath = members.reduce(
        (best, cur) => (cur.size > best.size ? cur : best),
        members[0]
      ).path;
    }
    const keep = members.find((m) => m.path === group.keepPath) || members[0];
    group.wasted = members.reduce((sum, m) => sum + m.size, 0) - keep.size;
    groups.push(group);
  }
  result.groups = groups;
  result.filesCount = Math.max(0, (result.filesCount || 0) - deleted.size);
  recomputeStats(result);
}

function applyKeeps(result, keepPaths) {
  if (!Array.isArray(keepPaths) || !result || !Array.isArray(result.groups)) return result;
  const groups = result.groups.map((group, index) => {
    const keepPath = keepPaths[index];
    if (!keepPath) return group;
    const keep = group.members.find((m) => m.path === keepPath);
    if (!keep) return group;
    const total = group.members.reduce((sum, m) => sum + m.size, 0);
    return { ...group, keepPath, wasted: total - keep.size };
  });
  const view = { ...result, groups };
  recomputeStats(view);
  return view;
}

/* ---------------- 删除安全校验 ---------------- */

function normKey(filePath) {
  try {
    return path.resolve(String(filePath)).toLowerCase().replace(/[\\/]+$/, "");
  } catch {
    return String(filePath).toLowerCase().replace(/[\\/]+$/, "");
  }
}

/**
 * 目标是否落在本次扫描的根目录（或根文件）之内。
 * 只用于删除前的二次校验：判断依据来自 preload 内部记录，不接受页面传入。
 */
function insideTaskRoots(filePath, roots) {
  const key = normKey(filePath);
  for (const root of roots || []) {
    if (!root || !root.path) continue;
    if (key === root.key) return true;
    if (!root.isDir) continue;
    if (key.startsWith(root.key + path.sep) || key.startsWith(root.key + "/")) return true;
  }
  return false;
}

function fmtSize(bytes) {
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

/** 插件自己导出过的文件（报告等），仅这些路径允许被"打开/定位" */
const producedFiles = new Set();

function isKnownResultPath(filePath) {
  const key = normKey(filePath);
  for (const task of tasks.values()) {
    const groups = task.result && task.result.groups;
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      for (const member of group.members || []) {
        if (member && member.path && normKey(member.path) === key) return true;
      }
    }
  }
  return false;
}

/**
 * 系统原生确认框（不依赖 Electron/页面）。返回 {ok, available}：
 * - available=false 表示这台机器上根本没有可用的确认途径，调用方应拒绝删除并提示用户换回收站模式。
 */
function runNativeConfirm(title, message, detail) {
  return new Promise((resolve) => {
    const isWindows = typeof utools.isWindows === "function" ? utools.isWindows() : process.platform === "win32";
    if (isWindows) {
      // 默认按钮固定为"否"：即使弹窗环境异常、无人操作，也会按取消处理（安全失败）
      const script =
        "Add-Type -AssemblyName PresentationFramework;" +
        "$r=[System.Windows.MessageBox]::Show($env:VD_DETAIL,$env:VD_MESSAGE,'YesNo','Warning','No');" +
        "if ($r -eq 'Yes') { exit 0 } else { exit 1 }";
      const env = Object.assign({}, process.env, { VD_MESSAGE: message, VD_DETAIL: detail });
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
        { env, windowsHide: true, timeout: 180000 },
        (err) => {
          if (!err) return resolve({ ok: true, available: true });
          const code = err.code;
          if (code === 1) return resolve({ ok: false, available: true }); // 用户点了"否"
          if (code === "ETIMEDOUT") return resolve({ ok: false, available: true });
          resolve({ ok: false, available: false });
        }
      );
      return;
    }
    if (process.platform === "darwin") {
      const text = `${message} ${detail}`.replace(/[\r\n]+/g, " ").replace(/["\\]/g, " ");
      execFile(
        "osascript",
        [
          "-e",
          `display dialog "${text}" with title "${title}" buttons {"取消","永久删除"} default button "取消" with icon caution`
        ],
        { timeout: 180000 },
        (err, stdout) => {
          if (!err) return resolve({ ok: String(stdout).includes("永久删除"), available: true });
          if (/User canceled/i.test(String(err.message))) return resolve({ ok: false, available: true });
          resolve({ ok: false, available: false });
        }
      );
      return;
    }
    resolve({ ok: false, available: false });
  });
}

/**
 * 永久删除前的确认：由 preload 自己弹出系统对话框，页面无法伪造，也无法跳过。
 * 依次尝试 Electron 原生对话框 → uTools 旧版消息框 → 系统原生 MessageBox。
 * 任一途径都不可用时按"取消"处理（安全失败）。
 */
async function confirmPermanentDelete(items) {
  if (!items.length) return { ok: false, available: true };
  const count = items.length;
  const bytes = items.reduce((sum, item) => sum + (item.member.size || 0), 0);
  const shown = items.slice(0, 15).map((item) => item.member.path);
  const detail =
    shown.join("\n") + (count > shown.length ? `\n… 另有 ${count - shown.length} 个文件` : "");
  const message = `将永久删除 ${count} 个文件（${fmtSize(bytes)}），不进入回收站，删除后无法恢复。\n\n确认删除请点「是」，放弃请点「否」。`;
  const options = {
    type: "warning",
    title: "永久删除确认",
    message,
    detail,
    buttons: ["取消", "永久删除"],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  };

  try {
    const electron = require("electron");
    const dialog = electron && electron.dialog;
    if (dialog && typeof dialog.showMessageBoxSync === "function") {
      return { ok: dialog.showMessageBoxSync(options) === 1, available: true };
    }
  } catch {
    /* 渲染进程通常拿不到 dialog，继续走下一层 */
  }

  try {
    if (typeof utools.showMessageBox === "function") {
      const result = await utools.showMessageBox(options);
      const response = result && typeof result === "object" ? result.response : result;
      return { ok: response === 1, available: true };
    }
  } catch {
    /* 继续走系统对话框 */
  }

  return runNativeConfirm(options.title, message, detail);
}

let activeThumbs = 0;
const thumbQueue = [];
const thumbCache = new Map();

async function thumbDataUrl(filePath, duration, size, mtime) {
  const key = `${filePath}|${size}|${mtime}`;
  if (thumbCache.has(key)) return thumbCache.get(key);
  const file = await fingerprint.makeThumb(filePath, duration, size, mtime);
  if (!file) {
    thumbCache.set(key, "");
    return "";
  }
  const buf = await fsp.readFile(file);
  const url = `data:image/jpeg;base64,${buf.toString("base64")}`;
  thumbCache.set(key, url);
  if (thumbCache.size > 600) {
    const firstKey = thumbCache.keys().next().value;
    thumbCache.delete(firstKey);
  }
  return url;
}

window.services = {
  version: "1.0.1",

  pickFolder() {
    const result = utools.showOpenDialog({
      title: "选择要扫描的文件夹",
      buttonLabel: "扫描此文件夹",
      properties: ["openDirectory", "multiSelections"]
    });
    return Array.isArray(result) ? result : [];
  },

  pickFiles(mode) {
    const isFiles = mode === "files";
    const result = utools.showOpenDialog({
      title: isFiles ? "选择文件" : "选择视频文件",
      buttonLabel: "扫描这些文件",
      properties: ["openFile", "multiSelections"],
      filters: isFiles ? [] : [{ name: "视频文件", extensions: Array.from(VIDEO_EXTS) }]
    });
    return Array.isArray(result) ? result : [];
  },

  getSettings() {
    return store.loadSettings();
  },

  saveSettings(settings) {
    return store.saveSettings(settings);
  },

  startScan(options) {
    const id = `t${++taskSeq}`;
    const task = engine.createTask(id);
    const opts = options && typeof options === "object" ? options : {};
    // 扫描根目录/根文件在 preload 内固化，后续删除只认这份记录（页面无法篡改）
    const roots = Array.isArray(opts.paths) ? opts.paths.filter((p) => typeof p === "string" && p.trim()) : [];
    task.roots = roots.map((root) => {
      let isDir = false;
      try {
        isDir = fs.statSync(root).isDirectory();
      } catch {
        isDir = false;
      }
      return { path: root, key: normKey(root), isDir };
    });
    task.mode = opts.mode === "files" ? "files" : "video";
    tasks.set(id, task);
    // 清理旧任务，避免长时间占用内存
    if (tasks.size > 6) {
      const oldest = tasks.keys().next().value;
      if (oldest !== id) {
        const oldTask = tasks.get(oldest);
        if (oldTask && oldTask.done) tasks.delete(oldest);
      }
    }
    engine.run(task, options || {});
    return id;
  },

  getTask(id) {
    const task = tasks.get(id);
    return task ? publicTask(task) : null;
  },

  getResult(id) {
    const task = tasks.get(id);
    return task && task.result ? task.result : null;
  },

  cancelTask(id) {
    const task = tasks.get(id);
    if (!task) return false;
    task.cancelled = true;
    task.phaseLabel = "正在停止";
    return true;
  },

  async getThumb(filePath, duration, size, mtime) {
    if (!filePath) return "";
    // 只允许为当前结果里的文件生成预览，避免被页面当成任意文件读取通道
    if (!isKnownResultPath(filePath)) return "";
    if (activeThumbs >= MAX_CONCURRENT_THUMBS) {
      await new Promise((resolve) => thumbQueue.push(resolve));
    }
    activeThumbs++;
    try {
      return await thumbDataUrl(filePath, duration, size, mtime);
    } catch {
      return "";
    } finally {
      activeThumbs--;
      const next = thumbQueue.shift();
      if (next) next();
    }
  },

  /**
   * 删除文件（回收站 / 永久）。
   *
   * 安全边界：页面传进来的只是"想删哪些路径"的意向，真正的判断依据全部来自 preload 里的任务对象：
   *   1. 任务必须存在且已完成，路径必须属于该任务结果里的查重分组（白名单，不在集合内一律拒绝）；
   *   2. 路径必须落在本次扫描的根目录/根文件之内（根目录在 startScan 时记录，页面改不了）；
   *   3. 删除前逐个复核仍是普通文件、体积与扫描时一致；
   *   4. 永久删除由 preload 自己弹系统确认框，页面无法伪造或跳过，取消则整批不删；
   *   5. 清理记录里的文件名、体积、判定依据、同组保留项全部取自已校验的任务数据。
   */
  async deleteFiles(paths, taskId, keepPaths, mode) {
    const requested = Array.isArray(paths) ? paths : [];
    const permanent = mode === "permanent";
    const deleted = [];
    const failed = [];
    const task = taskId ? tasks.get(taskId) : null;

    if (!task || !task.done || !task.result || !Array.isArray(task.result.groups)) {
      return { deleted, failed: requested.map((p) => ({ path: p, error: "没有可删除的扫描结果，请重新扫描" })) };
    }
    const roots = Array.isArray(task.roots) ? task.roots : [];
    const keepByGroup = keepPaths && typeof keepPaths === "object" ? keepPaths : {};

    // 白名单：只认当前任务结果分组里的成员
    const allowed = new Map();
    for (const group of task.result.groups) {
      for (const member of group.members || []) {
        if (member && member.path) allowed.set(normKey(member.path), { group, member });
      }
    }

    const candidates = [];
    const seen = new Set();
    for (const raw of requested) {
      if (typeof raw !== "string" || !raw.trim()) {
        failed.push({ path: String(raw), error: "无效路径" });
        continue;
      }
      const key = normKey(raw);
      if (seen.has(key)) continue;
      seen.add(key);
      const hit = allowed.get(key);
      if (!hit) {
        failed.push({ path: raw, error: "不在本次扫描的查重分组内，已拒绝" });
        continue;
      }
      if (!insideTaskRoots(hit.member.path, roots)) {
        failed.push({ path: raw, error: "不在本次扫描的范围内，已拒绝" });
        continue;
      }
      candidates.push({ path: hit.member.path, member: hit.member, group: hit.group });
    }

    if (!candidates.length) return { deleted, failed };

    if (permanent) {
      const verdict = await confirmPermanentDelete(candidates);
      if (!verdict.ok) {
        return { deleted, failed, cancelled: true, unconfirmed: !verdict.available };
      }
    }

    const deleteKeys = new Set(candidates.map((item) => normKey(item.path)));
    const keepByGroupId = new Map();
    for (const item of candidates) {
      if (keepByGroupId.has(item.group.id)) continue;
      const preferred = group => group.members.find((m) => m.path === keepByGroup[group.id]);
      let keep = preferred(item.group);
      if (!keep || deleteKeys.has(normKey(keep.path))) {
        keep = item.group.members.find((m) => m.path === item.group.keepPath);
      }
      if (!keep || deleteKeys.has(normKey(keep.path))) {
        keep = item.group.members.find((m) => !deleteKeys.has(normKey(m.path))) || null;
      }
      keepByGroupId.set(item.group.id, keep);
    }

    const cache = store.loadCache();
    const logged = [];
    for (const item of candidates) {
      const filePath = item.path;
      try {
        // 删前复核：文件还在、仍是普通文件、体积与扫描时一致
        const st = await fsp.stat(filePath);
        if (!st.isFile()) throw new Error("不是普通文件");
        if (item.member.size && st.size !== item.member.size) throw new Error("文件大小已变化，已跳过");
        if (permanent) await fsp.unlink(filePath);
        else await utools.shellTrashItem(filePath);
        deleted.push(filePath);
        store.dropEntry(cache, filePath);
        const keep = keepByGroupId.get(item.group.id);
        logged.push({
          path: filePath,
          name: item.member.name || path.basename(filePath),
          size: item.member.size || st.size,
          kind: item.group.kind,
          score: item.group.score || 0,
          keepName: keep ? keep.name : "",
          keepPath: keep ? keep.path : "",
          mode: permanent ? "permanent" : "trash"
        });
      } catch (err) {
        failed.push({ path: filePath, error: err && err.message ? err.message : String(err) });
      }
    }
    if (deleted.length > 0) {
      try {
        store.saveCache(cache);
      } catch {
        /* 缓存写入失败不影响删除结果 */
      }
      try {
        store.addCleanup(logged);
      } catch {
        /* 清理记录写入失败不影响删除结果 */
      }
      pruneGroups(task.result, deleted);
    }
    return { deleted, failed };
  },

  async openPath(filePath) {
    // 只允许打开当前结果里的文件，或插件自己刚导出的报告
    const key = normKey(filePath);
    if (!isKnownResultPath(filePath) && !producedFiles.has(key)) {
      return { ok: false, error: "只允许打开扫描结果中的文件" };
    }
    try {
      const err = await utools.shellOpenPath(filePath);
      return { ok: !err, error: err || "" };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  },

  showInFolder(filePath) {
    if (!isKnownResultPath(filePath) && !producedFiles.has(normKey(filePath))) return false;
    try {
      utools.shellShowItemInFolder(filePath);
      return true;
    } catch {
      return false;
    }
  },

  copyPath(text) {
    return utools.copyText(String(text || ""));
  },

  /**
   * 人工核对时忽略一组：立即从当前结果里移除，并记住这组文件，
   * 以后扫描不再列出（文件名或路径变了会重新出现）。
   */
  ignoreGroup(taskId, groupId) {
    const task = tasks.get(taskId);
    if (!task || !task.result || !Array.isArray(task.result.groups)) {
      return { ok: false, error: "没有可操作的结果" };
    }
    const group = task.result.groups.find((item) => item.id === groupId);
    if (!group) return { ok: false, error: "分组不存在" };
    const paths = group.members.map((member) => member.path);
    const saved = store.addIgnore(paths);
    task.result.groups = task.result.groups.filter((item) => item.id !== groupId);
    if (!task.result.stats) task.result.stats = {};
    task.result.stats.ignoredGroups = (task.result.stats.ignoredGroups || 0) + 1;
    recomputeStats(task.result);
    return { ok: true, count: saved.count, result: task.result };
  },

  ignoredInfo() {
    const list = store.loadIgnores();
    return { count: list.length, items: list.slice(-50) };
  },

  restoreIgnores() {
    store.clearIgnores();
    return 0;
  },

  cleanupLog() {
    const ops = store.loadCleanup();
    return { ops, summary: store.cleanupSummary(ops) };
  },

  clearCleanupLog() {
    store.clearCleanup();
    return true;
  },

  async exportReport(taskId, onProgress, keepPaths, format) {
    const task = tasks.get(taskId);
    if (!task || !task.result) return { ok: false, error: "没有可导出的结果" };
    const isTxt = format === "txt";
    const ext = isTxt ? "txt" : "html";
    const isFiles = task.result.stats && task.result.stats.mode === "files";
    const defaultPath = path.join(
      utools.getPath("downloads"),
      `${isFiles ? "文件查重报告" : "视频查重报告"}_${timestamp()}.${ext}`
    );
    const target = utools.showSaveDialog({
      title: isTxt ? "保存查重报告（TXT）" : "保存查重报告",
      defaultPath,
      buttonLabel: "保存报告",
      filters: isTxt
        ? [{ name: "文本报告", extensions: ["txt"] }]
        : [{ name: "HTML 报告", extensions: ["html"] }]
    });
    if (!target) return { ok: false, cancelled: true };
    try {
      const view = applyKeeps(task.result, keepPaths);
      const cleanup = store.loadCleanup();
      const content = isTxt
        ? report.buildTextReport(view, { cleanup })
        : await report.buildReport(view, {
            onProgress: typeof onProgress === "function" ? onProgress : undefined,
            cleanup
          });
      fs.writeFileSync(target, content, "utf8");
      producedFiles.add(normKey(target));
      utools.shellShowItemInFolder(target);
      return { ok: true, path: target };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  },

  clearCache() {
    thumbCache.clear();
    store.clearCache();
    return true;
  },

  getEnterPayload() {
    const payload = pendingEnterPayload;
    pendingEnterPayload = null;
    return payload;
  },

  outPlugin() {
    utools.outPlugin();
  }
};

utools.onPluginEnter((action) => {
  let files = [];
  if (action && action.type === "files" && Array.isArray(action.payload)) {
    files = action.payload.filter((item) => item && item.path).map((item) => item.path);
  }
  pendingEnterPayload = { type: action && action.type, code: action && action.code, files };
  try {
    window.dispatchEvent(new CustomEvent("video-dedup-enter", { detail: pendingEnterPayload }));
  } catch {
    /* 页面尚未加载完成时忽略 */
  }
});
