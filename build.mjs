/**
 * ============================================================================
 *  多源配置地址聚合器 · GitHub Actions 版（Node 20+，零依赖）
 * ============================================================================
 *
 *  和 worker/worker.js 是同一套逻辑，区别只在于：
 *    Worker 版：每次访问实时抓，受「单次请求最多 50 次子抓取」限制（源 ≤ 20 稳）。
 *    Actions 版：定时跑一次，把结果写成静态文件，源数量没有上限，也不需要服务器。
 *
 *  用法：
 *    node build.mjs            # 读仓库根目录的 sources.json，写 dist/urls.json
 *
 *  产物：
 *    dist/urls.json   {"urls":[{"name":"","url":""}],"failed":[{"src":"","err":""}]}
 *    dist/urls.txt    每行一个地址（给只吃 txt 的工具）
 * ============================================================================
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

/* ============================ 配置区 ============================ */
const CONFIG = {
  TIMEOUT_MS: 15000,  // 单个源超时（毫秒）
  RETRY: 1,           // 失败重试次数
  CONCURRENCY: 10,    // 并发上限
  MAX_DEPTH: 1,       // 1=解析源文档里的 urls；2=再把条目当配置抓一层
  KEEP_SINGLE: true,  // 源如果是"单仓"（整份播放器配置，带 sites/lives/spider），
                      // 当成一条线路保留下来，而不是丢掉（多个影视源整合成一个入口靠这条）
  STRIP_PROXY: true,  // true=剥掉中转前缀（gh-proxy.com / ghfast.top 之类），输出真实地址；
                      // 判据是"地址套地址"的结构，不认具体域名，所以换哪个中转站都能剥。
                      // false=原样保留前缀
  SOURCES_FILE: "sources.json", // 源列表文件（相对仓库根目录）
  OUT_DIR: "dist",              // 产物目录
};

/* ========================== URL 清洗 ========================== */
const ZERO_WIDTH = /[\u200B-\u200D\uFEFF]/g;

/** GitHub 网页链接 → raw 直链 */
function toRawGithub(u) {
  const m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^?#]+)([?#].*)?$/i.exec(u);
  if (!m) return u;
  return "https://raw.githubusercontent.com/" + m[1] + "/" + m[2] + "/" + m[3] + (m[4] || "");
}

/**
 * 剥中转前缀：https://任意中转域/https://github.com/用户/仓库/blob/main/a.json
 *   → https://github.com/用户/仓库/blob/main/a.json（随后再转 raw）
 * 判据是结构——外层地址的路径本身又以 http(s):// 开头，所以不认具体中转域名，
 * gh-proxy.com / gh-proxy.org / ghfast.top / gh.nxnow.top / 以后新出的都能剥。
 * 正常地址不会出现两次 ://，因此不会误伤带 ?u= 之类参数的普通链接。
 */
