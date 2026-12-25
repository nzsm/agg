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

/** 清洗单条 URL：去空白/换行/引号/括号、去 # 锚点、GitHub blob 转 raw */
function cleanUrl(raw) {
  if (raw === null || raw === undefined) return "";
  let s = String(raw).replace(ZERO_WIDTH, "").trim();
  s = s.replace(/^["'`<（(【\[]+/, "").replace(/["'`>）)】\]]+$/, "").trim(); // 去掉包裹的引号/括号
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

/** 解析一份抓回来的文本，返回 [{name,url}] */
function parseDoc(text) {
  const t = String(text || "").replace(/^\uFEFF/, "").trim(); // 去 BOM
  if (!t) return [];

  if (t[0] === "{" || t[0] === "[") {
    try {
      const json = JSON.parse(t);
      const out = [];
      harvest(json, out, 0);
      if (out.length) return out;
      // JSON 合法但没有 urls：如果它带 sites / lives / spider，说明这是播放器自己的配置，
      // 这时按行提链接只会把几百个站点 api 抓进来，所以直接判 0 条（不是失败）
      if (json && typeof json === "object" && !Array.isArray(json) &&
          ("sites" in json || "lives" in json || "spider" in json)) return [];
    } catch (_) {
      /* 不是合法 JSON，落到下面按行正则 */
    }
  }
  return parseText(t);
}

/** 判断一份文本是不是"单仓"：整份播放器配置，带 sites / lives / spider */
function isSingleRepo(text) {
  const t = String(text || "").replace(/^\uFEFF/, "").trim();
  if (t[0] !== "{") return false;
  try {
    const j = JSON.parse(t);
    return !!j && typeof j === "object" && !Array.isArray(j) &&
      ("sites" in j || "lives" in j || "spider" in j);
  } catch (_) {
    return false;
  }
}

/* ==========================================================================
 * 四、抓取：超时 + 重试
 * ========================================================================== */

async function fetchText(url, timeoutMs, retry) {
  let lastErr = "";
  for (let attempt = 0; attempt <= retry; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: ac.signal,
        headers: {
          "user-agent": "Mozilla/5.0 (compatible; ConfigAggregator/1.0)",
          "accept": "application/json, text/plain, */*",
        },
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.text();
    } catch (e) {
      lastErr = (e && e.name === "AbortError") ? ("timeout " + timeoutMs + "ms") : ((e && e.message) || String(e));
      if (attempt < retry) await new Promise(r => setTimeout(r, 400)); // 重试前喘口气
    } finally {
      clearTimeout(timer);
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
