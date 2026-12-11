const fs = require("node:fs");
const fsp = fs.promises;
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const store = require("./store");

/**
 * 指纹原理（v2）：
 * 每帧先缩放成 32x32 灰度全图，在 JS 里去掉四周的黑边/纯色边得到内容框，
 * 再把内容框重采样成 16x16，并做亮度/对比度归一化（均值 128、标准差 64）。
 * 比对用平均绝对差（MAD），比 dHash 稳得多：相邻像素比较在画面平滑处会被压缩噪声翻转，
 * 实测同一部片的转码副本 dHash 只有 0.94，本方案能到 0.99 以上。
 * 黑边检测 + 内容框重采样让加黑边、改宽高比的副本也能对上。
 */

const FINGERPRINT_VERSION = 2;

const RAW = 32; // 抽帧原始尺寸（全图，含黑边）
const RAW_BYTES = RAW * RAW;
const DESC = 16; // 描述子尺寸
const DESC_BYTES = DESC * DESC;
// 逐帧最佳匹配的帧容差（MAD，0~1）。实测同源 <0.03，无关 >0.22
const FRAME_TOL = 0.1;

// 抽帧位置（占时长的比例），覆盖全片且避开首尾黑场
const SAMPLE_POSITIONS = [0.1, 0.25, 0.4, 0.55, 0.7, 0.85];
// 时长过短的视频降低抽帧数量
const SHORT_POSITIONS = [0.3, 0.7];
// 不同检测强度下的抽帧位置：外接机械盘上每帧约 0.1~0.3s，帧数直接决定扫描时长
const POSITION_SETS = {
  2: [0.15, 0.75],
  3: [0.12, 0.45, 0.8],
  4: [0.1, 0.35, 0.6, 0.85],
  6: SAMPLE_POSITIONS
};

function positionsFor(duration, count) {
  const wanted = Number(count) || 3;
  if (duration < 4) return SHORT_POSITIONS;
  return POSITION_SETS[wanted] || POSITION_SETS[3];
}

let tempCounter = 0;
let resolvedTempDir = "";


/**
 * 抽帧用的临时目录。
 * 直接用插件本地数据目录下的 tmp（该目录确定可写），不再依赖 utools.getPluginTempPath()，
 * 避免开发模式下该 API 建目录失败导致抽帧中断。
 */
function tempDir() {
  if (resolvedTempDir) return resolvedTempDir;
  const candidates = [path.join(store.dataDir(), "tmp"), path.join(os.tmpdir(), "utools-video-dedup-tmp")];
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      resolvedTempDir = dir;
      return dir;
    } catch {
      /* 尝试下一个候选目录 */
    }
  }
  resolvedTempDir = os.tmpdir();
  return resolvedTempDir;
}

function tempFilePath(suffix) {
  tempCounter++;
  return path.join(tempDir(), `vd_${process.pid}_${tempCounter}${suffix}`);
}

function parseDuration(text) {
  const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text || "");
  if (!match) return 0;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) return 0;
  return hours * 3600 + minutes * 60 + seconds;
}

/**
 * 从 ffmpeg 的元信息日志中解析时长与分辨率
 */
function parseMeta(text) {
  const meta = { duration: parseDuration(text), width: 0, height: 0 };
  const lines = String(text || "").split(/\r?\n/);
  for (const line of lines) {
    if (line.indexOf("Video:") < 0) continue;
    const match = /(\d{2,5})x(\d{2,5})/.exec(line);
    if (match) {
      meta.width = Number(match[1]);
      meta.height = Number(match[2]);
      break;
    }
  }
  return meta;
}

/**
 * 读取视频元信息（时长、分辨率）。
 * 只读取容器头部（不给输出文件，FFmpeg 解析完头部即退出），
 * 不会像 `-f null -` 那样把整个文件读一遍——外接机械盘上这是几十秒级的差别。
 */
async function probeMeta(filePath) {
  let log = "";
  try {
    await utools.runFFmpeg(["-hide_banner", "-i", filePath], {
      onLog: (text) => {
        log += text;
      }
    });
  } catch {
    /* 没有输出文件时 FFmpeg 会返回非 0，日志里已经带上了时长与分辨率 */
  }
  return log ? parseMeta(log) : { duration: 0, width: 0, height: 0 };
}

/**
 * 直接从 MP4/MOV 容器头尾读取时长，不启动 FFmpeg（外接盘上单个文件约 2~5ms）。
 * 解析不到时返回 0，调用方再退回 FFmpeg 探测。
 */
