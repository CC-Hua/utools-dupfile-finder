const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const fingerprint = require("./fingerprint");

const MAX_THUMBS = 240;

function escapeHtml(text) {
  return String(text == null ? "" : text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[idx]}`;
}

function fmtDate(ms) {
  if (!ms) return "-";
  const d = new Date(ms);
  const pad = (v) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtDuration(seconds) {
  const s = Math.round(Number(seconds) || 0);
  if (!s) return "-";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (v) => String(v).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

async function thumbDataUrl(member) {
  try {
    const file = await fingerprint.makeThumb(member.path, member.duration, member.size, member.mtime);
    if (!file) return "";
    const buf = await fsp.readFile(file);
    if (!buf.length) return "";
    return `data:image/jpeg;base64,${buf.toString("base64")}`;
  } catch {
    return "";
  }
}

/**
 * 生成自包含的可视化 HTML 报告
 * @param {object} result 扫描结果
 * @param {object} options { onProgress, isCancelled }
 */
async function buildReport(result, options) {
  const opts = options || {};
  const groups = (result.groups || []).slice();
  const totalReclaim = result.stats ? result.stats.reclaimBytes : 0;
  const maxWasted = groups.reduce((max, g) => Math.max(max, g.wasted || 0), 0) || 1;

  let thumbBudget = MAX_THUMBS;
  let processed = 0;
  const progress = () => {
    processed++;
    if (typeof opts.onProgress === "function") {
      opts.onProgress({ done: processed, total: groups.length });
    }
  };

  const cards = [];
  for (const group of groups) {
    if (typeof opts.isCancelled === "function" && opts.isCancelled()) break;
    const members = [];
    for (const member of group.members) {
      let thumb = "";
      if (thumbBudget > 0) {
        thumb = await thumbDataUrl(member);
        if (thumb) thumbBudget--;
      }
      members.push({ ...member, thumb });
    }
    cards.push({ ...group, members });
    progress();
  }

  const sortedByWaste = cards.slice().sort((a, b) => b.wasted - a.wasted).slice(0, 12);
  const barRows = sortedByWaste
    .map((group, i) => {
      const width = Math.max(2, Math.round(((group.wasted || 0) / maxWasted) * 100));
      const memberName = group.members && group.members[0] ? group.members[0].name : `分组 ${i + 1}`;
      const label = `${group.kind === "exact" ? "重复" : "相似"} · ${memberName}`;
      return `<div class="bar-row">
        <div class="bar-label" title="${escapeHtml(label)}">${escapeHtml(label)}</div>
        <div class="bar-track"><div class="bar-fill ${group.kind}" style="width:${width}%"></div></div>
        <div class="bar-value">${fmtBytes(group.wasted)}</div>
      </div>`;
    })
    .join("");

  const groupHtml = cards
    .map((group, index) => {
      const rows = group.members
        .map((member) => {
          const keep = member.path === group.keepPath;
          const thumb = member.thumb
            ? `<img class="thumb" src="${member.thumb}" alt="">`
            : `<div class="thumb thumb-empty">无预览</div>`;
          return `<div class="member ${keep ? "keep" : ""}">
            ${thumb}
            <div class="member-main">
              <div class="member-name" title="${escapeHtml(member.path)}">${escapeHtml(member.name)}</div>
              <div class="member-path">${escapeHtml(member.dir)}</div>
            </div>
            <div class="member-meta">
              <span class="size">${fmtBytes(member.size)}</span>
              ${member.width && member.height ? `<span class="dim">${member.width}×${member.height}</span>` : ""}
              <span class="dim">${fmtDuration(member.duration)}</span>
              <span class="dim">${fmtDate(member.mtime)}</span>
              ${keep ? '<span class="tag-keep">建议保留</span>' : '<span class="tag-del">可删除</span>'}
            </div>
          </div>`;
        })
        .join("");
      const scoreText = group.kind === "exact" ? "内容完全相同" : `相似度 ${(group.score * 100).toFixed(1)}%`;
      return `<section class="group">
        <header class="group-head">
          <span class="badge ${group.kind}">${group.kind === "exact" ? "完全重复" : "内容相似"}</span>
          <span class="group-title">第 ${index + 1} 组 · ${group.members.length} 个文件</span>
          <span class="group-score">${scoreText}</span>
          <span class="group-waste">可释放 ${fmtBytes(group.wasted)}</span>
        </header>
        <div class="members">${rows}</div>
      </section>`;
    })
    .join("");

  const roots = (result.roots || []).map((r) => `<li>${escapeHtml(r)}</li>`).join("");
  const stats = result.stats || {};

  // 清理记录：按时间倒序，把历次删除的文件逐条列出
  const cleanupOps = Array.isArray(opts.cleanup) ? opts.cleanup : [];
  const cleanupItems = [];
  for (let i = cleanupOps.length - 1; i >= 0; i--) {
    const op = cleanupOps[i];
    for (const item of op.items || []) cleanupItems.push({ ...item, at: op.at });
  }
  const cleanupFiles = cleanupItems.length;
  const cleanupBytes = cleanupItems.reduce((sum, item) => sum + (item.size || 0), 0);
  const cleanupRows = cleanupItems
    .slice(0, 300)
    .map((item) => {
      const kindText = item.kind === "exact" ? "完全重复" : item.kind === "similar" ? `相似 ${(item.score * 100 || 0).toFixed(1)}%` : "-";
      return `<div class="clean-row">
        <span class="clean-time">${fmtDate(item.at)}</span>
        <span class="clean-name" title="${escapeHtml(item.path)}">${escapeHtml(item.name || item.path)}</span>
        <span class="clean-size">${fmtBytes(item.size)}</span>
        <span class="clean-kind">${escapeHtml(kindText)}</span>
        <span class="clean-keep" title="${escapeHtml(item.keepPath || "")}">${item.keepName ? "保留 " + escapeHtml(item.keepName) : "-"}</span>
      </div>`;
    })
    .join("");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${stats.mode === "files" ? "文件查重报告" : "视频查重报告"} ${fmtDate(result.finishedAt)}</title>
<style>
:root{
  --bg:#f5f6f8; --card:#ffffff; --line:#e6e8ec; --text:#1f2328; --muted:#6b7280;
  --accent:#2f6bff; --danger:#e5484d; --ok:#12a150; --warn:#f5a524;
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);
  font-family:"Segoe UI","Microsoft YaHei",-apple-system,BlinkMacSystemFont,sans-serif;
  font-size:14px;line-height:1.6}
.wrap{max-width:1080px;margin:0 auto;padding:28px 20px 60px}
h1{font-size:22px;margin:0 0 4px;font-weight:600}
.sub{color:var(--muted);font-size:13px;margin-bottom:20px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-bottom:22px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.stat .k{color:var(--muted);font-size:12px}
.stat .v{font-size:22px;font-weight:600;margin-top:2px}
.stat .v.danger{color:var(--danger)}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px;margin-bottom:22px}
.card h2{font-size:15px;margin:0 0 14px;font-weight:600}
.bar-row{display:grid;grid-template-columns:220px 1fr 90px;gap:10px;align-items:center;margin-bottom:8px}
.bar-label{font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bar-track{background:#eceef2;border-radius:4px;height:10px;overflow:hidden}
.bar-fill{height:100%;border-radius:4px;background:var(--accent)}
.bar-fill.similar{background:var(--warn)}
.bar-value{font-size:12px;text-align:right;color:var(--text)}
.group{background:var(--card);border:1px solid var(--line);border-radius:10px;margin-bottom:14px;overflow:hidden}
.group-head{display:flex;align-items:center;gap:10px;padding:10px 14px;background:#fafbfc;border-bottom:1px solid var(--line)}
.badge{font-size:11px;padding:2px 8px;border-radius:20px;background:#eef2ff;color:#2f6bff}
.badge.similar{background:#fff5e6;color:#b26b00}
.group-title{font-weight:600;font-size:13px}
.group-score{color:var(--muted);font-size:12px}
.group-waste{margin-left:auto;font-size:12px;color:var(--danger)}
.members{padding:6px 8px}
.member{display:flex;align-items:center;gap:12px;padding:8px;border-radius:8px}
.member+.member{border-top:1px dashed var(--line)}
.member.keep{background:#f2fbf6}
.thumb{width:104px;height:58px;object-fit:cover;border-radius:6px;background:#eceef2;flex:none}
.thumb-empty{display:flex;align-items:center;justify-content:center;font-size:11px;color:var(--muted)}
.member-main{min-width:0;flex:1}
.member-name{font-size:13px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.member-path{font-size:11px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.member-meta{display:flex;gap:12px;align-items:center;font-size:12px;flex:none}
.member-meta .size{font-weight:600}
.member-meta .dim{color:var(--muted)}
.tag-keep{color:var(--ok);border:1px solid #b7e4c7;background:#eafaf0;border-radius:4px;padding:1px 6px;font-size:11px}
.tag-del{color:var(--danger);border:1px solid #f6c6c7;background:#fdf0f0;border-radius:4px;padding:1px 6px;font-size:11px}
.roots{font-size:12px;color:var(--muted);margin:0;padding-left:18px}
.head-sub{font-weight:400;font-size:12px;color:var(--muted);margin-left:8px}
.clean-head,.clean-row{display:grid;grid-template-columns:130px 1fr 80px 92px 170px;gap:10px;align-items:center;font-size:12px;padding:6px 0}
.clean-head{color:var(--muted);font-size:11px;border-bottom:1px solid var(--line);padding-bottom:6px}
.clean-row+.clean-row{border-top:1px dashed var(--line)}
.clean-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.clean-size{text-align:right;font-variant-numeric:tabular-nums}
.clean-kind,.clean-time,.clean-keep{color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.warnbar{background:#fff5e6;border:1px solid #f6d9a8;color:#8a5a00;border-radius:8px;padding:8px 12px;font-size:12px;margin-bottom:16px}
footer{margin-top:26px;font-size:12px;color:var(--muted);text-align:center}
@media (max-width:720px){
  .bar-row{grid-template-columns:110px 1fr 70px}
  .member-meta .dim{display:none}
  .thumb{width:80px;height:45px}
}
</style>
</head>
<body>
<div class="wrap">
  <h1>${stats.mode === "files" ? "文件查重报告" : "视频查重报告"}</h1>
  <div class="sub">生成时间 ${fmtDate(result.finishedAt)} · 扫描耗时 ${Math.max(0, Math.round(((result.finishedAt || 0) - (result.startedAt || 0)) / 1000))} 秒 · ${stats.mode === "files" ? "全部文件精确去重" : "视频完全重复 + 内容相似"}</div>
  ${result.warning ? `<div class="warnbar">${escapeHtml(result.warning)}</div>` : ""}
  ${stats.truncated ? `<div class="warnbar">文件数达到上限，扫描被截断，本次结果不完整。</div>` : ""}

  <div class="stats">
    <div class="stat"><div class="k">${stats.mode === "files" ? "扫描文件" : "扫描视频"}</div><div class="v">${result.filesCount || 0} 个</div></div>
    <div class="stat"><div class="k">总体积</div><div class="v">${fmtBytes(result.totalBytes)}</div></div>
    <div class="stat"><div class="k">${stats.mode === "files" ? "重复分组" : "重复 / 相似分组"}</div><div class="v">${stats.mode === "files" ? String(stats.exactGroups || 0) : `${stats.exactGroups || 0} / ${stats.similarGroups || 0}`}</div></div>
    <div class="stat"><div class="k">可释放空间</div><div class="v danger">${fmtBytes(totalReclaim)}</div></div>
  </div>

  <div class="card">
    <h2>扫描范围</h2>
    <ul class="roots">${roots || "<li>-</li>"}</ul>
  </div>

  <div class="card">
    <h2>清理记录 <span class="head-sub">累计 ${cleanupFiles} 个文件 · 释放 ${fmtBytes(cleanupBytes)}${cleanupOps.length ? ` · ${cleanupOps.length} 次操作` : ""}</span></h2>
    ${
      cleanupRows
        ? `<div class="clean-head"><span>时间</span><span>已删除的文件</span><span>大小</span><span>判定</span><span>同组保留</span></div>${cleanupRows}`
        : '<div class="sub">还没有清理记录。用插件删除重复文件后，每次删除都会记在这里。</div>'
    }
  </div>

  <div class="card">
    <h2>可释放空间 Top ${sortedByWaste.length || 0}</h2>
    ${barRows || '<div class="sub">没有发现重复或相似的视频</div>'}
  </div>

  ${groupHtml || `<div class="card"><h2>结果</h2><div class="sub">未发现${stats.mode === "files" ? "重复文件" : "重复或内容相似的视频"}。</div></div>`}

  <footer>由 uTools 插件「文件查重」生成 · 报告内的建议保留项仅供参考，删除前请自行确认</footer>
</div>
</body>
</html>`;
}

