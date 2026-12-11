const scanner = require("./scanner");
const hasher = require("./hasher");
const fingerprint = require("./fingerprint");
const namematch = require("./namematch");
const store = require("./store");

const FFMPEG_CONCURRENCY = 6;
const MATCH_FRAME_RATIO = 0.6;
// 相似比对允许的时长差：相对 12%，且不少于 4 秒
const DURATION_WINDOW_RATIO = 0.12;
const DURATION_WINDOW_MIN = 4;

function durationWindow(duration) {
  return Math.max(DURATION_WINDOW_MIN, duration * DURATION_WINDOW_RATIO);
}

/**
 * 缓存里的指纹可能来自不同的抽帧强度或旧版描述子，帧数/版本不一致就重新抽，避免判定标准漂移
 */
function cacheableFp(cached, frameCount) {
  if (!cached || !Array.isArray(cached.fp) || cached.fp.length === 0) return null;
  if (cached.fpV !== fingerprint.FINGERPRINT_VERSION) return null;
  const want = cached.fpN || 0;
  if (want && want !== frameCount) return null;
  if (!want && cached.fp.length !== frameCount) return null;
  return cached.fp;
}

/**
 * 快速探测时长：优先用缓存，其次自己解析 MP4 容器头尾（约 2~5ms），最后才启动 FFmpeg
 */
async function probeDurations(task, reps, cache) {
  const limiter = hasher.createLimiter(FFMPEG_CONCURRENCY);
  let done = 0;
  const total = reps.length;
  await Promise.all(
    reps.map((entry) =>
      limiter(async () => {
        if (task.cancelled) return;
        const cached = store.getEntry(cache, entry);
        if (cached && cached.dur) {
          entry.dur = cached.dur;
        } else {
          const quick = fingerprint.readMp4Duration(entry.path);
          if (quick) {
            entry.dur = quick;
          } else {
            const meta = await fingerprint.probeMeta(entry.path);
            entry.dur = meta.duration || 0;
          }
          if (entry.dur) store.putEntry(cache, entry, { dur: entry.dur });
        }
        done++;
        task.progress = 0.4 + 0.1 * (done / Math.max(1, total));
        task.detail = `读取视频时长 ${done}/${total}`;
      })
    )
  );
}

/**
 * 只保留"至少有一个时长相近同伴"的文件，其余不可能成相似组，直接跳过抽帧
 */
function pickCandidates(reps) {
  const known = reps.filter((entry) => entry.dur > 0).sort((a, b) => a.dur - b.dur);
  const unknown = reps.filter((entry) => !entry.dur);
  const picked = new Set();
  for (let i = 0; i < known.length; i++) {
    const a = known[i];
    const window = durationWindow(a.dur);
    for (let j = i + 1; j < known.length; j++) {
      const b = known[j];
      if (b.dur - a.dur > window) break;
      picked.add(a);
      picked.add(b);
    }
  }
  // 时长读不出来的（非 MP4 / 容器损坏）无法预筛，只能老实抽帧比对
  if (unknown.length > 1) {
    for (const entry of unknown) picked.add(entry);
  }
  return Array.from(picked);
}

function createTask(id) {
  return {
    id,
    createdAt: Date.now(),
    phase: "idle",
    phaseLabel: "",
    detail: "",
    progress: 0,
    scannedFiles: 0,
    scannedDirs: 0,
    totalFiles: 0,
    processed: 0,
    totalProcess: 0,
    cancelled: false,
    done: false,
    error: "",
    similarSkipped: 0,
    nameMatched: 0,
    result: null,
    _files: null,
    _groups: null
  };
}

function emptyResult(roots, startedAt) {
  return {
    startedAt,
    finishedAt: Date.now(),
    roots,
    filesCount: 0,
    totalBytes: 0,
    groups: [],
    issues: [],
    stats: {
      exactGroups: 0,
      similarGroups: 0,
      redundantFiles: 0,
      exactBytes: 0,
      similarBytes: 0,
      reclaimBytes: 0,
      skipped: 0
    }
  };
}