function readMp4Duration(filePath) {
  let fd = -1;
  try {
    fd = fs.openSync(filePath, "r");
    const size = fs.fstatSync(fd).size;
    if (size < 16) return 0;
    const headLen = Math.min(size, 512 * 1024);
    const head = Buffer.allocUnsafe(headLen);
    fs.readSync(fd, head, 0, headLen, 0);
    if (head.toString("latin1", 4, 8) !== "ftyp") return 0;

    let moov = findBox(head, "moov");
    if (!moov) {
      // moov 常常在文件尾部（非 faststart）。从 128KB 起逐级放大，
      // 绝大多数文件第一轮就能读到 mvhd，避免每次都啃 8MB 尾巴（机械盘上差 30ms）
      for (const kb of [128, 512, 2048, 8192]) {
        const tailLen = Math.min(size, kb * 1024);
        const tail = Buffer.allocUnsafe(tailLen);
        fs.readSync(fd, tail, 0, tailLen, size - tailLen);
        moov = scanBox(tail, "moov");
        // moov 的头部（含 mvhd）在片段起始处，扫到了就不必再放大
        if (moov && findBox(moov.body, "mvhd")) break;
        moov = null;
        if (tailLen >= size) break;
      }
    }
    if (!moov) return 0;
    const mvhd = findBox(moov.body, "mvhd");
    if (!mvhd) return 0;
    const b = mvhd.body;
    if (b.length < 20) return 0;
    const version = b[0];
    let timescale;
    let duration;
    if (version === 1) {
      if (b.length < 32) return 0;
      timescale = b.readUInt32BE(20);
      duration = Number(b.readBigUInt64BE(24));
    } else {
      timescale = b.readUInt32BE(12);
      duration = b.readUInt32BE(16);
    }
    if (!timescale || !duration || duration === 0xffffffff) return 0;
    const seconds = duration / timescale;
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  } catch {
    return 0;
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        /* 忽略关闭失败 */
      }
    }
  }
}

/**
 * 在 buf 里找指定类型的 box，返回 { body }（body 已裁剪到该 box 内部）
 */
function findBox(buf, type) {
  let offset = 0;
  while (offset + 8 <= buf.length) {
    let boxSize = buf.readUInt32BE(offset);
    const boxType = buf.toString("latin1", offset + 4, offset + 8);
    let headerSize = 8;
    if (boxSize === 1) {
      if (offset + 16 > buf.length) return null;
      boxSize = Number(buf.readBigUInt64BE(offset + 8));
      headerSize = 16;
    } else if (boxSize === 0) {
      boxSize = buf.length - offset;
    }
    if (boxSize < headerSize) return null;
    const bodyStart = offset + headerSize;
    const bodyEnd = Math.min(buf.length, offset + boxSize);
    if (boxType === type) return { body: buf.subarray(bodyStart, bodyEnd) };
    offset += boxSize;
  }
  return null;
}

/**
 * 在 buf 中按类型扫描 box（不要求 box 从 buf 开头对齐，用于读取文件尾部片段）
 */
function scanBox(buf, type) {
  const target = Buffer.from(type, "latin1");
  let from = 0;
  while (from < buf.length - 4) {
    const at = buf.indexOf(target, from);
    if (at < 4) {
      if (at < 0) return null;
      from = at + 4;
      continue;
    }
    const bodyStart = at + 4;
    let declared = buf.readUInt32BE(at - 4);
    if (declared === 1) {
      // 64 位长度的 box，长度字段在后再 8 字节
      if (bodyStart + 8 > buf.length) return null;
      const end = Math.min(buf.length, bodyStart + 8 + Number(buf.readBigUInt64BE(bodyStart)));
      return { body: buf.subarray(bodyStart + 8, end) };
    }
    if (declared >= 8 || declared === 0) {
      const end = declared > 0 ? Math.min(buf.length, at - 4 + declared) : buf.length;
      return { body: buf.subarray(bodyStart, end) };
    }
    from = at + 4;
  }
  return null;
}

/**
 * 读取视频时长（秒）
 */
async function probeDuration(filePath) {
  const meta = await probeMeta(filePath);
  return meta.duration;
}

async function extractFrameRaw(filePath, timeSeconds) {
  const out = tempFilePath(".raw");
  try {
    await utools.runFFmpeg([
      "-hide_banner", "-loglevel", "error",
      "-ss", Math.max(0, timeSeconds).toFixed(3),
      "-i", filePath,
      "-frames:v", "1",
      "-vf", `scale=${RAW}:${RAW}:flags=area,format=gray`,
      "-f", "rawvideo",
      "-pix_fmt", "gray",
      "-y", out
    ]);
    const buf = await fsp.readFile(out);
    if (buf.length < RAW_BYTES) return null;
    return Buffer.from(buf.subarray(0, RAW_BYTES));
  } catch {
    return null;
  } finally {
    fsp.unlink(out).catch(() => {});
  }
}