/**
 * 生成纯文本报告（记事本可直接打开，带 UTF-8 BOM）
 */
function buildTextReport(result, options) {
  const opts = options || {};
  const groups = result.groups || [];
  const stats = result.stats || {};
  const mode = stats.mode === "files" ? "全部文件" : "视频";
  const lines = [];
  const rule = "=".repeat(72);
  const thin = "-".repeat(72);

  lines.push(stats.mode === "files" ? "文件查重报告" : "视频查重报告");
  lines.push(rule);
  lines.push(`生成时间：${fmtDate(result.finishedAt)}`);
  lines.push(`扫描耗时：${Math.max(0, Math.round(((result.finishedAt || 0) - (result.startedAt || 0)) / 1000))} 秒`);
  lines.push(`扫描模式：${mode}`);
  lines.push("");
  lines.push("扫描范围：");
  for (const root of result.roots || []) lines.push(`  - ${root}`);
  lines.push("");
  lines.push("概要：");
  lines.push(`  扫描文件：${result.filesCount || 0} 个`);
  lines.push(`  总体积：  ${fmtBytes(result.totalBytes)}`);
  lines.push(`  重复分组：${stats.exactGroups || 0} 组（内容完全相同）`);
  if (mode === "视频") lines.push(`  相似分组：${stats.similarGroups || 0} 组（内容相似）`);
  lines.push(`  可释放：  ${fmtBytes(stats.reclaimBytes)}`);
  if (stats.ignoredGroups) lines.push(`  已忽略：  ${stats.ignoredGroups} 组（人工标记不算重复）`);
  if (stats.emptyFiles) lines.push(`  空文件：  ${stats.emptyFiles} 个（不参与判重）`);
  if (stats.unreadableDirs || stats.unreadableFiles) {
    lines.push(`  读取异常：${stats.unreadableDirs || 0} 个目录 / ${stats.unreadableFiles || 0} 个文件`);
  }
  if (stats.truncated) lines.push("  注意：    文件数达到上限，枚举被截断，结果不完整");
  if (result.warning) lines.push(`  警告：    ${result.warning}`);

  const cleanupOps = Array.isArray(opts.cleanup) ? opts.cleanup : [];
  const cleanupItems = [];
  for (let i = cleanupOps.length - 1; i >= 0; i--) {
    for (const item of cleanupOps[i].items || []) cleanupItems.push({ ...item, at: cleanupOps[i].at });
  }
  lines.push("");
  lines.push(thin);
  const cleanupBytes = cleanupItems.reduce((sum, item) => sum + (item.size || 0), 0);
  lines.push(`清理记录：累计 ${cleanupItems.length} 个文件 · 释放 ${fmtBytes(cleanupBytes)}`);
  if (!cleanupItems.length) {
    lines.push("  还没有清理记录。");
  } else {
    for (const item of cleanupItems.slice(0, 300)) {
      const kind = item.kind === "exact" ? "完全重复" : item.kind === "similar" ? `相似 ${((item.score || 0) * 100).toFixed(1)}%` : "-";
      lines.push(`  ${fmtDate(item.at)}  ${item.name || item.path}`);
      lines.push(`      大小 ${fmtBytes(item.size)} · 判定 ${kind}${item.keepName ? " · 保留 " + item.keepName : ""}`);
      lines.push(`      已删 ${item.path}`);
    }
    if (cleanupItems.length > 300) lines.push(`  …… 另有 ${cleanupItems.length - 300} 条未列出`);
  }

  lines.push("");
  lines.push(thin);
  lines.push(`重复分组明细：共 ${groups.length} 组`);
  if (!groups.length) {
    lines.push("  未发现重复或内容相似的视频。");
  }
  groups.forEach((group, index) => {
    const keep = group.members.find((m) => m.path === group.keepPath) || group.members[0];
    const scoreText = group.kind === "exact" ? "内容完全相同" : `相似度 ${((group.score || 0) * 100).toFixed(1)}%`;
    lines.push("");
    lines.push(`[${index + 1}] ${group.kind === "exact" ? "完全重复" : "内容相似"} · ${group.members.length} 个文件 · ${scoreText} · 可释放 ${fmtBytes(group.wasted)}`);
    lines.push(`  保留：${keep.path}`);
    for (const member of group.members) {
      if (member.path === keep.path) continue;
      lines.push(`  可删：${member.path}`);
      lines.push(`        大小 ${fmtBytes(member.size)} · 修改 ${fmtDate(member.mtime)}${member.width ? ` · ${member.width}×${member.height}` : ""}`);
    }
  });

  lines.push("");
  lines.push(thin);
  lines.push("由 uTools 插件「文件查重」生成 · 建议保留项仅供参考，删除前请自行确认");
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

module.exports = { buildReport, buildTextReport, fmtBytes, fmtDate };