function sizeOf(list) {
  return list.reduce((sum, item) => sum + (item.size || 0), 0);
}

function pickKeepExact(group) {
  // 完全相同的文件：保留修改时间最早的那份作为"原始文件"
  return group.reduce((best, cur) => (cur.mtime < best.mtime ? cur : best), group[0]);
}

function pickKeepSimilar(group) {
  // 内容相近：优先保留分辨率更高（画质更好）的那份，其次体积更大、时间更新
  return group.reduce((best, cur) => {
    const areaCur = (cur.w || 0) * (cur.h || 0);
    const areaBest = (best.w || 0) * (best.h || 0);
    if (areaCur > areaBest * 1.05) return cur;
    if (areaBest > areaCur * 1.05) return best;
    if (cur.size > best.size) return cur;
    if (cur.size === best.size && cur.mtime > best.mtime) return cur;
    return best;
  }, group[0]);
}

function toMember(entry) {
  return {
    path: entry.path,
    name: entry.name,
    dir: entry.dir,
    size: entry.size,
    mtime: entry.mtime,
    duration: entry.dur || 0,
    width: entry.w || 0,
    height: entry.h || 0,
    dups: entry.dups || []
  };
}

async function exactStage(task, files, cache) {
  const bySize = new Map();
  for (const file of files) {
    const arr = bySize.get(file.size);
    if (arr) arr.push(file);
    else bySize.set(file.size, [file]);
  }
  const candidates = [];
  for (const arr of bySize.values()) {
    if (arr.length > 1) candidates.push(...arr);
  }
  if (candidates.length === 0) {
    task.progress = 0.4;
    return [];
  }

  const limiter = hasher.createLimiter(4);
  let processed = 0;
  const total = candidates.length;

  // 阶段一：抽样哈希（快速排除体积相同但内容不同的文件）
  await Promise.all(
    candidates.map((file) =>
      limiter(async () => {
        if (task.cancelled) return;
        const cached = store.getEntry(cache, file);
        if (cached && cached.sample) {
          file.sample = cached.sample;
        } else {
          try {
            file.sample = await hasher.sampleHash(file.path, file.size);
            store.putEntry(cache, file, { sample: file.sample });
          } catch {
            file.sample = null;
          }
        }
        processed++;
        task.processed = processed;
        task.totalProcess = total;
        task.progress = 0.08 + 0.12 * (processed / total);
        task.detail = `抽样比对 ${processed}/${total}`;
      })
    )
  );
  if (task.cancelled) return [];

  const bySample = new Map();
  for (const file of candidates) {
    if (!file.sample) continue;
    const arr = bySample.get(file.sample);
    if (arr) arr.push(file);
    else bySample.set(file.sample, [file]);
  }
  const fullCandidates = [];
  for (const arr of bySample.values()) {
    if (arr.length > 1) fullCandidates.push(...arr);
  }
  if (fullCandidates.length === 0) {
    task.progress = 0.4;
    return [];
  }

  // 阶段二：完整内容哈希（确认完全相同的文件）
  processed = 0;
  const fullTotal = fullCandidates.length;
  await Promise.all(
    fullCandidates.map((file) =>
      limiter(async () => {
        if (task.cancelled) return;
        const cached = store.getEntry(cache, file);
        if (cached && cached.full) {
          file.full = cached.full;
        } else {
          try {
            file.full = await hasher.fullHash(file.path);
            store.putEntry(cache, file, { full: file.full });
          } catch {
            file.full = null;
          }
        }
        processed++;
        task.processed = processed;
        task.totalProcess = fullTotal;
        task.progress = 0.2 + 0.2 * (processed / fullTotal);
        task.detail = `内容哈希 ${processed}/${fullTotal}`;
      })
    )
  );
  if (task.cancelled) return [];

  const byFull = new Map();
  for (const file of fullCandidates) {
    if (!file.full) continue;
    const arr = byFull.get(file.full);
    if (arr) arr.push(file);
    else byFull.set(file.full, [file]);
  }
  const groups = [];
  for (const arr of byFull.values()) {
    if (arr.length > 1) groups.push(arr);
  }
  task.progress = 0.4;
  return groups;
}