function stripProxy(u) {
  let s = String(u || "").trim();
  for (let i = 0; i < 3; i++) { // 有的会套两层，最多剥三层
    // ① 中转带协议：https://gh-proxy.com/https://github.com/...
    let m = /^https?:\/\/[^/?#]+\/(https?:\/\/.+)$/i.exec(s);
    if (m) { s = m[1]; continue; }
    // ② 中转把里面那层的协议省了：https://gh.nxnow.top/github.com/用户/仓库/blob/main/x.json
    m = /^https?:\/\/[^/?#]+\/((?:raw\.githubusercontent\.com|github\.com|gitee\.com)\/.+)$/i.exec(s);
    if (m) { s = "https://" + m[1]; continue; }
    break; // 不是中转前缀，原样返回
  }
  return s;
}

/** 去空白/换行/引号/括号、剥中转前缀、去 # 锚点、blob 转 raw */
function cleanUrl(raw) {
  if (raw === null || raw === undefined) return "";
  let s = String(raw).replace(ZERO_WIDTH, "").trim();
  s = s.replace(/^["'`<（(【\[]+/, "").replace(/["'`>）)】\]]+$/, "").trim();
  if (CONFIG.STRIP_PROXY) s = stripProxy(s);   // 剥中转前缀，拿到真实地址
  const hash = s.indexOf("#");
  if (hash >= 0) s = s.slice(0, hash);
  s = s.replace(/[?&]+$/, "");
  return toRawGithub(s).trim();
}

function isHttp(u) {
  try {
    const x = new URL(u);
    return x.protocol === "http:" || x.protocol === "https:";
  } catch (_) {
    return false;
  }
}

/** 去重指纹：协议/域名小写、去默认端口、合并重复斜杠、去结尾斜杠 */
function normalizeKey(u) {
  try {
    const x = new URL(u);
    const proto = x.protocol.toLowerCase();
    const host = x.hostname.toLowerCase();
    let port = x.port;
    if ((proto === "http:" && port === "80") || (proto === "https:" && port === "443")) port = "";
    let p = x.pathname.replace(/\/{2,}/g, "/");
    if (p.length > 1) p = p.replace(/\/+$/, "");
    return proto + "//" + host + (port ? ":" + port : "") + p + x.search;
  } catch (_) {
    return u;
  }
}

/* ============================ 解析 ============================ */

/** 列表元素统一成 {name,url}：字符串 / 对象 / 二元数组都认 */
function entryOf(item) {
  if (typeof item === "string") return { name: "", url: item };
  if (Array.isArray(item)) {
    if (item.length >= 2) return { name: item[0] == null ? "" : String(item[0]), url: item[1] == null ? "" : String(item[1]) };
    if (item.length === 1) return { name: "", url: String(item[0]) };
    return null;
  }
  if (item && typeof item === "object") {
    const url = item.url != null ? item.url : (item.Url != null ? item.Url : (item.URL != null ? item.URL : ""));
    const name = item.name != null ? item.name : (item.Name != null ? item.Name : "");
    return { name: name == null ? "" : String(name), url: url == null ? "" : String(url) };
  }
  return null;
}

/** 递归挖 urls 数组（支持 data 套一层、条目里再嵌 urls） */
function harvest(node, out, depth) {
  depth = depth || 0;
  if (!node || depth > 4) return;
  if (Array.isArray(node)) {
    for (const it of node) harvest(it, out, depth);
    return;
  }
  if (typeof node !== "object") return;

  const arr = node.urls != null ? node.urls : (node.Urls != null ? node.Urls : null);
  if (Array.isArray(arr)) {
    for (const it of arr) {
      const e = entryOf(it);
      if (e && cleanUrl(e.url)) out.push(e);
      if (it && typeof it === "object" && !Array.isArray(it) && (Array.isArray(it.urls) || Array.isArray(it.Urls))) {
        harvest(it, out, depth + 1);
      }
    }
  }
  for (const k of Object.keys(node)) {
    if (/^urls$/i.test(k)) continue;
    const v = node[k];
    if (v && typeof v === "object") harvest(v, out, depth + 1);
  }
}

const LINK_RE = /https?:\/\/[^\s"'`<>()\[\]{}\\|^，。、；：！？“”‘’]+/gi;

/** 按行正则提链接，行内其它文字当 name */
function parseText(text) {
  const out = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#") || line.startsWith("//")) continue; // 注释行跳过，不当数据
    const links = line.match(LINK_RE);
    if (!links) continue;
    let rest = line;
    for (const l of links) rest = rest.split(l).join(" ");
    rest = rest.replace(/[,，;；:：\t|]+/g, " ").replace(/\s+/g, " ").trim();
    const name = rest.length > 0 && rest.length <= 80 ? rest : "";
    for (const l of links) out.push({ name: name, url: l });
  }
  return out;
}

/** 跳过开头的空白和注释，返回第一个真字符的下标（有的配置前面先写几行 // 说明） */
function jsonHeadIndex(s) {
  let i = 0;
  while (i < s.length) {
    const c = s[i], n = s[i + 1];
    if (c === " " || c === "\t" || c === "\r" || c === "\n") { i++; continue; }
    if (c === "/" && n === "/") { while (i < s.length && s[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    break;
  }
  return i;
}

/**
 * 宽松解析 JSON：先按标准 JSON 试，不行就去掉 // 行注释、块注释、尾逗号、
 * 以及字符串里的裸控制字符，再试一次。
 * 播放器配置大量是这种写法，严格 JSON.parse 会直接失败。
 * 注释剥离会跟踪字符串状态，所以 url 里的 // 不会被误当注释。
 */
function tryParseJsonc(text) {
  const s = String(text);
  try { return JSON.parse(s); } catch (_) { /* 继续清洗 */ }

  let a = "", inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i], n = s[i + 1];
    if (inStr) {
      if (!esc && c.charCodeAt(0) < 32) continue; // 字符串里的裸换行/制表符会导致解析失败，丢掉
      a += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; a += c; continue; }
    if (c === "/" && n === "/") { while (i < s.length && s[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++;
      i += 1;
      continue;
    }
    a += c;
  }

  let b = "", inStr2 = false, esc2 = false;
  for (let i = 0; i < a.length; i++) {
    const c = a[i];
    if (inStr2) {
      b += c;
      if (esc2) esc2 = false;
      else if (c === "\\") esc2 = true;
      else if (c === '"') inStr2 = false;
      continue;
    }
    if (c === '"') { inStr2 = true; b += c; continue; }
    if (c === ",") {
      let k = i + 1;
      while (k < a.length && /\s/.test(a[k])) k++;
      if (a[k] === "}" || a[k] === "]") continue; // 尾逗号丢掉
    }
    b += c;
  }

  try { return JSON.parse(b); } catch (_) { return null; }
}

/** 已解析的对象是不是"整份播放器配置" */
function isPlayerConfigObj(j) {
  return !!j && typeof j === "object" && !Array.isArray(j) &&
    ("sites" in j || "lives" in j || "spider" in j);
}

/** 文本层面嗅一下：像不像整份配置（JSON 彻底解析不了时兜底） */
function looksLikeConfigText(t) {
  return /"sites"\s*:/.test(t) || /"spider"\s*:/.test(t) || /"lives"\s*:/.test(t);
}

/** 结构坏掉时的兜底：按 "url" 和同一个 {} 里的 "name" 成对抠出来 */
function parseJsonLoose(t) {
  const out = [];
  const re = /"url"\s*:\s*"((?:[^"\\]|\\.)+)"/g;
  let m;
  while ((m = re.exec(t)) !== null) {
    const url = m[1].replace(/\\\//g, "/").replace(/\\"/g, '"');
    let name = "";
    const lb = t.lastIndexOf("{", m.index);
    const rb = t.indexOf("}", m.index);
    if (lb >= 0 && rb > lb) {
      const block = t.slice(lb, rb);
      const nm = /"name"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(block);
      if (nm) name = nm[1].replace(/\\\//g, "/").replace(/\\"/g, '"');
    }
    out.push({ name: name, url: url });
  }
  return out;
}

/** 一份文本 → [{name,url}]：JSON 优先，失败退化成按行正则 */
function parseDoc(text) {
  const t = String(text || "").replace(/^\uFEFF/, "").trim();
  if (!t) return [];
  if (t[0] === "<") return []; // 网页/HTML，不是配置

  const first = t[jsonHeadIndex(t)];
  if (first === "{" || first === "[") {
    const json = tryParseJsonc(t);
    if (json !== null) {
      if (Array.isArray(json)) { // 顶层就是数组：["http://a", {"url":...}]
        const list = [];
        for (const it of json) {
          if (typeof it === "string") { if (isHttp(cleanUrl(it))) list.push({ name: "", url: it }); }
          else { const e = entryOf(it); if (e && cleanUrl(e.url)) list.push(e); }
        }
        if (list.length) return list;
      }
      // 带 sites 数组 = 整份播放器配置（单仓）：哪怕它某个字段里还藏着 urls 也不能当多仓拆
      if (Array.isArray(json.sites)) return [];
      const out = [];
      harvest(json, out, 0);
      if (out.length) return out;
      // 只有 lives / spider 的也算整份配置，交回 KEEP_SINGLE
      if (isPlayerConfigObj(json)) return [];
      return [];
    }
    if (looksLikeConfigText(t)) return []; // 解析不了但明显是整份配置
    return parseJsonLoose(t);              // 结构坏了，按 "url"/"name" 成对抠
  }
  return parseText(t);
}

/** 判断一份文本是不是"单仓"：整份播放器配置，带 sites / lives / spider */
function isSingleRepo(text) {
  const t = String(text || "").replace(/^\uFEFF/, "").trim();
  if (!t) return false;
  if (t[jsonHeadIndex(t)] === "{") {
    const j = tryParseJsonc(t);
    if (j !== null) return isPlayerConfigObj(j);
  }
  return looksLikeConfigText(t);
}

/* ============================ 抓取 ============================ */

/**
 * 抓一个地址，返回文本。
 * 普通错误按 RETRY 重试；429/5xx 属于对方限流，额外再多退避两次——
 * raw.githubusercontent.com 在 Actions 出口很常见"第一次 503、隔一秒就 200"，不多试这几次会白丢源。
 * 还不行就换备用取法：同一地址加时间戳绕过 CDN 坏缓存；GitHub raw 地址再走一次 jsDelivr 镜像。
 * 备用取法只用于"抓源"，输出里的 URL 仍是原样，不会改成镜像地址。
 */
const THROTTLE_STATUS = /HTTP (429|500|502|503|504)\b/;

/** 一个地址的取法列表：主地址 → 时间戳绕缓存 → （GitHub raw 时）jsDelivr 镜像 */
function fetchCandidates(u) {
  const list = [u];
  list.push(u + (u.indexOf("?") >= 0 ? "&" : "?") + "_cb=" + Date.now());
  const m = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/(.+)$/.exec(u);
  if (m) list.push("https://cdn.jsdelivr.net/gh/" + m[1] + "/" + m[2] + "@" + m[3]);
  return list;
}

async function fetchText(url, timeoutMs, retry) {
  const candidates = fetchCandidates(url);
  let lastErr = "";
  for (let c = 0; c < candidates.length; c++) {
    const target = candidates[c];
    let extra = 0; // 限流类错误的额外重试计数（最多 2 次）
    for (let attempt = 0; attempt <= retry + extra; attempt++) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const res = await fetch(target, {
          redirect: "follow",
          signal: ac.signal,
          headers: {
            "user-agent": "Mozilla/5.0 (compatible; ConfigAggregator/1.0)",
            "accept": "application/json, text/plain, */*",
          },
        });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const text = await res.text();
        if (c > 0) console.log("  ↺ 主地址不通，改用备用取法拿到：" + url);
        return text;
      } catch (e) {
        lastErr = (e && e.name === "AbortError") ? ("timeout " + timeoutMs + "ms") : ((e && e.message) || String(e));
        if (THROTTLE_STATUS.test(lastErr) && extra < 2) {
          extra++;
          await new Promise(r => setTimeout(r, 900 * extra)); // 退避 0.9s / 1.8s
          continue;
        }
        if (attempt < retry + extra) await new Promise(r => setTimeout(r, 400));
      } finally {
        clearTimeout(timer);
      }
    }
  }
  throw new Error(lastErr || "unknown error");
}

/** 并发池：最多 limit 个同时在跑 */
async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const size = Math.max(1, Math.min(limit, items.length));
  const runners = [];
  for (let k = 0; k < size; k++) {
    runners.push((async () => {
      while (true) {
        const i = cursor++;
        if (i >= items.length) return;
        results[i] = await worker(items[i], i);
      }
    })());
  }
  await Promise.all(runners);
  return results;
}

/* ========================== 聚合主流程 ========================== */

async function aggregate(inputSources) {
  const records = [];
  const failed = [];
  const failedSeen = new Set();

  let frontier = inputSources
    .map(s => ({ name: s && s.name != null ? String(s.name) : "", url: cleanUrl(s && s.url), record: null }))
    .filter(s => isHttp(s.url));

  for (let depth = 1; depth <= CONFIG.MAX_DEPTH && frontier.length > 0; depth++) {
    const results = await pool(frontier, CONFIG.CONCURRENCY, async (job) => {
      try {
        const text = await fetchText(job.url, CONFIG.TIMEOUT_MS, CONFIG.RETRY);
        // 返回网页（含 JS 反爬验证页）不是配置：不执行脚本、不硬抠链接，记为失败
        if (/^\s*</.test(text)) {
          return { job, entries: [], err: "返回的是网页(HTML)不是配置，可能是 JS 验证页" };
        }
        let entries = parseDoc(text);
        // 单仓（整份播放器配置）：不拆站点，原样当成一条线路保留，名字用你填的
        if (entries.length === 0 && CONFIG.KEEP_SINGLE && isSingleRepo(text)) {
          entries = [{ name: job.name || "", url: job.url }];
        }
        return { job, entries, err: "" };
      } catch (e) {
        return { job, entries: [], err: (e && e.message) || String(e) };
      }
    });

    const next = [];
    for (const r of results) {
      if (r.err) {
        if (depth === 1 && !failedSeen.has(r.job.url)) {
          failedSeen.add(r.job.url);
          failed.push({ src: r.job.url, err: r.err });
        }
        if (depth === 1) {
          console.warn("  ✗ " + r.job.url + " → " + r.err);
        } else {
          console.log("  · 不是仓，原样保留：" + r.job.url);
        }
        continue;
      }
      if (r.entries.length === 0) {
        console.log("  … " + r.job.url + " → 0 条（跳过，不算失败）");
        continue;
      }
      if (r.job.record) r.job.record.container = true;
      console.log("  ✓ " + r.job.url + " → " + r.entries.length + " 条");
      for (const e of r.entries) {
        const url = cleanUrl(e.url);
        if (!isHttp(url)) continue;
        const rec = { name: e.name == null ? "" : String(e.name), url: url, container: false };
        records.push(rec);
        if (depth < CONFIG.MAX_DEPTH) next.push({ name: rec.name, url: url, record: rec });
      }
    }
    frontier = next;
  }

  const seen = new Map();
  const urls = [];
  for (const rec of records) {
    if (rec.container) continue;
    const key = normalizeKey(rec.url);
    const prev = seen.get(key);
    if (prev) {
      if (!prev.name && rec.name) prev.name = rec.name;
      continue;
    }
    const item = { name: rec.name, url: rec.url };
    seen.set(key, item);
    urls.push(item);
  }
  return { urls, failed };
}

/* ---------- 读 sources.json：手改坏了也能救回来 ---------- */

/**
 * sources.json 是手工文件，网页编辑器里粘贴很容易带进 换行/Tab/尾逗号/注释/中文逗号。
 * 依次尝试：标准 JSON → 容错 JSON（去注释尾逗号控制字符）→ 按 "url"/"name" 成对抠 → 一行一个链接。
 * 返回 { list, mode }，mode 用于提示"你的文件不是标准 JSON，我按容错方式读了"。
 */
function parseSourcesFile(raw) {
  const t = String(raw || "").replace(/^\uFEFF/, "").trim(); // 去 BOM

  // 1) 标准 JSON
  try {
    const j = JSON.parse(t);
    const list = Array.isArray(j) ? j : (j && Array.isArray(j.urls) ? j.urls : []);
    if (list.length) return { list: list, mode: "json" };
  } catch (_) { /* 往下走容错 */ }

  // 2) 带 // 注释、尾逗号、字符串里裸换行
  const j2 = tryParseJsonc(t);
  if (j2 !== null) {
    const list = Array.isArray(j2) ? j2 : (j2 && Array.isArray(j2.urls) ? j2.urls : []);
    if (list.length) return { list: list, mode: "jsonc" };
  }

  // 3) 结构彻底坏了：按 "url" 和同一个 {} 里的 "name" 成对抠
  const loose = parseJsonLoose(t);
  if (loose.length) return { list: loose, mode: "loose" };

  // 4) 兜底：一行一个链接，连 JSON 外壳都不用写
  const lines = [];
  const re = /https?:\/\/[^\s"'<>()\[\]{},]+/gi;
  let m;
  while ((m = re.exec(t)) !== null) {
    const ok = cleanUrl(m[0]);
    if (!isHttp(ok)) continue;
    let host = "";
    try { host = new URL(ok).host; } catch (_) { host = ""; } // 没写 name 就用域名当名字
    lines.push({ name: host, url: m[0] });
  }
  return { list: lines, mode: lines.length ? "lines" : "empty" };
}

/* ============================== 入口 ============================== */

async function main() {
  const repoRoot = process.cwd();
  const srcPath = path.join(repoRoot, CONFIG.SOURCES_FILE);

  let raw;
  try {
    raw = await readFile(srcPath, "utf8");
  } catch (_) {
    throw new Error("找不到 " + CONFIG.SOURCES_FILE + "，请把源列表放在仓库根目录");
  }

  const parsed = parseSourcesFile(raw);
  const input = parsed.list;
  if (parsed.mode === "jsonc" || parsed.mode === "loose" || parsed.mode === "lines") {
    console.log("提示：sources.json 不是标准 JSON（" + parsed.mode + "），已按容错方式读出 " + input.length + " 条，不影响使用。");
  }
  const sources = Array.isArray(input) ? input : (Array.isArray(input.urls) ? input.urls : []);

  // 还没换源（空的 / 全是 example.com 占位符）时直接跳过：不写产物，也不算失败
  if (sources.length === 0) {
    console.log("sources.json 里没有源，跳过。填上真实源后再跑。");
    return;
  }
  const allPlaceholder = sources.every(s => /example\.(com|org|net)/i.test(String((s && s.url) || "")));
  if (allPlaceholder) {
    console.log("源还是 example.com 占位符，跳过生成。把 sources.json 换成真实源后会立刻出结果。");
    return;
  }

  console.log("源数量：" + sources.length + "  并发：" + CONFIG.CONCURRENCY + "  层数：" + CONFIG.MAX_DEPTH);
  if (sources.length > 20) {
    console.log("（源数量 > 20，走 Actions 静态生成是对的；Worker 版单次请求最多 50 次子抓取，不适合这个量级）");
  }

  const started = Date.now();
  const { urls, failed } = await aggregate(sources);

  const payload = { urls: urls, failed: failed };
  const outDir = path.join(repoRoot, CONFIG.OUT_DIR);
  await mkdir(outDir, { recursive: true });

  // 一条都没抓到就别覆盖旧产物，避免把能用的地址写坏
  if (urls.length === 0) {
    console.error("结果为空，未写入文件（保留上一次的产物）。请检查源地址或网络。");
    process.exit(1);
  }

  await writeFile(path.join(outDir, "urls.json"), JSON.stringify(payload, null, 2) + "\n", "utf8");
  await writeFile(path.join(outDir, "urls.txt"), urls.map(x => x.url).join("\n") + "\n", "utf8");

  console.log("完成：" + urls.length + " 条地址，失败 " + failed.length + " 个源，耗时 " + (Date.now() - started) + "ms");
  if (failed.length) {
    console.log("失败明细：");
    for (const f of failed) console.log("  - " + f.src + " :: " + f.err);
  }
}

main().catch(e => {
  console.error("运行失败：" + (e && e.message ? e.message : e));
  process.exit(1);
});
