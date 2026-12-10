# 选型：Pages 还是 Workers

核实日期：2026-12-10（CLI 一节按 `cf` 1.0 GA 与实测重写）。价格和额度会变，引用前重新核对官方页面。

> 平台层选型（GitHub Pages / Cloudflare Pages / Cloudflare Workers / Vercel / Netlify / Render 的首选 / 备选 / 不推荐）先走 SKILL.md 第 2 步和 `scripts/select-platform.mjs`；候选数据源是 `references/platform-matrix.json`。本文只负责 Cloudflare 家族内部的 Pages vs Workers。目标用户含中国大陆时，先读 `references/mainland-china-access.md`。
>
> 矩阵里 `cloudflare-pages` 与 `cloudflare-workers` 是两个独立条目：Pages 是静态托管 + Pages Functions；Workers 是 Workers Static Assets / SSR / API，不是 Pages 的别名。静态站默认 Pages；新 SSR / 全栈优先 Workers；已有 Pages 且 Functions 运行正常时不强制迁移。Vercel 也区分 Hobby 与 Pro，商业项目不能使用 Hobby。

## 0. 矩阵数据与代码策略

- **矩阵数据**：`references/platform-matrix.json` 记录平台能力、免费/付费额度、`render_support`、`selection_pools`、`commercial_use`、自定义域名、大陆风险证据等级和迁移说明。
- **代码策略**：`platform-matrix.mjs` 保留五个核心平台、预算/使用性质/地域排序、既有部署保留、首选/备选/不推荐规则。不要把策略伪装成平台能力数据。
- **新增平台**：在矩阵里加条目并声明 `selection_pools`（static / ssr / long-running / database-auth），校验和测试会覆盖；不再需要修改多份硬编码平台列表。
- **能力边界**：`render_support` 只表示平台大类能力，不等于所有框架、运行时、数据库和依赖都兼容；实际项目仍要做运行时和构建验证。

## 1. 默认值已经变了

Cloudflare 的 Pages 文档顶部现在写着：

> Workers supports most Pages use cases and offers a broader feature set. It is Cloudflare's primary platform for building applications. Start new projects with Workers.

落到实践：

- **新项目** → 默认推荐 Workers。
- **已有 Pages 且运行正常** → 保留。Pages 仍在支持，官方文档没有强制迁移期限。
- **纯静态站** → Workers 也能托管；Pages 仍然赢在零配置 Git 部署，以及 DNS 不在 Cloudflare 的子域。

这里的“新项目默认 Workers”是 Cloudflare 对应用的官方建议；本技能的平台层对纯静态站仍默认 Pages，新 SSR / 全栈优先 Workers。两者不矛盾：先按渲染模式和后端需求选产品，再按免费层和 Git 集成做取舍。

不要把“纯静态 → Pages”说成平台规则。它只是一个取舍。

### 1.1 识别脚本给的是候选，不是结论

`detect-project.mjs` 输出的是 `target.candidates` 和 `confidence`，不是“必须用哪个”：

- `confidence: high` 只来自现有配置文件或硬阻断：Wrangler 配置（已有 `main`/`assets` → Workers；已有 `pages_build_output_dir` → Pages）、`cloudflare.config.ts`（→ Workers，cf 只能部署到 Workers）；
- `confidence: medium` 是“按项目类型推断”，静态站和 SPA 通常同时给出 `pages` 和 `workers`；
- `confidence: low` 表示没识别出来，先问清楚。

框架名不能单独决定平台。Vite、React、Vue、Jekyll 的产物都是静态资源，两个产品都能托管；真正决定的是下面 1.2 的三个问题。

### 1.2 三个问题定平台

按顺序问，先有答案的优先：

1. **域名的 NS 在不在 Cloudflare？** 不在，又要用 apex 域名 → 基本只能 Pages（Workers 要求 NS 托管；Pages 的子域可用外部 CNAME）。
2. **要不要零配置 `git push`？** 要 → Pages 的 Git 集成更省事；不介意维护 Wrangler 配置 → Workers 也行。
3. **以后要不要 Cloudflare 侧后端？** 要 D1/DO/Queues/Cron → 直接 Workers；后端在 Supabase/自建 API → 只迁前端，Pages 够用。