/**
 * 弱命中配对的二次对齐：用最好的一对帧估出时间偏移，再按偏移到对方片子里重新取帧比一次。
 * 片头被剪掉一段（视频站片头、不同发布版本）的副本靠这一步才能认出来。
 */
async function alignPair(pair, frameCount, threshold) {
  const a = pair.a;
  const b = pair.b;
  const posA = fingerprint.positionsFor(a.dur, frameCount);
  const posB = fingerprint.positionsFor(b.dur, frameCount);
  const need = Math.max(2, Math.ceil(frameCount * MATCH_FRAME_RATIO));
  const framesA = fingerprint.toBuffers(a.fp);
  const timesA = posA.map((p) => p * a.dur);

  // 候选时间偏移：最常见的是"时长差 = 掐掉的片头"，其次是帧命中估出的偏移
  const diff = b.dur - a.dur;
  const guesses = [];
  if (Math.abs(diff) > 1) guesses.push(diff);
  const best = pair.cmp.best;
  if (best && best.i >= 0 && best.j >= 0) {
    const tA = posA[Math.min(posA.length - 1, best.i)] * a.dur;
    const tB = posB[Math.min(posB.length - 1, best.j)] * b.dur;
    guesses.push(tB - tA);
  }
  if (Math.abs(diff) > 1) guesses.push(-diff);
  guesses.push(0);
  const unique = [];
  for (const value of guesses) {
    if (!unique.some((item) => Math.abs(item - value) < 2)) unique.push(value);
  }

  for (const delta of unique) {
    const times = timesA.map((t) => t + delta);
    const valid = times.filter((t) => t > 0.05 && t < b.dur - 0.05);
    if (valid.length < need) continue;
    const frames = await fingerprint.buildFramesAt(b.path, valid);
    if (frames.length < need) continue;
    const cmp = fingerprint.compareFrames(framesA, fingerprint.toBuffers(frames));
    const need2 = Math.max(2, Math.ceil(cmp.frames * MATCH_FRAME_RATIO));
    if (cmp.matched >= need2 && cmp.monotonic >= need2 && cmp.similarity >= threshold) {
      return { a, b, sim: cmp.similarity };
    }
  }
  return null;
}

async function refineWeakPairs(task, weakList, frameCount, threshold) {
  const limit = 400;
  const list = weakList.slice(0, limit);
  if (!list.length) return [];
  const limiter = hasher.createLimiter(3);
  const confirmed = [];
  let done = 0;
  task.phaseLabel = "二次精确对齐";
  await Promise.all(
    list.map((pair) =>
      limiter(async () => {
        if (task.cancelled) return;
        const hit = await alignPair(pair, frameCount, threshold).catch(() => null);
        if (hit) confirmed.push(hit);
        done++;
        task.detail = `二次精确对齐 ${done}/${list.length}`;
      })
    )
  );
  return confirmed;
}

