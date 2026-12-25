/**
 * ============================================================================
 *  多源配置地址聚合器 · Cloudflare Workers 版（单文件 / 无需构建 / 直接粘贴）
 * ============================================================================
 *
 *  作用：把你填的一批「源地址」并发抓下来 → 解析出 url + name → 规范化去重
 *        → 输出一个统一 JSON（就是 TVBox 系播放器认的「多仓」格式）。
 *
 *  输出：
 *    {"urls":[{"name":"","url":""}],"failed":[{"src":"","err":""}]}
 *
 *  安全边界：全程只做文本处理（JSON.parse + 正则），
 *            没有 eval、没有 new Function、不执行任何来源的脚本。
 *
 *  路由：
 *    /           → JSON 结果（给播放器/云仓用）
 *    /txt        → 每行一个地址的纯文本（有些工具只吃 txt）
 *    /?debug=1   → 附带 meta 统计（源总数、耗时、失败数），排查用
 *    /health     → 探活
 * ============================================================================
 */

/* ==========================================================================
 * 一、配置区 —— 全文只需要改这一段
 * ========================================================================== */
const CONFIG = {
  // 【方式 A｜推荐】源直接写在下面，按你真实的源替换占位符即可
  SOURCES: [
    { url: "https://example.com/a.json", name: "source_001" },
    { url: "https://example.com/b.txt", name: "source_002" },
  ],

  // 【方式 B】源列表放在另一个地址里（该地址返回 {"urls":[{"url":"","name":""}]}）
  // 填了这个就优先用它，留空则用上面的 SOURCES
  INPUT_URL: "",

  TIMEOUT_MS: 15000,  // 单个源抓取超时（毫秒），按需求固定 15 秒
  RETRY: 1,           // 失败重试次数：0=不重试，1=重试 1 次
  CONCURRENCY: 10,    // 并发上限；免费版同时出网连接会被平台压到 6 条，属正常现象
  MAX_DEPTH: 1,       // 递归层数：1=把源文档里的 urls 全提出来（一层递归）；
                      // 2=再把提出来的条目当配置抓一层（源多时别开，会翻倍消耗子请求）
  CACHE_SECONDS: 300, // 返回给播放器的缓存时间（秒），0=不缓存
  KEEP_SINGLE: true,  // 源如果是"单仓"（整份播放器配置，带 sites/lives/spider），
                      // 当成一条线路保留下来而不是丢掉
  STRIP_PROXY: true,  // true=剥掉中转前缀（gh-proxy.com / ghfast.top 之类），输出真实地址；
                      // 判据是"地址套地址"的结构，不认具体域名；false=原样保留
};

/* ==========================================================================
 * 二、URL 清洗与规范化
 * ========================================================================== */

const ZERO_WIDTH = /[\u200B-\u200D\uFEFF]/g; // 零宽字符，肉眼看不见但会让 URL 失效

/**
 * GitHub 网页链接 → raw 直链
 * https://github.com/用户/仓库/blob/main/a/b.json
 *   → https://raw.githubusercontent.com/用户/仓库/main/a/b.json
 */
function toRawGithub(u) {
  const m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^?#]+)([?#].*)?$/i.exec(u);
  if (!m) return u;
  return "https://raw.githubusercontent.com/" + m[1] + "/" + m[2] + "/" + m[3] + (m[4] || "");
}

/**
 * 剥中转前缀：https://任意中转域/https://github.com/用户/仓库/blob/main/a.json
 *   → 真实地址（随后再转 raw）。判据是结构（外层地址的路径又以 http(s):// 开头），
 * 不认具体中转域名，所以换哪个中转站都能剥，也不会误伤带 ?u= 参数的普通链接。
 */