三个都答不上来时，不要把候选写成结论；在计划里留“待确认”，先部署到预览地址验证。

## 2. 决策表

| 情况 | 推荐 | 原因 |
|---|---|---|
| 已有 Pages，没有阻塞问题 | 留在 Pages | 迁移有成本，用户无感知收益 |
| 新静态站，域名 NS 在 Cloudflare | Workers + Static Assets | 官方默认；以后加 API 不用换平台 |
| 新静态站，DNS 在外部，用子域 | Pages | 外部 CNAME 可用；Workers 要求 NS 在 Cloudflare |
| 新静态站，要零配置 `git push` | Pages | 不用维护 Wrangler 配置 |
| Vite / React / Vue SPA | 两者都可 | HashRouter：static + 404.html；BrowserRouter/history：Pages `_redirects` 或 Workers `not_found_handling` |
| 静态前端 + Supabase / Firebase | 两者都可，只迁前端 | 不要默认迁后端 |
| 需要 D1/KV/R2/DO/Queues/Cron | Workers | Pages Functions 能绑 KV/D1/R2，但没有 DO/Queues/Cron 和完整可观测性 |
| Next.js SSR/ISR | Workers + vinext 或 OpenNext | 除非应用允许静态导出 |
| Express/Nest/Fastify API | 运行时兼容则 Workers | 先查原生模块、`fs`、长驻任务 |
| 原生模块、`node:fs`、ffmpeg、Puppeteer | 不适合直接迁 | 保留原主机、用 Containers，或替换依赖 |
| 长驻进程 / WebSocket 服务 | Workers + Durable Objects，或保留原主机 | Workers 是请求级；DO 负责有状态协调 |

## 3. 硬约束

### 域名

- **Pages**：apex 域名必须是 Cloudflare 上的 zone（NS 指向 Cloudflare）。子域可以用外部 DNS 的 CNAME 指向 `<project>.pages.dev`；但必须先在 Pages 里添加域名，再去加 CNAME。顺序反了会 522。
- **Workers**：自定义域名要求域名的 NS 在 Cloudflare；没有外部 CNAME 这条路。
- 有 CAA 记录时，必须允许 Cloudflare 的 CA 签发证书，否则证书申请失败。

这一条经常直接决定选型。推荐之前先问 DNS 托管在哪。

### 静态资源限制（数值相同，启用条件不同）

| 限制 | Free | Paid |
|---|---|---|
| 单次部署文件数 | 20,000 | 100,000 |
| 单文件大小 | 25 MiB | 25 MiB |
| Pages 自定义域名 / 项目 | 100 | 250（Pro）、500（Business） |
| Pages 构建次数 / 月 | 500，1 并发 | 5,000 / 5（Pro）、20,000 / 20（Business） |
| Pages 构建超时 | 20 分钟 | 20 分钟 |

两个产品的数值相同，**启用条件不同**，不能混为一谈：

| 部署目标 | 放宽到 100,000 的条件 | 依据 |
|---|---|---|
| **Pages** | 项目设置里加 `PAGES_WRANGLER_MAJOR_VERSION=4`，并用 Wrangler v4 构建 | 官方 Pages Limits。该环境变量是 **Pages 专属** |
| **Workers + Static Assets** | Wrangler **>= 4.34.0**（完整版本号） | 官方 Workers Limits → Static Assets 注释：「To use the increased file count limits in Wrangler, you must use version 4.34.0 or higher」。**不需要** Pages 的环境变量 |
| **Workers，用 `cf` 部署** | 无 Wrangler 版本门槛（显式 `--plan paid` + `--target workers --cli cf`） | 同一句官方注释把 4.34.0 限定在「in Wrangler」；cf 直接写 Build Output、不经 Wrangler |
| **Pages，用 `cf` 部署** | 不适用：cf 不能部署旧版 Pages（实测报 `Legacy Pages is not supported`），`--cli cf --target pages` 直接判冲突 | `references/cf-cli.md` §6 |
| 目标未知 | 不放宽 | 不知道该套用哪套条件 |