async function similarStage(task, files, exactGroups, cache, options) {
  const covered = new Set();
  const reps = [];
  for (const group of exactGroups) {
    for (const file of group) covered.add(file.path);
    const rep = group.reduce((best, cur) => (cur.size > best.size ? cur : best), group[0]);
    reps.push(rep);
  }
  for (const file of files) {
    if (!covered.has(file.path)) reps.push(file);
  }
  if (reps.length < 2) return [];

  // 第一步是零成本的：先按文件名相似度圈定候选（同片源转码通常只差分辨率/副本标记），
  // 只给这些文件读时长与抽帧。实测 21508 个视频里只剩约 18% 需要进入后续流程。
  let scope = reps;
  let namePairs = null;
  const gramByPath = new Map();
  if (options.similarScope !== "all") {
    task.phaseLabel = "按文件名圈定候选";
    const found = namematch.findPairs(reps, options.nameThreshold || namematch.DEFAULT_THRESHOLD);
    namePairs = found.pairs;
    scope = reps.filter((entry) => found.involved.has(entry.path));
    for (const entry of scope) {
      const norm = namematch.normalize(entry.name);
      if (norm) gramByPath.set(entry.path, namematch.bigrams(norm));
    }
    task.nameMatched = scope.length;
    if (scope.length < 2) {
      task.similarSkipped = reps.length;
      return [];
    }
  }

  // 文件名几乎相同的两个文件（同片不同版本），若时长差明显，多半是掐头/补片头，
  // 直接把"时长差"当成偏移量去二次对齐——不依赖偶然的帧命中
  const nameDice = (x, y) => {
    const gx = gramByPath.get(x.path);
    const gy = gramByPath.get(y.path);
    return gx && gy ? namematch.dice(gx, gy) : 0;
  };

  task.phaseLabel = "读取视频时长";
  await probeDurations(task, scope, cache);
  if (task.cancelled) return [];

  // 第二步才用时长过滤：相似比对必须对齐时间轴，时长差超过 12%（最少 4 秒）本来就比不了
  const candidates = pickCandidates(scope);
  task.similarSkipped = reps.length - candidates.length;
  if (candidates.length < 2) return [];

  const limiter = hasher.createLimiter(FFMPEG_CONCURRENCY);
  const frameCount = Number(options.similarFrames) || 3;
  let processed = 0;
  const total = candidates.length;
  const startP = 0.55;
  const endP = 0.95;

  await Promise.all(
    candidates.map((entry) =>
      limiter(async () => {
        if (task.cancelled) return;
        const cached = store.getEntry(cache, entry);
        let duration = cached && cached.dur ? cached.dur : 0;
        const cachedWidth = cached && cached.w ? cached.w : 0;
        const cachedHeight = cached && cached.h ? cached.h : 0;
        const cachedFp = cacheableFp(cached, frameCount);
        if (cachedFp) {
          entry.dur = duration;
          entry.w = cachedWidth;
          entry.h = cachedHeight;
          entry.fp = cachedFp;
        } else {
          const res = await fingerprint.buildFingerprint(entry.path, duration, {
            width: cachedWidth,
            height: cachedHeight,
            frames: frameCount,
            isCancelled: () => task.cancelled
          });
          if (res.frames && res.frames.length) {
            entry.dur = res.duration;
            entry.w = res.width || 0;
            entry.h = res.height || 0;
            entry.fp = res.frames;
            store.putEntry(cache, entry, {
              dur: res.duration,
              w: res.width || 0,
              h: res.height || 0,
              fp: res.frames,
              fpN: res.frames.length,
              fpV: fingerprint.FINGERPRINT_VERSION
            });
          } else {
            entry.dur = res.duration || 0;
            entry.fp = null;
            entry.fpError = res.error || "抽帧失败";
          }
        }
        processed++;
        task.processed = processed;
        task.totalProcess = total;
        task.progress = startP + (endP - startP) * (processed / total);
        task.detail = `生成视频指纹 ${processed}/${total}` +
          (task.similarSkipped ? ` · 已跳过 ${task.similarSkipped} 个时长唯一的文件` : "");
      })
    )
  );
  if (task.cancelled) return [];

  const usable = reps
    .filter((entry) => entry.fp && entry.fp.length && entry.dur > 0)
    .map((entry) => ({ entry, dur: entry.dur, frames: fingerprint.toBuffers(entry.fp) }))
    .sort((a, b) => a.dur - b.dur);

  const threshold = Math.min(0.999, Math.max(0.5, Number(options.similarity) || 0.9));
  const pairs = [];
  const weak = [];

  for (let i = 0; i < usable.length; i++) {
    if (task.cancelled) break;
    const a = usable[i];
    const window = durationWindow(a.dur);
    for (let j = i + 1; j < usable.length; j++) {
      const b = usable[j];
      if (b.dur - a.dur > window) break;
      const cmp = fingerprint.compareFrames(a.frames, b.frames);
      // 命中帧数要够，且命中帧在时间轴上必须单调递增（防止"同一段素材出现两次"这种偶然命中）
      const needMatched = Math.max(2, Math.ceil(cmp.frames * MATCH_FRAME_RATIO));
      if (cmp.matched >= needMatched && cmp.monotonic >= needMatched && cmp.similarity >= threshold) {
        pairs.push({ a: a.entry, b: b.entry, sim: cmp.similarity });
      } else if (
        (cmp.matched >= 1 && cmp.avgHit <= 0.15) ||
        (Math.abs(b.dur - a.dur) >= 2.5 && nameDice(a.entry, b.entry) >= 0.8)
      ) {
        // 有帧对得上但整体错位，或"名字几乎相同、时长却差几秒"：
        // 多半是片头被剪/补过，交给二次对齐确认
        weak.push({ a: a.entry, b: b.entry, cmp });
      }
    }
    task.progress = endP + 0.02 * ((i + 1) / Math.max(1, usable.length));
    task.detail = `相似度比对 ${i + 1}/${usable.length}`;
  }
  if (task.cancelled) return [];

  if (weak.length) {
    const extra = await refineWeakPairs(task, weak, frameCount, threshold);
    if (extra.length) {
      pairs.push(...extra);
      task.realigned = extra.length;
    }
  }
  if (task.cancelled || pairs.length === 0) return [];

  // 并查集聚类
  const parent = new Map();
  const find = (key) => {
    let cur = key;
    while (parent.get(cur) !== cur) {
      parent.set(cur, parent.get(parent.get(cur)));
      cur = parent.get(cur);
    }
    return cur;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const pair of pairs) {
    if (!parent.has(pair.a.path)) parent.set(pair.a.path, pair.a.path);
    if (!parent.has(pair.b.path)) parent.set(pair.b.path, pair.b.path);
    union(pair.a.path, pair.b.path);
  }

  const entryByPath = new Map();
  for (const pair of pairs) {
    entryByPath.set(pair.a.path, pair.a);
    entryByPath.set(pair.b.path, pair.b);
  }
  const simByPath = new Map();
  for (const pair of pairs) {
    const list = simByPath.get(pair.a.path) || [];
    list.push(pair.sim);
    simByPath.set(pair.a.path, list);
    const list2 = simByPath.get(pair.b.path) || [];
    list2.push(pair.sim);
    simByPath.set(pair.b.path, list2);
  }

  const buckets = new Map();
  for (const key of entryByPath.keys()) {
    const root = find(key);
    const arr = buckets.get(root) || [];
    arr.push(key);
    buckets.set(root, arr);
  }

  const groups = [];
  for (const paths of buckets.values()) {
    if (paths.length < 2) continue;
    const members = paths.map((p) => entryByPath.get(p));
    const sims = paths.flatMap((p) => simByPath.get(p) || []);
    const score = sims.length ? sims.reduce((s, v) => s + v, 0) / sims.length : threshold;
    groups.push({ members, score });
  }
  return groups;
}