const FLAT_EDGE = 6; // 边缘行/列的灰度极差小于它，视为黑边或纯色边
const MAX_TRIM = Math.floor(RAW * 0.3);

function rowSpread(raw, y) {
  let min = 255;
  let max = 0;
  const base = y * RAW;
  for (let x = 0; x < RAW; x++) {
    const v = raw[base + x];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return max - min;
}

function colSpread(raw, x) {
  let min = 255;
  let max = 0;
  for (let y = 0; y < RAW; y++) {
    const v = raw[y * RAW + x];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return max - min;
}

/**
 * 32x32 灰度全图 → 16x16 归一化描述子（256 字节）
 */
function describe(raw) {
  let top = 0;
  let bottom = RAW - 1;
  let left = 0;
  let right = RAW - 1;
  while (top < MAX_TRIM && rowSpread(raw, top) <= FLAT_EDGE) top++;
  while (RAW - 1 - bottom < MAX_TRIM && rowSpread(raw, bottom) <= FLAT_EDGE) bottom--;
  while (left < MAX_TRIM && colSpread(raw, left) <= FLAT_EDGE) left++;
  while (RAW - 1 - right < MAX_TRIM && colSpread(raw, right) <= FLAT_EDGE) right--;
  if (bottom - top < 6 || right - left < 6) {
    top = 0;
    bottom = RAW - 1;
    left = 0;
    right = RAW - 1;
  }

  const w = right - left + 1;
  const h = bottom - top + 1;
  const box = Buffer.allocUnsafe(DESC_BYTES);
  for (let oy = 0; oy < DESC; oy++) {
    const y0 = top + Math.floor((oy * h) / DESC);
    const y1 = Math.min(bottom + 1, Math.max(y0 + 1, top + Math.floor(((oy + 1) * h) / DESC)));
    for (let ox = 0; ox < DESC; ox++) {
      const x0 = left + Math.floor((ox * w) / DESC);
      const x1 = Math.min(right + 1, Math.max(x0 + 1, left + Math.floor(((ox + 1) * w) / DESC)));
      let sum = 0;
      let n = 0;
      for (let y = y0; y < y1; y++) {
        const base = y * RAW;
        for (let x = x0; x < x1; x++) {
          sum += raw[base + x];
          n++;
        }
      }
      box[oy * DESC + ox] = n ? sum / n : 0;
    }
  }

  // 亮度 / 对比度归一化：调过亮度、压过对比的副本也能对上
  let sum = 0;
  for (let i = 0; i < box.length; i++) sum += box[i];
  const mean = sum / box.length;
  let variance = 0;
  for (let i = 0; i < box.length; i++) variance += (box[i] - mean) * (box[i] - mean);
  const std = Math.sqrt(variance / box.length) || 1;
  for (let i = 0; i < box.length; i++) {
    const z = 128 + ((box[i] - mean) / std) * 64;
    box[i] = z < 0 ? 0 : z > 255 ? 255 : Math.round(z);
  }
  return box;
}

/**
 * 生成视频指纹：{ duration, width, height, frames: [base64, ...] }
 */
async function buildFingerprint(filePath, durationInput, options) {
  const opts = options || {};
  let duration = Number(durationInput) || 0;
  let width = opts.width || 0;
  let height = opts.height || 0;
  if (!duration || !width || !height) {
    const meta = await probeMeta(filePath);
    if (!duration) duration = meta.duration;
    if (!width) width = meta.width;
    if (!height) height = meta.height;
  }
  if (!duration || !Number.isFinite(duration)) {
    return { duration: 0, width, height, frames: [], error: "无法读取视频时长" };
  }
  const positions = positionsFor(duration, opts.frames);
  const frames = [];
  for (const pos of positions) {
    if (opts.isCancelled && opts.isCancelled()) break;
    const raw = await extractFrameRaw(filePath, duration * pos);
    if (!raw) continue;
    frames.push(describe(raw).toString("base64"));
  }
  if (frames.length === 0) {
    return { duration, width, height, frames: [], error: "抽帧失败" };
  }
  return { duration, width, height, frames };
}

/**
 * 按指定时间点（秒）抽帧生成描述子。用于"弱命中"配对的二次精细对齐：
 * 发现两片内容有部分帧对得上时，按估出来的时间偏移去对方片子里重新取帧再比一次，
 * 这样片头/片尾被剪掉的副本也能认出来。
 */
async function buildFramesAt(filePath, times) {
  const frames = [];
  for (const time of times) {
    const raw = await extractFrameRaw(filePath, Math.max(0, time));
    if (raw) frames.push(describe(raw).toString("base64"));
  }
  return frames;
}

function toBuffers(encodedFrames) {
  return (encodedFrames || []).map((item) => Buffer.from(item, "base64"));
}

function frameDistance(a, b) {
  let diff = 0;
  for (let i = 0; i < DESC_BYTES; i++) diff += Math.abs(a[i] - b[i]);
  return diff / DESC_BYTES / 255;
}

/**
 * 4x4 缩略描述子，用于成对比较前的廉价预筛（16 字节，比全量快 16 倍）
 */
function miniOf(desc) {
  const mini = Buffer.allocUnsafe(16);
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      let sum = 0;
      for (let dy = 0; dy < 4; dy++) {
        const base = (y * 4 + dy) * DESC + x * 4;
        for (let dx = 0; dx < 4; dx++) sum += desc[base + dx];
      }
      mini[y * 4 + x] = sum / 16;
    }
  }
  return mini;
}