`check-build.mjs` 默认按 Free 20,000 检查；只有显式 `--plan paid` **且** `--target pages|workers` 指明目标、对应证据齐全，才按 100,000 检查：

- `--target pages`：核对 Wrangler 主版本 >= 4 + `PAGES_WRANGLER_MAJOR_VERSION=4`。
- `--target workers`：按点分数字比较 Wrangler >= 4.34.0（`4.9.0` 比 `4.34.0` 旧；只给主版本 `4` 不够；`4.x`、预发布标签等无法解析的版本一律视为未确认）。
- 不传 `--target`：即使两样证据都给了也不放宽。

证据不足会自动退回 20,000 并给 `warn`，结果里写明生效上限、目标、依据与原因。`--wrangler-version` / `--pages-wrangler-major` 可显式提供，也从 CI 环境变量与项目 `package.json` 读取；控制台里的账号套餐与 Pages 项目设置本地看不到，仍需人工确认。

### Workers 运行时限制

| 限制 | Free | Paid |
|---|---|---|
| 请求 | 100,000/天 | 1,000 万/月，超出 $0.30/百万 |
| 每次调用 CPU | 10 ms | 含 3,000 万 CPU 毫秒，超出 $0.02/百万；单次上限 5 分钟（默认 30 秒） |
| Worker 包大小（未压缩） | 64 MiB | 64 MiB |
| 每次调用子请求 | 50 | 10,000（最高可配到 1,000 万） |
| 每个 Worker 环境变量 | 64 | 128 |
| 每个 isolate 内存 | 128 MB | 128 MB |

静态资源请求在两个产品上都不计费。

### 套餐与成本档（选型时就要给）

| 方案 | 套餐要求 | 成本档 | 备注 |
|---|---|---|---|
| Pages 静态 / Workers 静态资源 | 免费 | $0 | 多数静态站到这一步就够 |
| Workers + D1 / KV / R2 | 免费额度起 | $0 起，超额按量 | R2 首次使用要走一次 checkout |
| Workers Paid | 付费订阅 | $5/月 起 | 更高 CPU / 子请求额度 |
| Containers | **产品要求：Workers Paid** | $5/月 起 + 用量 | 免费计划不可用；镜像需 linux/amd64。**仅本地构建/推送镜像时需要 Docker**；预构建镜像/CI/Workers Builds 不强制本机 Docker |
| Hyperdrive | 查现行定价页 | 按量 | 加速外部 Postgres，不等于托管 Postgres |

> **区分两件事**：Cloudflare Containers 的**产品要求**是 Workers Paid；本地 Docker 只是“本地构建/推送镜像”的**环境要求**。如果用户没有本地 Docker，先判断能否用预构建镜像或 CI/Workers Builds 构建，不要直接排除 Containers。

**Cloudflare 没有托管 Postgres**：D1 是 SQLite（Workers binding），外部 PG 要么保留外部服务，要么换数据库。运行时兼容性、ORM × 驱动组合、构建环境与止损线见 `references/runtime-compat.md`。

### 存储免费额度

| 产品 | 免费额度 | 备注 |
|---|---|---|
| KV | 10 万读/天、1,000 写/天、1,000 删/天、1,000 list/天、1 GB | 最终一致 |
| D1 | 500 万行读/天、10 万行写/天、**单库 500 MB**、账号 5 GB、10 个库 | 付费单库 10 GB；单库单线程 |
| R2 | 10 GB-month、100 万 Class A、1,000 万 Class B | 出站免费；IA 有 30 天最短存储期 |
| Hyperdrive | 10 万次查询/天 | 连接现有 Postgres/MySQL |
| Queues | 1 万次操作/天 | 超出需要 Workers Paid |

## 4. 部署方式

| 目标 | Git 集成 | CLI / CI |
|---|---|---|
| Pages | 控制台 Git 集成，按分支预览 | `wrangler pages deploy <dir>`（**Pages 只能用 wrangler 部署**；cf 的 `pages deploy` 已被官方禁用）；Direct Upload 之后不能转 Git |
| Workers | Workers Builds（GitHub/GitLab/Artifacts），有预览，日志保留 90 天 | `wrangler deploy`（Wrangler 项目）或 `cf deploy` / `cf build` + `cf deploy --prebuilt`（cf 项目） |