async function pipeline(task, options) {
  const roots = (options.paths || []).filter(Boolean);
  const minBytes = Math.max(0, Math.floor((Number(options.minSizeMB) || 0) * 1024 * 1024));
  const cache = store.loadCache();
  try {
    await scanAndCompare(task, options, roots, minBytes, cache);
  } finally {
    // 即使中途取消也保留已计算的哈希 / 指纹，下次扫描可直接复用
    try {
      store.saveCache(cache);
    } catch {
      /* 缓存写入失败不影响结果 */
    }
  }
}

async function scanAndCompare(task, options, roots, minBytes, cache) {
  const mode = options.mode === "files" ? "files" : "video";
  task.phase = "walk";
  task.phaseLabel = "遍历目录";
  task.progress = 0.01;
  const walkStart = Date.now();
  const maxBytes = Math.max(0, Math.floor((Number(options.maxSizeMB) || 0) * 1024 * 1024));
  const scanned = await scanner.collect(roots, {
    includeSubdirs: options.includeSubdirs !== false,
    minBytes,
    maxBytes,
    extensions: mode === "files" ? options.extensions || [] : Array.from(scanner.VIDEO_EXTS),
    includeDirs: options.includeDirs || [],
    excludeDirs: options.excludeDirs || [],
    excludeExtensions: options.excludeExtensions || [],
    excludeKeywords: options.excludeKeywords || [],
    modifiedWithinDays: options.modifiedWithinDays || 0,
    excludeHidden: options.excludeHidden !== false,
    maxFiles: options.maxFiles || 0,
    onTick: (tick) => {
      task.scannedFiles = tick.files;
      task.scannedDirs = tick.dirs;
      task.detail = `已发现 ${tick.files} 个文件`;
      task.progress = Math.min(0.07, 0.01 + tick.files / 4000);
    },
    isCancelled: () => task.cancelled
  });
  const files = scanned.files;
  const scanStats = scanned.stats || {};
  const issues = (scanned.issues || []).slice(0, 200);
  task.totalFiles = files.length;
  task.tWalk = Date.now() - walkStart;
  if (task.cancelled) return;
  if (files.length === 0) {
    task.result = emptyResult(roots, task.createdAt);
    task.result.stats.mode = mode;
    task.result.stats.emptyFiles = scanStats.emptyFiles || 0;
    task.result.stats.unreadableDirs = scanStats.unreadableDirs || 0;
    task.result.stats.unreadableFiles = scanStats.unreadableFiles || 0;
    task.result.stats.truncated = !!scanStats.truncated;
    task.result.issues = issues;
    task.phase = "done";
    task.phaseLabel = "扫描结束";
    task.progress = 1;
    task.detail = "未找到符合条件的文件";
    return;
  }

  task.phase = "exact";
  task.phaseLabel = mode === "files" ? "查找完全相同的文件" : "查找完全重复的视频";
  const exactStart = Date.now();
  const exactGroups = await exactStage(task, files, cache);
  task.tExact = Date.now() - exactStart;

  let similarGroups = [];
  if (!task.cancelled && mode === "video" && options.enableSimilar) {
    task.phase = "similar";
    task.phaseLabel = "查找内容相似的视频";
    const similarStart = Date.now();
    try {
      similarGroups = await similarStage(task, files, exactGroups, cache, options);
    } catch (err) {
      // 相似检测失败（例如 FFmpeg 不可用）时保留完全重复的结果，不整体失败
      task.warning = `内容相似检测未完成：${err && err.message ? err.message : String(err)}`;
      similarGroups = [];
    }
    task.tSimilar = Date.now() - similarStart;
  }
  if (task.cancelled) return;

  // 组装结果
  task.phase = "assemble";
  task.phaseLabel = "生成报告数据";
  task.progress = 0.98;

  const exactPathMap = new Map();
  for (const group of exactGroups) {
    for (const file of group) exactPathMap.set(file.path, group);
  }

  const groups = [];
  let index = 0;
  for (const group of exactGroups) {
    const keep = pickKeepExact(group);
    const total = sizeOf(group);
    // 完全重复的成员可能没有单独抽帧，时长与分辨率沿用组内已知值
    const knownDuration = group.reduce((max, file) => Math.max(max, file.dur || 0), 0);
    const knownSize = group.reduce(
      (best, file) => ((file.w || 0) * (file.h || 0) > best.w * best.h ? { w: file.w || 0, h: file.h || 0 } : best),
      { w: 0, h: 0 }
    );
    groups.push({
      id: `g${++index}`,
      kind: "exact",
      score: 1,
      keepPath: keep.path,
      wasted: total - keep.size,
      members: group.map((file) => {
        const member = toMember(file);
        if (!member.duration) member.duration = knownDuration;
        if (!member.width) {
          member.width = knownSize.w;
          member.height = knownSize.h;
        }
        return member;
      })
    });
  }
  for (const group of similarGroups) {
    const keep = pickKeepSimilar(group.members);
    const total = sizeOf(group.members);
    groups.push({
      id: `g${++index}`,
      kind: "similar",
      score: group.score,
      keepPath: keep.path,
      wasted: total - keep.size,
      members: group.members.map((file) => {
        const member = toMember(file);
        const dupGroup = exactPathMap.get(file.path);
        if (dupGroup) {
          member.dups = dupGroup.filter((item) => item.path !== file.path).map((item) => item.path);
        }
        return member;
      })
    });
  }

  groups.sort((a, b) => b.wasted - a.wasted);

  // 人工核对时标记"忽略"的分组不再展示（下次扫描同样过滤掉）
  let ignoredHidden = 0;
  try {
    const ignoredKeys = new Set(store.loadIgnores().map((item) => item.key));
    if (ignoredKeys.size) {
      const kept = groups.filter((group) => !ignoredKeys.has(store.groupKey(group.members.map((m) => m.path))));
      ignoredHidden = groups.length - kept.length;
      groups.length = 0;
      groups.push(...kept);
    }
  } catch {
    /* 忽略记录读取失败不影响本次结果 */
  }

  const stats = {
    mode,
    exactGroups: groups.filter((g) => g.kind === "exact").length,
    similarGroups: groups.filter((g) => g.kind === "similar").length,
    redundantFiles: groups.reduce((sum, g) => sum + g.members.length - 1, 0),
    exactBytes: groups.filter((g) => g.kind === "exact").reduce((s, g) => s + g.wasted, 0),
    similarBytes: groups.filter((g) => g.kind === "similar").reduce((s, g) => s + g.wasted, 0),
    reclaimBytes: groups.reduce((sum, g) => sum + g.wasted, 0),
    skipped: files.filter((f) => f.fpError).length,
    similarSkipped: task.similarSkipped || 0,
    nameMatched: task.nameMatched || 0,
    ignoredGroups: ignoredHidden,
    emptyFiles: scanStats.emptyFiles || 0,
    skippedByTime: scanStats.skippedByTime || 0,
    skippedByFilter: scanStats.skippedByFilter || 0,
    skippedBySize: scanStats.skippedBySize || 0,
    unreadableDirs: scanStats.unreadableDirs || 0,
    unreadableFiles: scanStats.unreadableFiles || 0,
    truncated: !!scanStats.truncated,
    elapsedMs: {
      walk: task.tWalk || 0,
      exact: task.tExact || 0,
      similar: task.tSimilar || 0
    }
  };

  task.result = {
    startedAt: task.createdAt,
    finishedAt: Date.now(),
    roots,
    filesCount: files.length,
    totalBytes: sizeOf(files),
    groups,
    stats,
    issues,
    warning: task.warning || ""
  };
  task.phase = "done";
  task.phaseLabel = "完成";
  task.progress = 1;
  task.detail =
    mode === "files"
      ? `完成：${stats.exactGroups} 组内容完全相同的文件`
      : `完成：${stats.exactGroups} 组完全重复，${stats.similarGroups} 组内容相似`;
}

async function run(task, options) {
  try {
    await pipeline(task, options || {});
  } catch (err) {
    task.error = err && err.message ? err.message : String(err);
    task.phase = "error";
    task.phaseLabel = "出错了";
  } finally {
    task.done = true;
  }
}

module.exports = { createTask, run, emptyResult };
