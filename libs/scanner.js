const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");

/**
 * 视频扩展名（小写，不含点）
 */
const VIDEO_EXTS = new Set([
  "mp4", "mkv", "avi", "mov", "wmv", "flv", "webm", "m4v", "ts", "m2ts",
  "mpg", "mpeg", "rmvb", "rm", "3gp", "vob", "asf", "f4v", "ogv", "divx",
  "mts", "tp", "trp", "mxf", "dv", "amv", "viv", "mod"
]);

/**
 * 默认跳过的系统 / 工程目录，避免无意义遍历与权限报错
 */
const SKIP_DIRS = new Set([
  "$recycle.bin",
  "system volume information",
  "node_modules",
  ".git",
  ".svn",
  "__pycache__",
  "windows",
  "windows.old",
  "$windows.~bt",
  "$windows.~ws",
  "recovery",
  "程序文件"
]);

function isVideoFile(filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return VIDEO_EXTS.has(ext);
}

function toEntry(filePath, stat) {
  return {
    path: filePath,
    name: path.basename(filePath),
    dir: path.dirname(filePath),
    size: stat.size,
    mtime: Math.floor(stat.mtimeMs || 0)
  };
}

function normalizeExt(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const ext = String(item || "").trim().replace(/^\./, "").toLowerCase();
    if (ext) out.push(ext);
  }
  return out;
}

function underAny(fullPath, rules) {
  if (!rules || !rules.length) return false;
  const target = fullPath.toLowerCase();
  for (const rule of rules) {
    const value = String(rule || "").trim().toLowerCase().replace(/[\\/]+$/, "");
    if (!value) continue;
    if (target === value || target.startsWith(value + "\\") || target.startsWith(value + "/")) return true;
    if (path.basename(target) === value) return true;
  }
  return false;
}

/**
 * 遍历目录收集文件
 * @param {string[]} roots 目录或文件路径
 * @param {object} options
 *   includeSubdirs  是否递归（默认 true）
 *   extensions      允许的扩展名（不含点）；空数组 = 全部类型
 *   minBytes/maxBytes  体积范围（maxBytes=0 表示不限）
 *   includeDirs     仅扫描这些目录（前缀或目录名匹配）；空 = 不限
 *   excludeDirs     跳过这些目录（优先级最高）
 *   excludeExtensions  排除的扩展名（不含点）
 *   excludeKeywords    文件名包含这些词则跳过（不区分大小写）
 *   modifiedWithinDays 只看最近 N 天内修改的文件，0 = 不限
 *   excludeHidden   跳过以 . 开头的文件与目录
 *   maxFiles        文件数上限，0 = 不限
 */
