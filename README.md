# 多源配置地址聚合器

把一批「源地址」（JSON 或 TXT，内容是 url + name 列表）自动抓取 → 解析 → 合并 → 去重，
输出一个统一的多仓 JSON。全程只做文本解析（`JSON.parse` + 正则），不执行任何来源的脚本。

输出格式：

```json
{"urls":[{"name":"","url":""}],"failed":[{"src":"","err":""}]}
```

## 这个仓库长什么样

```
sources.json                     源列表（你要改的就是这里）
build.mjs                        Actions 用的抓取脚本（Node 20，零依赖）
.github/workflows/aggregate.yml  每 6 小时跑一次，产物自动提交回仓库
worker/worker.js                 Cloudflare Worker 版（单文件，整份粘贴即用）
dist/urls.json                   自动生成，别手改（跑通一次后才出现）
```

两套跑的是同一套逻辑（同样的解析/去重/容错），只是运行位置不同：

| 源数量 | 用哪套 | 说明 |
|---|---|---|
| **几十个（> 20）** | **GitHub Actions —— 本仓库默认就走这条** | 没有子请求上限，几十上百个源一次抓完；代价是最快 6 小时更新一次 |
| ≤ 20 个 | `worker/worker.js`（备用） | 实时抓，但免费版单次请求最多 50 次子抓取（重试算 2 次）、同时出网连接被压到 6 条，源一多就超限或变慢 |

---

## 用法一：直接用 Actions 产物（零操作）

最终地址（Public 仓库，播放器可直接读）：

```
https://raw.githubusercontent.com/nzsm/agg/main/dist/urls.json
```

- **换源**：编辑 `sources.json` → Commit，会自动跑一次，1～2 分钟后 `dist/urls.json` 更新
- **手动跑**：`Actions` 标签 → 左侧 `aggregate` → 右侧 `Run workflow`
- **频率**：每 6 小时一次（cron 是排队执行，晚几分钟属正常）
- **几十个源也没问题**：一次运行全部抓完（同时跑 10 个），几十个源通常 1～3 分钟；
  想更新更勤，把 `aggregate.yml` 里的 `"17 */6 * * *"` 改成 `"17 */2 * * *"`（每 2 小时）
- 目前 `sources.json` 里还是 `example.com` 占位符，所以还没生成 `dist/`；换成真实源就会出文件

改 `sources.json` 的格式：

```json
{
  "urls": [
    { "url": "https://example.com/a.json", "name": "source_001" },
    { "url": "https://example.com/b.txt", "name": "source_002" }
  ]
}
```

纯文本地址（每行一个，给只吃 txt 的工具）：`dist/urls.txt`

### 几十个影视源，全部填在 sources.json 这一个地方

不管你的源是哪种形态，都往 `urls` 里堆，一个一行，`name` 随便起（就是播放器里显示的线路名）：

| 你的源是什么 | 长什么样 | 会被怎么处理 |
|---|---|---|
| **多仓** | 返回 `{"urls":[{"url","name"}]}` | 展开：里面每条都变成一条线路 |
| **单仓**（整份播放器配置） | 返回 `{"sites":[...],"spider":"..."}` | 当成**一条线路**保留（名字用你填的），不会被丢掉 |
| **TXT** | 每行一条地址，`名字,地址` 也行 | 按行提出链接，行内文字当名字 |

输出就是你所有源的合集（多仓格式），播放器填这一个地址后，看到的是一个线路列表。
同一条地址在多个源里重复出现时，只保留一条。

### 三个必须知道的坑

1. 公开仓库 **60 天没有任何提交**，GitHub 会自动禁用定时任务 → 去 `Actions` 页点 `Enable workflow`（改一次 `sources.json` 也能恢复）。
2. 仓库必须保持 **Public**：Private 的 raw 链接要带 token，播放器打不开。
3. 定时任务只读默认分支（本仓库是 `main`）。

---

## 用法二：Cloudflare Workers（备用，源 ≤ 20 个）

