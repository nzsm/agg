# 多源配置地址聚合器

把一批「源地址」（JSON 或 TXT，内容是 url + name 列表）自动抓取 → 解析 → 合并 → 去重，
输出一个统一的多仓 JSON。全程只做文本解析，不执行任何来源的脚本。

输出格式：

```json
{"urls":[{"name":"","url":""}],"failed":[{"src":"","err":""}]}
```

## 0. 先看这里：用哪套？

| 源数量 | 用哪套 | 原因 |
|---|---|---|
| **≤ 20 个** | **Cloudflare Workers**（推荐，先上这个） | 部署 3 分钟、不花钱、改了立刻生效 |
| 20 个以上 | GitHub Actions 定时生成静态 JSON | Worker 免费版单次请求最多 50 次子抓取（失败重试算 2 次），且同时出网连接被压到 6 条，源一多就会超限或变慢 |

两套代码逻辑完全一样（同一份解析/去重/容错），只是运行位置不同：

```
多源聚合器/
├── README.md                ← 本文件
├── worker/
│   └── worker.js            ← 方案一：整个 Worker 就这一个文件，直接粘贴
└── actions/
    ├── sources.json         ← 方案二：源列表
    ├── build.mjs            ← 方案二：抓取合并脚本（Node 20，零依赖）
    └── aggregate.yml        ← 方案二：定时任务，放到仓库 .github/workflows/aggregate.yml
```

---

## 方案一：Cloudflare Workers（≤ 20 个源，推荐）

### 部署步骤（浏览器里点，全程不用装任何东西）

1. 打开 `https://dash.cloudflare.com` 注册/登录（邮箱即可，**免费版不用绑卡**）。
2. 左侧菜单进 **Workers & Pages**（部分账号在 **Compute (Workers)** 下面）。
3. 点 **Create application** → **Create Worker** → 给个名字，比如 `agg` → **Deploy**。
   （如果它先让你选模板，就选 **Hello World**。）
4. 部署完点 **Edit code**（编辑代码）。把编辑器里默认的示例代码 **全选删掉**。
5. 打开本仓库的 `worker/worker.js`，**整份复制粘贴**进去。
6. 往上滚到文件开头的「配置区」，只改这一段：

   ```js
   SOURCES: [
     { url: "https://example.com/a.json", name: "source_001" },
     { url: "https://example.com/b.txt",  name: "source_002" },
   ],
   ```

   换成你自己的源地址，`name` 随便起（播放器里就显示这个名字）。数量控制在 20 个以内。
7. 右上角 **Deploy**（部署）。
8. 部署成功后页面会给一个地址，形如 `https://agg.你的子域.workers.dev`，浏览器直接打开：

   - 看到 `{"urls":[...],"failed":[]}` → 成功。
   - 看到 `{"urls":[],"failed":[{"src":"...","err":"..."}]}` → 源抓不到，看下面「排错」。

> 以后改源：回到 Worker → Edit code → 改 `SOURCES` → Deploy，十几秒生效。

### 这个 Worker 提供的地址

| 地址 | 返回 |
|---|---|
| `https://agg.你的子域.workers.dev` | 标准 JSON（给播放器/云仓用） |
| `https://agg.你的子域.workers.dev/txt` | 每行一个地址的纯文本 |
| `https://agg.你的子域.workers.dev/?debug=1` | 附带 meta（源数量、条数、耗时、失败数），排查用 |
| `https://agg.你的子域.workers.dev/health` | 返回 `ok`，探活用 |

---

## 方案二：GitHub Actions 定时生成静态 JSON（> 20 个源）

思路：GitHub 每 6 小时跑一次脚本，把结果写成 `dist/urls.json` 再提交回仓库，
播放器直接读这个静态文件的 raw 地址。免费、无需服务器、源数量无上限。

### 部署步骤

1. 登录 `https://github.com` → 右上角 **+** → **New repository**。
2. 仓库名随便，比如 `my-agg`；可见性必须选 **Public**。
   （Private 仓库的 raw 链接需要带 token，播放器打不开，别选。）
3. 勾上 **Add a README file** → **Create repository**。
4. 在仓库首页点 **Add file** → **Upload files**，把这两个文件传到仓库根目录：

   - `actions/sources.json`
   - `actions/build.mjs`

   然后 **Commit changes**。
5. 再点 **Add file** → **Create new file**，文件名输入框里打：

   ```
   .github/workflows/aggregate.yml
   ```

   （输入 `.github/` 时 GitHub 会自动建目录，看到路径变成 `.github / workflows /` 就对了）
   把 `actions/aggregate.yml` 的内容整个粘进去 → **Commit changes**。
6. 给 Actions 写权限：**Settings** → 左侧 **Actions** → **General** → 滚到最下面
   **Workflow permissions** → 选 **Read and write permissions** → **Save**。
7. 点仓库顶部 **Actions** 标签 → 左侧选 **aggregate** → 右侧 **Run workflow** → 绿色按钮。
8. 等 1～2 分钟，列表里出现绿色对勾就是跑完了。回仓库首页，会多出一个 `dist` 目录，
   里面有 `urls.json`。点开它，右上角点 **Raw**，浏览器地址栏里那一串就是你的最终地址。
9. 之后它每 6 小时自动更新一次。

### 填源

编辑仓库根目录的 `sources.json`（点开 → 右上角铅笔图标改 → Commit），改完会自动触发一次运行：

