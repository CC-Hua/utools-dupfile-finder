const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");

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

  async deleteFiles(paths, taskId, keepPaths, mode) {
    const list = Array.isArray(paths) ? paths : [];
    const permanent = mode === "permanent";
    const deleted = [];
    const failed = [];
    const cache = store.loadCache();
    const task = taskId ? tasks.get(taskId) : null;
    const keepByGroup = keepPaths && typeof keepPaths === "object" ? keepPaths : {};

    // 删除前先把"这一组是谁、保留的是哪个"记下来，删除后就没法还原了
    const groupByPath = new Map();
    if (task && task.result) {
      for (const group of task.result.groups || []) {
        const keep =
          group.members.find((m) => m.path === keepByGroup[group.id]) ||
          group.members.find((m) => m.path === group.keepPath) ||
          group.members[0];
        for (const member of group.members || []) {
          groupByPath.set(member.path, { group, keep, member });
        }
      }
    }

    const logged = [];
    for (const filePath of list) {
      const info = groupByPath.get(filePath);
      try {
        // 删前复核：文件还在、体积没变，才允许删（防止扫描后被改动过）
        const st = await fsp.stat(filePath);
        if (!st.isFile()) throw new Error("不是普通文件");
        if (info && info.member.size && st.size !== info.member.size) throw new Error("文件大小已变化，已跳过");
        if (permanent) await fsp.unlink(filePath);
        else await utools.shellTrashItem(filePath);
        deleted.push(filePath);
        store.dropEntry(cache, filePath);
        // 同组保留的文件：优先用界面当前策略选出来的那个，被删的正好是它就换一个同组成员
        let keep = info ? info.keep : null;
        if (info && keep && keep.path === filePath) {
          keep = info.group.members.find((m) => m.path !== filePath) || null;
        }
        logged.push({
          path: filePath,
          name: info ? info.member.name : path.basename(filePath),
          size: info ? info.member.size || 0 : st.size,
          kind: info ? info.group.kind : "",
          score: info ? info.group.score || 0 : 0,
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
    }
    if (task && task.result) pruneGroups(task.result, deleted);
    return { deleted, failed };
  },

  async openPath(filePath) {
    try {
      const err = await utools.shellOpenPath(filePath);
      return { ok: !err, error: err || "" };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  },

  showInFolder(filePath) {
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
    const defaultPath = path.join(utools.getPath("downloads"), `视频查重报告_${timestamp()}.${ext}`);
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