1. 打开 `https://dash.cloudflare.com` 注册/登录（免费版不用绑卡）。
2. 左侧进 **Workers & Pages**（部分账号在 **Compute (Workers)** 下）→ **Create application** → **Create Worker** → 起名比如 `agg` → **Deploy**（让选模板就选 Hello World）。
3. 点 **Edit code**，把默认代码全选删掉，粘贴本仓库 `worker/worker.js` 的全部内容。
4. 滚到文件开头的「配置区」，只改这段：

   ```js
   SOURCES: [
     { url: "https://example.com/a.json", name: "source_001" },
     { url: "https://example.com/b.txt",  name: "source_002" },
   ],
   ```

5. 右上角 **Deploy**。地址形如 `https://agg.你的子域.workers.dev`。

| 地址 | 返回 |
|---|---|
| `https://agg.你的子域.workers.dev` | 标准 JSON |
| `…/txt` | 每行一个地址的纯文本 |
| `…/?debug=1` | 附带 meta（源数、条数、耗时、失败数） |
| `…/health` | `ok`，探活 |

以后改源：Edit code → 改 `SOURCES` → Deploy，十几秒生效。

---

## 怎么把这个地址填进云仓 / 播放器

### 1）播放器（TVBox 系 / NZ 定制包）

设置 → 配置地址（有的叫「接口」「订阅」）→ 粘贴上面的地址 → 确定 → 回首页。

输出本来就是 TVBox 的**多仓格式** `{"urls":[{name,url}]}`，播放器会列出线路列表，
**每一条就是你源里的一个 `name`**，点进去再选具体配置。`failed`、`meta` 是额外字段，播放器会忽略。
`name` 为空的条目会显示成地址或「未命名」，所以源里尽量带名字。

### 2）云仓（自己的配置仓库 / 构建流程）

- **当一个多仓条目挂上去**（改动最小）：在现有多仓 JSON 里加一条

  ```json
  {"urls":[{"name":"聚合","url":"https://raw.githubusercontent.com/nzsm/agg/main/dist/urls.json"}]}
  ```

- **当上游输入源**：让生成脚本第一步先抓这个地址，把返回的 `urls` 当成待合并的源列表，后面照旧去重合并。

---

## 配置参数（`worker.js` 与 `build.mjs` 里同名同义）

| 参数 | 默认 | 说明 |
|---|---|---|
| `SOURCES` / `sources.json` | 占位符 | 源地址 + 显示名 |
| `INPUT_URL` | 空 | 源列表放在远程文件时填它（返回 `{"urls":[...]}`），填了就不用 `SOURCES` |
| `TIMEOUT_MS` | `15000` | 单个源超时 15 秒 |
| `RETRY` | `1` | 失败重试 1 次 |
| `CONCURRENCY` | `10` | 并发上限（Worker 免费版实际同时出网连接被压到 6 条） |
| `MAX_DEPTH` | `1` | 1 = 把源文档里的 `urls` 全部提出来（一层递归）；2 = 再把条目当配置抓一层（多仓套多仓用，源多别开） |
| `CACHE_SECONDS` | `300` | 返回给播放器的缓存秒数，0 = 不缓存（仅 Worker） |
| `KEEP_SINGLE` | `true` | 源是单仓（带 `sites`/`lives`/`spider`）时，当成一条线路保留；关掉就会丢弃这类源 |
| `STRIP_PROXY` | `true` | 剥掉中转前缀（`gh-proxy.com` / `ghfast.top` 等），输出真实地址；设 `false` 则原样保留 |

## 处理规则

1. `github.com/…/blob/…` 自动改成 `raw.githubusercontent.com/…`
2. 去首尾空格/换行/零宽字符/包裹引号，去 `#` 锚点，去悬空 `?`、`&`
3. 只接受 http/https，15 秒超时，失败重试 1 次
4. 并发抓取，最多同时 10 个
5. 优先按 JSON 解析 `urls` 数组；解析不了就按行正则提 http 链接
6. 递归解析一层：`{"data":{"urls":[...]}}`、`{"urls":[{"name":"x","urls":[...]}]}` 都能挖出来
7. 剥中转前缀：`https://某个中转站/https://github.com/...`、`https://某个中转站/github.com/...` 都还原成真实地址，
   判据是「地址里又套了一个地址」这个结构，不认具体中转域名（`STRIP_PROXY`，默认开）