```json
{
  "urls": [
    { "url": "https://example.com/a.json", "name": "source_001" },
    { "url": "https://example.com/b.txt", "name": "source_002" }
  ]
}
```

### 最终访问地址

```
https://raw.githubusercontent.com/<用户名>/<仓库名>/main/dist/urls.json
```

例：`https://raw.githubusercontent.com/abc/my-agg/main/dist/urls.json`

> 还有 `dist/urls.txt`（每行一个地址），需要纯文本的场合用它。

### 两个必须知道的坑

- **60 天不动会被停用**：公开仓库 60 天没有任何提交，GitHub 会自动禁用定时任务。
  到时去 Actions 页面点 **Enable workflow** 就好（改一次 `sources.json` 也能恢复）。
- **定时会晚几分钟**：GitHub 的 cron 是排队执行的，整点前后会延迟，属正常。

---

## 怎么把这个地址填进云仓 / 播放器

### 1）播放器（TVBox 系 / NZ 定制包）

配置地址 →（设置 / 接口 / 订阅）→ 粘贴上面的地址 → 确定 → 回首页。

因为输出本来就是 TVBox 的**多仓格式**（`{"urls":[{name,url}]}`），播放器会把它当成一个「多仓」，
列出各条线路 —— **每一条就是你源里的一个 `name`**，点进去再选具体配置。

`failed`、`meta` 这些额外字段播放器会直接忽略，不影响加载。
`name` 为空的条目在列表里会显示成地址或「未命名」，所以源里尽量带 `name`。

### 2）云仓（你自己的配置仓库 / 构建流程）

两种接法，任选：

- **当一个多仓条目挂上去**（改动最小）：在你现有的多仓 JSON 里加一条

  ```json
  {"urls":[{"name":"聚合","url":"https://agg.你的子域.workers.dev"}]}
  ```

- **当上游输入源**：让生成脚本（比如你的 `rose_sync`）第一步先抓这个聚合地址，
  把它返回的 `urls` 当成待合并的源列表，后面照旧去重合并。

---

## 配置参数（两个文件里同名同义）

| 参数 | 默认 | 说明 |
|---|---|---|
| `SOURCES` / `sources.json` | 占位符 | 源地址 + 显示名 |
| `INPUT_URL` | 空 | 源列表放到远程文件时填它，返回 `{"urls":[...]}`；填了就不用 `SOURCES` |
| `TIMEOUT_MS` | `15000` | 单个源超时 15 秒 |
| `RETRY` | `1` | 失败重试 1 次 |
| `CONCURRENCY` | `10` | 并发上限（Worker 免费版实际同时出网连接被压到 6 条，属正常） |
| `MAX_DEPTH` | `1` | 1 = 把源文档里的 `urls` 全部提出来（一层递归）；2 = 再把条目当配置抓一层，多仓套多仓时用它，但源多别开 |
| `CACHE_SECONDS` | `300` | 返回给播放器的缓存时间（秒），0 = 不缓存 |

## 处理规则（代码里就是这么做的）

1. `github.com/.../blob/...` 自动改成 `raw.githubusercontent.com/...`
2. 去首尾空格/换行/零宽字符/包裹引号，去 `#` 锚点
3. 只接受 http/https，15 秒超时，失败重试 1 次
4. 并发抓取，最多同时 10 个
5. 优先按 JSON 解析 `urls` 数组；解析不了就按行正则提 http 链接
6. 递归解析一层：`{"data":{"urls":[...]}}`、`{"urls":[{"name":"x","urls":[...]}]}` 都能挖出来
7. 按规范化 URL 去重（协议/域名小写、去默认端口、去结尾斜杠、去锚点；查询串保留）
8. 抓取失败的源单独进 `failed`，不影响其它源出结果
9. 纯文本解析，无 `eval` / `new Function`
10. 不筛选内容，`name` 原样保留（只容忍 `name`/`Name`、`url`/`Url`/`URL` 的大小写差异）

另外两条防御：以 `#` 或 `//` 开头的整行当注释跳过；如果某个地址返回的是播放器自己的配置
（带 `sites` / `lives` / `spider`），判定为「不是多仓」，记 0 条而不是把几百个站点 api 抓进来。

## 排错

| 现象 | 原因 / 怎么办 |
|---|---|
| `failed` 里 `HTTP 403` / `401` | 源站挡 UA 或要登录，换地址 |
| `failed` 里 `timeout 15000ms` | 源站慢或挂了，换地址，或把 `TIMEOUT_MS` 调大 |
| 某源「抓到但 0 条」 | 它返回的是播放器配置（`sites`）不是多仓，不是它的活；换一个多仓地址 |
| Worker 报 `Error 1102` | CPU 超 10ms，说明源太多，切方案二 |
| Worker 报 `Too many subrequests` | 单次请求超 50 次子抓取，源太多，切方案二 |
| raw 链接 404 | 仓库是 Private、分支不叫 `main`、或 `dist` 还没生成（先手动跑一次） |
| Actions 不自动跑 | 60 天没活动被停用，或 workflow 文件不在默认分支 |

## 免费额度

- Cloudflare Workers 免费版：每天 10 万次请求、每次 10ms CPU、单次请求最多 50 次子抓取、最多 6 条并发出网连接。一个播放器一天拉几次，完全用不完。
- GitHub Actions：公开仓库的 `ubuntu-latest` 标准 runner 不计费，定时任务免费。