async function collect(roots, options) {
  const opts = options || {};
  const includeSubdirs = opts.includeSubdirs !== false;
  const minBytes = Math.max(0, Number(opts.minBytes) || 0);
  const maxBytes = Math.max(0, Number(opts.maxBytes) || 0);
  const extensions = normalizeExt(opts.extensions);
  const allowAll = extensions.length === 0;
  const includeDirs = Array.isArray(opts.includeDirs) ? opts.includeDirs : [];
  const excludeDirs = Array.isArray(opts.excludeDirs) ? opts.excludeDirs : [];
  const excludeExts = normalizeExt(opts.excludeExtensions);
  const excludeKeywords = (Array.isArray(opts.excludeKeywords) ? opts.excludeKeywords : [])
    .map((v) => String(v || "").trim().toLowerCase())
    .filter(Boolean);
  const withinDays = Math.max(0, Number(opts.modifiedWithinDays) || 0);
  const mtimeFloor = withinDays > 0 ? Date.now() - withinDays * 86400000 : 0;
  const excludeHidden = opts.excludeHidden !== false;
  const maxFiles = Math.max(0, Number(opts.maxFiles) || 0);
  const onTick = opts.onTick;
  const isCancelled = opts.isCancelled;

  const files = [];
  const issues = [];
  const seen = new Set();
  const stats = {
    dirs: 0,
    seen: 0,
    skippedByFilter: 0,
    skippedBySize: 0,
    skippedByTime: 0,
    emptyFiles: 0,
    unreadableDirs: 0,
    unreadableFiles: 0,
    truncated: false
  };

  let lastTick = 0;
  const tick = (current, force) => {
    const now = Date.now();
    if (!force && now - lastTick < 120) return;
    lastTick = now;
    if (typeof onTick === "function") {
      onTick({ dirs: stats.dirs, files: files.length, current });
    }
  };

  const acceptName = (name) => {
    if (excludeHidden && name.startsWith(".")) return false;
    if (allowAll) return true;
    const ext = path.extname(name).slice(1).toLowerCase();
    return extensions.includes(ext);
  };

  const pushFile = (filePath, stat) => {
    if (maxFiles && files.length >= maxFiles) {
      stats.truncated = true;
      return;
    }
    if (seen.has(filePath)) return;
    stats.seen++;
    const name = path.basename(filePath);
    if (!acceptName(name)) {
      stats.skippedByFilter++;
      return;
    }
    const lowerName = name.toLowerCase();
    if (excludeExts.length && excludeExts.includes(path.extname(lowerName).slice(1))) {
      stats.skippedByFilter++;
      return;
    }
    if (excludeKeywords.length && excludeKeywords.some((word) => lowerName.includes(word))) {
      stats.skippedByFilter++;
      return;
    }
    if (mtimeFloor && (stat.mtimeMs || 0) < mtimeFloor) {
      stats.skippedByTime++;
      return;
    }
    if (includeDirs.length && !underAny(path.dirname(filePath), includeDirs)) {
      stats.skippedByFilter++;
      return;
    }
    if (stat.size === 0) {
      stats.emptyFiles++;
      issues.push({ path: filePath, status: "EMPTY", message: "空文件（0 字节），不参与判重" });
      return;
    }
    if (stat.size < minBytes || (maxBytes > 0 && stat.size > maxBytes)) {
      stats.skippedBySize++;
      return;
    }
    seen.add(filePath);
    files.push(toEntry(filePath, stat));
  };

  const stack = [];
  for (const root of roots) {
    if (!root) continue;
    let stat = null;
    try {
      stat = await fsp.stat(root);
    } catch (err) {
      issues.push({ path: root, status: "MISSING", message: err && err.message ? err.message : "无法访问" });
      continue;
    }
    if (stat.isFile()) {
      pushFile(root, stat);
    } else if (stat.isDirectory()) {
      stack.push(root);
    }
  }

  while (stack.length > 0) {
    if (typeof isCancelled === "function" && isCancelled()) break;
    if (maxFiles && files.length >= maxFiles) {
      stats.truncated = true;
      break;
    }
    const dir = stack.pop();
    stats.dirs++;
    if (underAny(path.dirname(dir), excludeDirs) || underAny(dir, excludeDirs)) continue;
    let entries = null;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      stats.unreadableDirs++;
      issues.push({ path: dir, status: "DIR_UNREADABLE", message: err && err.message ? err.message : "目录不可读" });
      tick(dir, false);
      continue;
    }
    for (const dirent of entries) {
      const full = path.join(dir, dirent.name);
      // 不跟随符号链接与 junction，避免目录环
      if (dirent.isSymbolicLink()) continue;
      if (dirent.isDirectory()) {
        if (!includeSubdirs) continue;
        if (excludeHidden && dirent.name.startsWith(".")) continue;
        if (SKIP_DIRS.has(dirent.name.toLowerCase())) continue;
        if (underAny(full, excludeDirs)) continue;
        stack.push(full);
      } else if (dirent.isFile()) {
        if (!acceptName(dirent.name)) {
          stats.skippedByFilter++;
          continue;
        }
        try {
          const st = await fsp.stat(full);
          pushFile(full, st);
        } catch (err) {
          stats.unreadableFiles++;
          issues.push({ path: full, status: "READ_FAILED", message: err && err.message ? err.message : "无法读取" });
        }
      }
      tick(dir, false);
    }
    tick(dir, false);
  }

  tick("", true);
  return { files, stats, issues };
}

module.exports = { collect, isVideoFile, VIDEO_EXTS, toEntry, underAny };