8. 兼容播放器配置的写法：`//` 行注释、`/* */` 块注释、尾逗号、字符串里的裸换行都能吃
9. 按规范化 URL 去重（协议/域名小写、去默认端口、去结尾斜杠、去锚点；查询串保留）
10. 抓取失败的源单独进 `failed`，不影响其它源出结果
11. 纯文本解析，无 `eval` / `new Function`
12. 不筛选内容，`name` 原样保留（只容忍 `name`/`Name`、`url`/`Url`/`URL` 大小写差异）

几条防御：

- 以 `#` 或 `//` 开头的整行当注释跳过；
- 某地址如果是**单仓**（带 `sites` / `lives` / `spider`），不拆它的站点，把整条当成一条线路保留（`KEEP_SINGLE`）——
  只要带 `sites` 就优先按单仓判定，哪怕它某个字段里还藏着 `urls` 也不当多仓拆；
- 返回内容是网页（HTML，含 JS 反爬验证页）时判失败，不执行脚本、不硬抠里面的链接；
- 抓源不顺利时按顺序换取法：`429`/`5xx` 多退避两次 → 同一地址加时间戳绕 CDN 坏缓存 →
  GitHub raw 地址再走一次 jsDelivr 镜像。备用取法只用来"把源抓回来"，输出里的 URL 仍是你给的地址，
  不会变成镜像地址。

## 手改 sources.json 不用怕

`build.mjs` 读 `sources.json` 是容错的，按顺序尝试：

1. 标准 JSON；
2. 去掉 `//` 注释、`/* */`、尾逗号、字符串里的裸换行（网页编辑器里粘贴最常见的就是这种）；
3. 结构彻底坏了，按 `"url"` 和同一个 `{}` 里的 `"name"` 成对抠；
4. 连 JSON 外壳都没有：一行一个链接也能用，`name` 自动取域名。

只要日志里出现「sources.json 不是标准 JSON（jsonc/lines），已按容错方式读出 N 条」，就说明它自动救回来了，不影响结果。

## 排错

| 现象 | 原因 / 怎么办 |
|---|---|
| `failed` 里 `HTTP 403` / `401` | 源站挡 UA 或要登录，换地址 |
| `failed` 里 `timeout 15000ms` | 源站慢或挂了，换地址，或调大 `TIMEOUT_MS` |
| 输出里还带 `gh-proxy.com` / `ghfast.top` 之类的头 | 把 `STRIP_PROXY` 设成了 `false`，改回 `true` 即可 |
| `failed` 里 `返回的是网页(HTML)不是配置` | 那个地址是 JS 反爬验证页，本工具不执行脚本，抓不到；换直链或删掉这条 |
| 某源「抓到但 0 条」 | 它返回的既不是多仓也不是播放器配置（比如一个 HTML 网页），或你把 `KEEP_SINGLE` 关了 |
| Worker 报 `Error 1102` | CPU 超 10ms，源太多，切 Actions |
| Worker 报 `Too many subrequests` | 单次请求超 50 次子抓取，源太多，切 Actions |
| Actions 跑完没有 `dist/` | 源还是占位符，或所有源都失败（看运行日志） |
| raw 链接 404 | 仓库被改成 Private、分支不是 `main`、或 `dist/` 还没生成 |
| Actions 不自动跑 | 60 天没活动被停用，或 workflow 不在默认分支 |

## 免费额度

- Cloudflare Workers 免费版：每天 10 万次请求、每次 10ms CPU、单次请求最多 50 次子抓取、最多 6 条并发出网连接。
- GitHub Actions：公开仓库的 `ubuntu-latest` 标准 runner 不计费，定时任务免费。
