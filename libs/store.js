const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const CACHE_FILE = "cache.json";
const SETTINGS_FILE = "settings.json";
const IGNORE_FILE = "ignored.json";
const CLEANUP_FILE = "cleanup.json";
const CLEANUP_LIMIT = 300; // 保留最近 300 次清理操作
const CACHE_VERSION = 1;

let resolvedDataDir = "";

function fallbackDataDir() {
  const base = process.env.LOCALAPPDATA || os.tmpdir();
  return path.join(base, "utools-video-dedup");
}

/**
 * 插件本地数据目录。
 * 正常情况下使用 utools.getPluginLocalDataPath()；
 * 若该 API 不可用或抛错（开发模式下偶发），回退到自建目录，保证功能不中断。
 */
function dataDir() {
  if (resolvedDataDir) return resolvedDataDir;
  let dir = "";
  try {
    dir = utools.getPluginLocalDataPath() || "";
  } catch {
    dir = "";
  }
  if (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      dir = "";
    }
  }
  if (!dir) {
    dir = fallbackDataDir();
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      dir = os.tmpdir();
    }
  }
  resolvedDataDir = dir;
  return dir;
}

function readJson(fileName, fallback) {
  try {
    const raw = fs.readFileSync(path.join(dataDir(), fileName), "utf8");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJson(fileName, data) {
  const dir = dataDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, fileName);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
    fs.renameSync(tmp, target);
    return true;
  } catch {
    return false;
  }
}

const DEFAULT_SETTINGS = {
  lastPaths: [],
  includeSubdirs: true,
  minSizeMB: 5,
  maxSizeMB: 0,
  mode: "video",
  extensions: [],
  includeDirs: [],
  excludeDirs: [],
  excludeHidden: true,
  maxFiles: 0,
  deleteMode: "trash",
  enableSimilar: true,
  similarity: 0.9,
  similarFrames: 3,
  similarScope: "name",
  nameThreshold: 0.6
};

function loadSettings() {
  const saved = readJson(SETTINGS_FILE, null);
  if (!saved || typeof saved !== "object") return { ...DEFAULT_SETTINGS };
  return { ...DEFAULT_SETTINGS, ...saved };
}

function saveSettings(settings) {
  const merged = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  writeJson(SETTINGS_FILE, merged);
  return merged;
}

function loadCache() {
  const saved = readJson(CACHE_FILE, null);
  if (!saved || typeof saved !== "object" || saved.version !== CACHE_VERSION) {
    return { version: CACHE_VERSION, files: {} };
  }
  if (!saved.files || typeof saved.files !== "object") saved.files = {};
  return saved;
}

function saveCache(cache) {
  const files = cache && cache.files ? cache.files : {};
  const keys = Object.keys(files);
  const MAX_ENTRIES = 60000;
  if (keys.length > MAX_ENTRIES) {
    const kept = {};
    for (const key of keys.slice(keys.length - MAX_ENTRIES)) kept[key] = files[key];
    cache.files = kept;
  }
  writeJson(CACHE_FILE, { version: CACHE_VERSION, files: cache.files });
}

/**
 * 取缓存条目，且校验 size / mtime 是否仍然匹配
 */
function getEntry(cache, entry) {
  const item = cache.files[entry.path];
  if (!item) return null;
  if (item.size !== entry.size || item.mtime !== entry.mtime) return null;
  return item;
}

function putEntry(cache, entry, patch) {
  const base = cache.files[entry.path] || {};
  cache.files[entry.path] = {
    ...base,
    size: entry.size,
    mtime: entry.mtime,
    ...patch
  };
}

function dropEntry(cache, filePath) {
  delete cache.files[filePath];
}

function clearCache() {
  try {
    fs.unlinkSync(path.join(dataDir(), CACHE_FILE));
  } catch {
    /* 不存在则忽略 */
  }
  try {
    const thumbs = path.join(dataDir(), "thumbs");
    for (const name of fs.readdirSync(thumbs)) {
      try {
        fs.unlinkSync(path.join(thumbs, name));
      } catch {
        /* 忽略单个文件失败 */
      }
    }
  } catch {
    /* thumbs 目录不存在 */
  }
}

/**
 * 忽略记录：人工核对后判定"不是真重复"的分组，下次扫描不再出现在结果里。
 * 用成员路径集合的哈希做 key，所以改名/移动后会重新出现（这是有意的）。
 */
function groupKey(paths) {
  const list = (paths || []).filter(Boolean).slice().sort();
  return crypto.createHash("sha1").update(list.join("|")).digest("hex").slice(0, 16);
}

function loadIgnores() {
  const saved = readJson(IGNORE_FILE, []);
  if (!Array.isArray(saved)) return [];
  return saved.filter((item) => item && typeof item.key === "string");
}

function saveIgnores(list) {
  const items = (Array.isArray(list) ? list : []).filter((item) => item && item.key);
  writeJson(IGNORE_FILE, items.slice(-5000));
  return items.length;
}

function addIgnore(paths) {
  const key = groupKey(paths);
  const list = loadIgnores();
  if (!list.some((item) => item.key === key)) {
    const now = Date.now();
    list.push({ key, at: now, paths: (paths || []).filter(Boolean).slice(0, 50) });
    saveIgnores(list);
  }
  return { key, count: list.length };
}

function hasIgnore(key) {
  return loadIgnores().some((item) => item.key === key);
}

function removeIgnore(key) {
  const list = loadIgnores().filter((item) => item.key !== key);
  saveIgnores(list);
  return list.length;
}

function clearIgnores() {
  writeJson(IGNORE_FILE, []);
  return 0;
}

/**
 * 清理记录：每删掉一批文件就记一条，用于"清理之后回看删了什么"。
 * 一条操作 = { at, count, freedBytes, items: [{ path, name, size, kind, score, keepName, keepPath }] }
 */
function loadCleanup() {
  const saved = readJson(CLEANUP_FILE, null);
  if (Array.isArray(saved)) return saved;
  if (saved && Array.isArray(saved.ops)) return saved.ops;
  return [];
}

function saveCleanup(ops) {
  const list = (Array.isArray(ops) ? ops : []).slice(-CLEANUP_LIMIT);
  writeJson(CLEANUP_FILE, { ops: list });
  return list;
}

function addCleanup(items) {
  const list = (items || []).filter((item) => item && item.path);
  if (!list.length) return null;
  const ops = loadCleanup();
  const op = {
    at: Date.now(),
    count: list.length,
    freedBytes: list.reduce((sum, item) => sum + (item.size || 0), 0),
    items: list
  };
  ops.push(op);
  saveCleanup(ops);
  return op;
}

function cleanupSummary(ops) {
  const list = Array.isArray(ops) ? ops : loadCleanup();
  let files = 0;
  let bytes = 0;
  for (const op of list) {
    files += op.count || (op.items ? op.items.length : 0);
    bytes += op.freedBytes || 0;
  }
  return { ops: list.length, files, bytes };
}

function clearCleanup() {
  saveCleanup([]);
  return 0;
}

module.exports = {
  dataDir,
  loadSettings,
  saveSettings,
  loadCache,
  saveCache,
  getEntry,
  putEntry,
  dropEntry,
  clearCache,
  groupKey,
  loadIgnores,
  addIgnore,
  hasIgnore,
  removeIgnore,
  clearIgnores,
  loadCleanup,
  addCleanup,
  cleanupSummary,
  clearCleanup,
  DEFAULT_SETTINGS
};
