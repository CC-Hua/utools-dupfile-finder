const fs = require("node:fs");
const fsp = fs.promises;
const crypto = require("node:crypto");

const SAMPLE_CHUNK = 64 * 1024;

/**
 * 抽样哈希：用于在完整哈希之前快速排除体积相同但内容不同的文件
 * 取头部、中部、尾部各 64KB 参与计算
 */
async function sampleHash(filePath, size) {
  const fh = await fsp.open(filePath, "r");
  try {
    const readAt = async (position) => {
      const buf = Buffer.allocUnsafe(SAMPLE_CHUNK);
      const { bytesRead } = await fh.read(buf, 0, SAMPLE_CHUNK, position);
      return buf.subarray(0, bytesRead);
    };
    const parts = [];
    parts.push(await readAt(0));
    if (size > SAMPLE_CHUNK * 2) {
      parts.push(await readAt(Math.max(0, Math.floor(size / 2) - Math.floor(SAMPLE_CHUNK / 2))));
    }
    if (size > SAMPLE_CHUNK) {
      parts.push(await readAt(Math.max(0, size - SAMPLE_CHUNK)));
    }
    const hash = crypto.createHash("sha1");
    hash.update(String(size));
    for (const part of parts) hash.update(part);
    return hash.digest("hex");
  } finally {
    await fh.close();
  }
}

/**
 * 完整内容哈希（sha256，流式读取）
 */
function fullHash(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    let settled = false;
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    stream.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(hash.digest("hex"));
    });
  });
}

/**
 * 简单并发控制
 */
function createLimiter(limit) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= limit) return;
    const job = queue.shift();
    if (!job) return;
    active++;
    Promise.resolve()
      .then(job.fn)
      .then((value) => job.resolve(value), (err) => job.reject(err))
      .finally(() => {
        active--;
        next();
      });
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
}

module.exports = { sampleHash, fullHash, createLimiter };
