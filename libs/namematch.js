/**
 * 文件名相似度：用来在抽帧之前做一次零成本的候选筛选。
 * 转码/改码率的同一部片子，文件名通常只差分辨率、(1)、副本之类的标记，
 * 归一化之后做字符二元组 Dice 相似度即可有效分组。
 */

// 常见画质/编码/来源标记，视为噪声
const NOISE =
  /(\b4k\b|\b8k\b|\b1080p\b|\b720p\b|\b2160p\b|\b480p\b|\b60fps\b|\b30fps\b|\bhdr\b|\bx264\b|\bx265\b|\bh264\b|\bh265\b|\bhevc\b|\baac\b|no\s?wm|无水印|高清|原画|完整版|高清版)/gi;

function normalize(name) {
  let text = String(name || "").replace(/\.[a-z0-9]{2,5}$/i, "");
  // (1)  （2）  [3]  这类纯数字副本标记
  text = text.replace(/[（(【[]\s*\d+\s*[)）】\]]/g, " ");
  text = text.replace(/[-_\s]*(副本|拷贝|复制|copy|\(\d+\))/gi, " ");
  text = text.replace(NOISE, " ");
  text = text.replace(/[^\p{L}\p{N}]+/gu, " ").toLowerCase().trim();
  return text;
}

function bigrams(normalized) {
  const set = new Set();
  const text = normalized.replace(/\s+/g, "");
  for (let i = 0; i < text.length - 1; i++) set.add(text.slice(i, i + 2));
  if (text.length === 1) set.add(text);
  return set;
}

function dice(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const item of a) if (b.has(item)) inter++;
  return (2 * inter) / (a.size + b.size);
}

const MAX_BUCKET = 400;

/**
 * 找出"文件名相近"的文件对，返回 { path: 归一化信息 } 与 pairs
 * 用前两个字符分桶避免 O(n²)，超大桶里只和相邻的若干项比较
 */
function findPairs(entries, threshold) {
  const th = Number(threshold) || 0.6;
  const buckets = new Map();
  for (const entry of entries) {
    const norm = normalize(entry.name);
    if (!norm) continue;
    const item = { entry, norm, grams: bigrams(norm) };
    const key = norm.slice(0, 2);
    const arr = buckets.get(key);
    if (arr) arr.push(item);
    else buckets.set(key, [item]);
  }

  const pairs = [];
  const involved = new Set();
  for (const arr of buckets.values()) {
    if (arr.length < 2) continue;
    if (arr.length > MAX_BUCKET) {
      for (let i = 0; i < arr.length; i++) {
        for (let j = i + 1; j < Math.min(arr.length, i + 30); j++) {
          if (dice(arr[i].grams, arr[j].grams) < th) continue;
          pairs.push([arr[i].entry, arr[j].entry]);
          involved.add(arr[i].entry.path);
          involved.add(arr[j].entry.path);
        }
      }
      continue;
    }
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        if (dice(arr[i].grams, arr[j].grams) < th) continue;
        pairs.push([arr[i].entry, arr[j].entry]);
        involved.add(arr[i].entry.path);
        involved.add(arr[j].entry.path);
      }
    }
  }
  return { pairs, involved };
}

module.exports = { normalize, bigrams, dice, findPairs, DEFAULT_THRESHOLD: 0.6 };