Pages 的 Direct Upload 和 Workers 的 CLI 可以和现有 Git 流程共存，但只能有一条生产部署路径。不要让两个 workflow 同时部署同一个项目。

## 5. CLI 选择：项目跟着配置走，不是二选一

`cf` 已于 **2026-12-08 发布 1.0 GA**，官方称其为所有项目（新的和已有的）的默认推荐 CLI；此前“beta 期间不要放进生产 CI”的结论**作废**。但这不等于全面替换 wrangler：

| 项目状态 | 用什么 | 说明 |
|---|---|---|
| 有 `cloudflare.config.ts` | `cf` | `cf dev` / `cf build` / `cf deploy` / `cf previews deploy` |
| 只有 `wrangler.*` | `wrangler` | dev/build/deploy 继续用 wrangler；cf 只用于资源/账号类命令 |
| 都没有 | `cf` | `cf init` 会写文件，必须用户同意 |

**红线**：只有 Wrangler 配置的项目里跑 `cf dev/build/deploy`，cf 会生成忽略 Wrangler 的配置，并可能改写 `package.json`、lockfile、`vite.config.ts`；无终端或 CI 下**不询问直接改**（实测：纯静态目录跑 `cf deploy` 会生成 `.cloudflare/`，退出码 0）。要迁移先 `cf migrate --dry-run`，确认后再 `cf migrate`。

**凭据也独立**：`cf` 不复用 Wrangler 登录，反之亦然。一个项目只用一套 CLI 部署，混用会出现「本机明明登录了却部署失败」。命令细节、`whoami` 的坑、Build Output 结构见 `references/cf-cli.md`。

## 6. 什么时候应该拒绝迁移

出现以下任一情况，要明确说“不适合”，并给替代方案：

- 依赖 Workers 没有对应实现的 Node 原生模块，且无法替换。
- 运行时硬冲突（WASM 运行时动态编译、ORM 打包链路、适配器版本不匹配）——先查 `references/runtime-compat.md`，不要靠反复构建去试。
- 需要完整可写持久本地盘，且不接受 R2/外部存储（Containers 默认盘临时；Snapshot 仍 Public Beta，仅 `durable_object` 策略可用，`default` 策略不能创建/恢复；快照不可变、绑定镜像版本，30 天 TTL；见 https://developers.cloudflare.com/containers/guides/snapshots/ ）。
- 需要常驻集群、自动伸缩或原始 TCP/UDP 入站，Workers 不承载，Containers 也不适合。
- 数据库不能迁 D1/Hyperdrive，且外部数据库延迟不可接受。
- 域名不能迁 NS，而目标是 Workers。
- 站点文件数超过**当前套餐生效上限**（Free 20,000；Pages 付费需 Wrangler v4 + `PAGES_WRANGLER_MAJOR_VERSION=4`；Workers 付费用 wrangler 需 Wrangler >= 4.34.0、用 cf 则无版本门槛，才是 100,000）或有单文件超过 25 MiB，且用户不接受 R2。
- 用户只是“想用新的”，没有具体问题要解决。

替代方案：保留原主机、用 Cloudflare 做代理/CDN、只迁静态前端。

## 来源

- Pages 概览（官方“新项目从 Workers 起步”原文）：https://developers.cloudflare.com/pages/
- Pages 限制：https://developers.cloudflare.com/pages/platform/limits/
- Workers 限制：https://developers.cloudflare.com/workers/platform/limits/
- Workers 定价：https://developers.cloudflare.com/workers/platform/pricing/
- Containers 镜像/预构建：https://developers.cloudflare.com/containers/guides/image-management/
- D1 限制：https://developers.cloudflare.com/d1/platform/limits/
- R2 定价：https://developers.cloudflare.com/r2/pricing/
- Pages 自定义域名：https://developers.cloudflare.com/pages/configuration/custom-domains/
- `cf` 1.0 GA 公告：https://developers.cloudflare.com/changelog/post/2026-12-08-general-availability/
- `cf` 概览：https://developers.cloudflare.com/cf/
- `cf` 与 Wrangler 的关系：https://developers.cloudflare.com/cf/wrangler/