function stripProxy(u) {
  let s = String(u || "").trim();
  for (let i = 0; i < 3; i++) {
    // ① 中转带协议：https://gh-proxy.com/https://github.com/...
    let m = /^https?:\/\/[^/?#]+\/(https?:\/\/.+)$/i.exec(s);
    if (m) { s = m[1]; continue; }
    // ② 中转把里面那层的协议省了：https://gh.nxnow.top/github.com/用户/仓库/blob/main/x.json
    m = /^https?:\/\/[^/?#]+\/((?:raw\.githubusercontent\.com|github\.com|gitee\.com)\/.+)$/i.exec(s);
    if (m) { s = "https://" + m[1]; continue; }
    break;
  }
  return s;
}

/** 清洗单条 URL：去空白/换行/引号/括号、剥中转前缀、去 # 锚点、GitHub blob 转 raw */
function cleanUrl(raw) {
  if (raw === null || raw === undefined) return "";
  let s = String(raw).replace(ZERO_WIDTH, "").trim();
  s = s.replace(/^["'`<（(【\[]+/, "").replace(/["'`>）)】\]]+$/, "").trim(); // 去掉包裹的引号/括号
  if (CONFIG.STRIP_PROXY) s = stripProxy(s);   // 剥中转前缀
  const hash = s.indexOf("#");
  if (hash >= 0) s = s.slice(0, hash);         // 去掉 # 锚点
  s = s.replace(/[?&]+$/, "");                 // 去掉悬空的 ? 或 &
  s = toRawGithub(s).trim();                   // GitHub 网页链接转 raw
  return s;
}

/** 是否是合法的 http/https 地址 */
function isHttp(u) {
  try {
    const x = new URL(u);
    return x.protocol === "http:" || x.protocol === "https:";
  } catch (_) {
    return false;
  }
}

/**
 * 生成去重用的「规范化指纹」：
 * 协议/域名小写、去默认端口、合并重复斜杠、去结尾斜杠、去掉 # 锚点。
 * 查询串（?t=xxx）保留，因为很多配置靠它区分版本。
 * 注意：只用于判重，输出里仍然是清洗后的原始地址。
 */
function normalizeKey(u) {
  try {
    const x = new URL(u);
    const proto = x.protocol.toLowerCase();
    const host = x.hostname.toLowerCase();
    let port = x.port;
    if ((proto === "http:" && port === "80") || (proto === "https:" && port === "443")) port = "";
    let path = x.pathname.replace(/\/{2,}/g, "/");
    if (path.length > 1) path = path.replace(/\/+$/, "");
    return proto + "//" + host + (port ? ":" + port : "") + path + x.search;
  } catch (_) {
    return u;
  }
}

/* ==========================================================================
 * 三、解析：JSON 优先，失败退化成「按行正则提链接」
 * ========================================================================== */

/** 把一条列表元素统一成 {name, url}；兼容字符串 / 对象 / 二元数组 */
function entryOf(item) {
  if (typeof item === "string") return { name: "", url: item };
  if (Array.isArray(item)) {
    if (item.length >= 2) return { name: item[0] == null ? "" : String(item[0]), url: item[1] == null ? "" : String(item[1]) };
    if (item.length === 1) return { name: "", url: String(item[0]) };
    return null;
  }
  if (item && typeof item === "object") {
    // name 原样保留（不裁剪、不改写），只容忍字段名大小写差异
    const url = item.url != null ? item.url : (item.Url != null ? item.Url : (item.URL != null ? item.URL : ""));
    const name = item.name != null ? item.name : (item.Name != null ? item.Name : "");
    return { name: name == null ? "" : String(name), url: url == null ? "" : String(url) };
  }
  return null;
}

/**
 * 从已解析的 JSON 对象里挖出所有 urls 数组里的条目。
 * 支持三种常见形态：
 *   1) {"urls":[{url,name}]}                 ← 标准多仓
 *   2) {"data":{"urls":[...]}}               ← 套了一层的
 *   3) {"urls":[{"name":"x","urls":[...]}]}  ← 条目里又嵌 urls（只再钻一层）
 * 纯内存遍历，不联网、不执行脚本。
 */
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
      // 条目自身还带 urls → 再钻一层（对应「递归解析一层」）
      if (it && typeof it === "object" && !Array.isArray(it) && (Array.isArray(it.urls) || Array.isArray(it.Urls))) {
        harvest(it, out, depth + 1);
      }
    }
  }
  // 其它字段里也可能藏着 urls（如 data / result 包一层）
  for (const k of Object.keys(node)) {
    if (/^urls$/i.test(k)) continue;
    const v = node[k];
    if (v && typeof v === "object") harvest(v, out, depth + 1);
  }
}

/** 按行正则提链接；行内除链接外的文字（去分隔符）当作 name */
const LINK_RE = /https?:\/\/[^\s"'`<>()\[\]{}\\|^，。、；：！？“”‘’]+/gi;

function parseText(text) {
  const out = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#") || line.startsWith("//")) continue; // 注释行跳过，不当数据
    const links = line.match(LINK_RE);
    if (!links) continue;
    // 行内文字（去掉链接和分隔符后剩下的）当作名称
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

/** 解析一份抓回来的文本，返回 [{name,url}] */
function parseDoc(text) {
  const t = String(text || "").replace(/^\uFEFF/, "").trim(); // 去 BOM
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

/* ==========================================================================
 * 四、抓取：超时 + 重试
 * ========================================================================== */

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

/** 并发池：最多 limit 个同时在跑，结果按下标对齐返回 */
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

/* ==========================================================================
 * 五、聚合主流程
 * ========================================================================== */

/** 取出源列表（方式 A 常量 / 方式 B 远程文件） */
async function loadSources() {
  if (CONFIG.INPUT_URL) {
    const text = await fetchText(cleanUrl(CONFIG.INPUT_URL), CONFIG.TIMEOUT_MS, CONFIG.RETRY);
    return parseDoc(text);
  }
  return (CONFIG.SOURCES || []).map(s => ({ name: s && s.name != null ? s.name : "", url: s && s.url }));
}

/**
 * 主流程：
 *  第 1 层：抓用户填的每个源 → 解析出条目
 *  第 2 层（MAX_DEPTH≥2 才会有）：把条目再抓一次；如果它本身就是个"仓"，
 *          用它里面的子条目替换它自己，避免多仓套多仓出现一层壳。
 * 失败只记进 failed，绝不影响其它源。
 */
async function aggregate(inputSources) {
  const records = [];              // 候选条目 {name,url,container}
  const failed = [];               // {src,err}
  const failedSeen = new Set();    // 失败源去重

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
        // 只把第 1 层（你自己填的源）的失败记进 failed；
        // 第 2 层条目抓不到很正常（多数就是播放器配置，不是仓），记为"原样保留"
        if (depth === 1 && !failedSeen.has(r.job.url)) {
          failedSeen.add(r.job.url);
          failed.push({ src: r.job.url, err: r.err });
        }
        continue;
      }
      if (r.entries.length === 0) continue; // 抓到了但没条目：既不算失败，也不产出
      if (r.job.record) r.job.record.container = true; // 它是个"仓"，输出里用它子条目替代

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

  // 规范化去重：同一个地址只留一条，name 取第一个非空值
  const seen = new Map();
  const urls = [];
  for (const rec of records) {
    if (rec.container) continue;           // 被展开成子条目的"壳"不输出
    const key = normalizeKey(rec.url);
    const prev = seen.get(key);
    if (prev) {
      if (!prev.name && rec.name) prev.name = rec.name; // 补一个更完整的名字
      continue;
    }
    const item = { name: rec.name, url: rec.url };
    seen.set(key, item);
    urls.push(item);
  }

  return { urls: urls, failed: failed };
}

/* ==========================================================================
 * 六、HTTP 入口
 * ========================================================================== */

function corsHeaders() {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,HEAD,OPTIONS",
    "access-control-allow-headers": "*",
  };
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const started = Date.now();

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    if (url.pathname === "/health") {
      return new Response("ok", { status: 200, headers: Object.assign({ "content-type": "text/plain; charset=utf-8" }, corsHeaders()) });
    }

    // 1) 取源列表
    let sources = [];
    let inputErr = "";
    try {
      sources = await loadSources();
    } catch (e) {
      inputErr = (e && e.message) || String(e);
    }

    // 2) 聚合
    const { urls, failed } = await aggregate(sources);

    const cache = CONFIG.CACHE_SECONDS > 0
      ? "public, max-age=" + CONFIG.CACHE_SECONDS
      : "no-store";
    const headers = Object.assign({
      "content-type": "application/json; charset=utf-8",
      "cache-control": cache,
    }, corsHeaders());

    // 3) /txt：每行一个地址
    if (/^\/(txt|text)\/?$/.test(url.pathname)) {
      const body = urls.map(x => x.url).join("\n");
      return new Response(body, {
        status: 200,
        headers: Object.assign({}, headers, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": cache,
        }),
      });
    }

    // 4) 默认 JSON；?debug=1 时附 meta
    const payload = url.searchParams.get("debug") === "1"
      ? {
          urls: urls,
          failed: failed,
          meta: {
            source_count: sources.length,
            url_count: urls.length,
            failed_count: failed.length,
            max_depth: CONFIG.MAX_DEPTH,
            input_error: inputErr,
            ms: Date.now() - started,
          },
        }
      : { urls: urls, failed: failed };

    return new Response(JSON.stringify(payload), { status: 200, headers: headers });
  },
};