function miniDistance(a, b) {
  let diff = 0;
  for (let i = 0; i < 16; i++) diff += Math.abs(a[i] - b[i]);
  return diff / 16 / 255;
}

function lisLength(values) {
  const tails = [];
  for (const v of values) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < v) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = v;
  }
  return tails.length;
}

/**
 * 比较两组帧描述子（Buffer 数组）
 * 逐帧在对方全部帧里找最接近的一帧（不限制位置），再用最长递增子序列校验时间顺序，
 * 这样片头/片尾被剪掉、或采样网格错位的副本也能命中。
 */
function compareFrames(framesA, framesB) {
  const na = framesA.length;
  const nb = framesB.length;
  if (!na || !nb) return { similarity: 0, matched: 0, frames: 0, monotonic: 0, avgHit: 1 };

  const miniA = framesA.map(miniOf);
  const miniB = framesB.map(miniOf);

  let sum = 0;
  let hits = 0;
  let hitSum = 0;
  const hitIndexes = [];
  let bestHit = { i: -1, j: -1, d: 1 };
  for (let i = 0; i < na; i++) {
    let best = 1;
    let bestJ = -1;
    for (let j = 0; j < nb; j++) {
      if (miniDistance(miniA[i], miniB[j]) > 0.35) continue;
      const d = frameDistance(framesA[i], framesB[j]);
      if (d < best) {
        best = d;
        bestJ = j;
        if (d < 0.01) break;
      }
    }
    if (bestJ >= 0 && best < bestHit.d) bestHit = { i, j: bestJ, d: best };
    sum += Math.min(best, 0.5);
    if (best <= FRAME_TOL) {
      hits++;
      hitSum += best;
      hitIndexes.push(bestJ);
    }
  }
  const count = na;
  return {
    similarity: 1 - sum / count,
    matched: hits,
    frames: count,
    monotonic: lisLength(hitIndexes),
    avgHit: hits ? hitSum / hits : 1,
    best: bestHit
  };
}

/**
 * 抽取一张缩略图，返回文件绝对路径（带本地缓存）
 * @param {string} filePath 视频路径
 * @param {number} duration 时长（秒）
 * @param {number} size 文件大小，用于缓存键
 * @param {number} mtime 修改时间，用于缓存键
 */
async function makeThumb(filePath, duration, size, mtime) {
  const dir = path.join(store.dataDir(), "thumbs");
  try {
    await fsp.mkdir(dir, { recursive: true });
  } catch {
    return "";
  }
  const key = crypto
    .createHash("sha1")
    .update(`${filePath}|${size}|${mtime}`)
    .digest("hex")
    .slice(0, 24);
  const out = path.join(dir, `${key}.jpg`);
  try {
    const st = await fsp.stat(out);
    if (st.size > 0) return out;
  } catch {
    /* 无缓存，继续生成 */
  }
  const seek = duration && Number.isFinite(duration) ? Math.max(0, duration * 0.15) : 0;
  try {
    await utools.runFFmpeg([
      "-hide_banner", "-loglevel", "error",
      "-ss", seek.toFixed(3),
      "-i", filePath,
      "-frames:v", "1",
      "-vf", "scale=320:-2:flags=bilinear",
      "-q:v", "5",
      "-y", out
    ]);
    const st = await fsp.stat(out);
    if (st.size > 0) return out;
  } catch {
    /* 生成失败 */
  }
  return "";
}

module.exports = {
  probeMeta,
  probeDuration,
  readMp4Duration,
  parseMeta,
  buildFingerprint,
  buildFramesAt,
  toBuffers,
  compareFrames,
  frameDistance,
  makeThumb,
  positionsFor,
  FINGERPRINT_VERSION,
  FRAME_TOL,
  SAMPLE_POSITIONS,
  POSITION_SETS
};
