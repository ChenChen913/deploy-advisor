# deploy-advisor 项目审查与改进计划

审查日期为 2026-12-18，基线为 [main · 592421e](https://github.com/ChenChen913/deploy-advisor/tree/592421e8e9085e027f470d1566d06962b3772578)。本次只增加报告和[复现脚本](./reproduce.mjs)，未改动部署逻辑。

## 结论与使用建议

**适合在人工复核下做静态站选型、预览检查和迁移准备。暂不建议让自动化根据首选平台或退出码 0 直接放行生产。** 最值得先修的两件事是让运行条件约束平台推荐，以及让验收结果明确区分已验证、部分验证和失败。现在增加平台数量会扩大这两处误判的影响面。

| 场景 | 评价 | 使用前提 |
|---|---|---|
| 静态站、SPA、SSG | 当前最成熟 | 核实构建目录和路由，逐项查看产物比对覆盖数与警告 |
| SSR、API、常驻进程 | 可用于初筛 | 复核运行时、进程模型、数据库与认证。SSR 构建检查会跳过，常驻需求可能被已有部署状态覆盖 |
| 跨平台迁移 | 可作为人工清单 | 核对目标平台、套餐和 `degraded`，预览通过后仍要单独确认 DNS 与回滚 |
| 全自动发布 | 暂缓 | 先补齐下文 P1 用例，再让 CI 按结构化验收结果决定是否放行 |

**值得保留的设计**

- 17 个零第三方运行时依赖的 Node ESM 脚本将检测、选型、迁移和验收分开，适合在不同 Agent 客户端里调用。矩阵含 10 个条目，其中 5 个标为核心。条目包含套餐和后端产品，不能直接理解成 10 个独立云厂商。
- 检测结果保留证据与置信度。选型考虑商业用途和已有部署。迁移计划区分用户提供、推断与验证，并独立保留 DNS 确认和回滚步骤。
- 回环 HTTP/TLS、真实浏览器差分和故障用例给出了可重跑的证据。此次测试最明显的空白在脚本衔接和约束组合，单纯增加同类断言的收益较小。

## 实测范围

在 macOS arm64 上从同一个 Git 提交分别导出干净副本，运行 `node tests/run-tests.mjs`，将每个版本的 Node 同时放在 PATH 首位。测试使用模拟 CLI、临时目录和回环服务，探针部分会尝试未认证的 Cloudflare 网络请求。未对用户账号做真实部署，未切换域名、写入数据库、验证生产权限或测量中国大陆可达性。

| 测试环境 | 结果 | 解释 |
|---|---|---|
| Node 24.22.0 | **860/860** | 通过现有完整套件，建议作为近期 CI 基准 |
| Node 24.12.0 | 859/860 | `cf` 成功场景断言失败，低于脚本写定的版本门槛 |
| Node 26.11.1 | 859/860 | 同上，项目对 26 系列要求至少 26.12 |
| Node 18.20.8 | 845/860 | 15 项集中在 CLI 探针和预检。无扩展名的测试替身包含 ESM import，本机 Node 18 启动时报模块格式错误，另有上述版本门槛 |
| 结构检查 | 通过 | 原始 SKILL.md 400 行，49 个引用路径 |
| Chrome for Testing 159.0.8154.112，headless shell | **115/115 一致** | 对比仓库自带 115 个 HTML 样例，未重录样本。不能外推为任意 HTML 均等价 |

上面是断言通过数，不能折算成代码覆盖率或线上成功率。仓库的 [tests/last-run.txt](../../tests/last-run.txt) 记录 Windows Node 22.23.2，[tests/results.md](../../tests/results.md) 的环境表写 24.18.1。前者的测试脚本与样例哈希和本提交一致。建议保留每次运行对应的环境与结果，避免把不同运行混作一次。

## 需要优先处理的发现

P1 表示可能推荐不具备所需能力的目标，或把验证缺口标为成功。P2 表示可能误阻断、丢失平台信息或增加维护成本。下方行号均以审查基线为准。

### P1 · 已有部署健康会覆盖运行条件

[platform-matrix.mjs 第 242–289 行](../../scripts/platform-matrix.mjs#L242)先按常驻服务池筛选，随后只检查渲染类型与用途，就把健康的现平台放回候选并移除排除理由。[第 311–326 行](../../scripts/platform-matrix.mjs#L311)又优先选中它。

```sh
node scripts/select-platform.mjs --render api --backend long-running --audience overseas --budget free --usage commercial --existing cloudflare-workers --existing-status healthy --human
```

同一份输出既首选 Workers，又在主要限制里写明无长驻进程。将现有平台改为 `none` 时首选变成 Render Free。固定商业用途、海外、免费优先和健康状态，枚举 10 个矩阵条目 × API、SSR、全栈三种渲染模式，30 组里有 **13 组**首选不在矩阵的常驻服务池。这是特定规则的组合检查，并非用户遇到错误的概率。

**修复与验收**　先判断所需运行能力，再给兼容的现平台保留优先级。不兼容时将“旧站保持在线”和“新增服务部署目标”分开表达。上述 30 组的常驻池外首选应为 0，健康且兼容的 Render 继续保留，原有 Pages Functions 和静态 Workers 的保留用例继续通过。

### P1 · 产物比对缺文件仍显示通过

[verify-deployment.mjs 第 309–355 行](../../scripts/verify-deployment.mjs#L309)仅要求至少一项比对成功且已比对部分无差异。与 [SKILL.md 第 301 行](../../SKILL.md#L301) 及[验收说明](../../references/verification.md#L184)约定的缺失时告警不符。

| 两个线上资源都返回 200 | 当前 artifact 状态 | 预期 |
|---|---|---|
| 本地只有 a.js 且一致 | pass，1/2，退出 0 | warn，明确缺失 b.js |
| 两者均一致 | pass，2/2，退出 0 | pass |
| b.js 内容不同 | fail，退出 1 | fail |

**修复与验收**　任一已比对资源不一致则失败，存在未映射或未取回的资源、零可比对项时告警。仅全部匹配且总数大于零时通过。补测“本地缺失”和“远端无法取回”两条路径。现阶段调用方应同时检查 `compared === total && total > 0`、`mismatched === 0` 和首页验证状态。

### P1 · API 返回损坏的 JSON 或漏写路径时可能放行

[verify-deployment.mjs 第 80 行](../../scripts/verify-deployment.mjs#L80)会丢弃缺值的 `--api`，而[第 881–921 行](../../scripts/verify-deployment.mjs#L881)只在有 `--expect-json` 时解析正文。回环接口返回 200、声明 application/json，正文截断为 `{"ok":`。

- 仅传 `--api /health` 得到 pass、退出 0。加 `--expect-json '{"ok":true}'` 后得到 fail、退出 1。
- 只写 `--api` 后紧跟 `--json`，报告没有 API 检查项，进程退出 0。调用方可能误以为接口已经检查。

**修复与验收**　对每个声明的 JSON 接口解析正文，将子集比较作为可选的第二步。空正文和损坏正文都需明确判定，缺值应在请求前以用法错误退出 2。加测合法 JSON 无预期、错误 JSON 有无预期、多个接口中一个缺值。修复前对关键接口传入明确的预期字段，并核对报告内的路径数量。

### P2 · Cloudflare 预检未统一按项目 CLI 判定

[probe.mjs 第 245–261 行](../../scripts/probe.mjs#L245)只在找不到 Wrangler 时跳过其登录检查，最终把任何 fail 汇总成 blocked。[check-env.mjs 第 229–248 行](../../scripts/check-env.mjs#L229)则按项目 CLI 判定。独立模拟只有 `cloudflare.config.ts` 的项目，Node 24.22.0，cf 已登录，Wrangler 已安装但未登录，网络检查模拟为可达。结果为 probe 退出 2、cf-auth 通过、auth 失败，check-env 却报告 canDeploy=true。

另一个差异在 [check-build.mjs 第 100–112 行](../../scripts/check-build.mjs#L100)。同一最小静态目录传入 `--target pages --cli cf`，免费套餐无冲突提示，付费套餐提示冲突后回退免费，两者均退出 0。该组合与仓库自身的 CLI 约定冲突。

**修复与验收**　共用一处项目配置识别、CLI 必须项与冲突判断。模拟两套工具安装与登录的交叉组合，非目标 CLI 的登录状态不应阻断目标。两种套餐都应明确报告不兼容的 CLI 与目标组合。双配置项目需先确认使用哪套工具。

### P2 · 选型输出不能直接作为迁移输入

[migration-plan.mjs 第 24–36、137–161 行](../../scripts/migration-plan.mjs#L24)只对别名表里的值查询矩阵。`vercel` 可识别，同一目标的矩阵 ID `vercel-hobby` 却变成 `known=false`、`degraded=true`，退出码仍为 0。`netlify-free`、`render-free`、`railway` 和 `fly-io` 也如此。选型支持的 `api` 传给迁移时退出 2。这是接口范围差异，当前通用计划仍会显示降级警告。

**修复与验收**　统一归一化别名和矩阵 ID，再标出哪些目标有专用迁移步骤。对只有通用步骤的平台保留明确提示。枚举所有可作为首选的 ID，检查传给迁移脚本后目标身份不丢失。纯 API 场景应提供专门路径，或在选型阶段明确迁移支持范围。

### P2 · 平台数据与文档存在分歧

- [矩阵第 180 行](../../references/platform-matrix.json#L180) 把 Workers Paid 每次调用子请求数写成 1,000。[运行时说明](../../references/runtime-compat.md#L53)与 [Cloudflare 官方限制](https://developers.cloudflare.com/workers/platform/limits/#subrequests)给出的默认值为 10,000。该字段存在事实偏差，未发现它直接参与本次首选排序。
- [矩阵第 97–99 行](../../references/platform-matrix.json#L97) 把 GitHub Pages 已发布站点 1 GB 写成软限制。[GitHub 官方限制](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits#usage-limits)区分源仓库建议大小、已发布站点最大大小及构建频次的例外。
- 矩阵的 `checked_at` 为 2026-11-20。此次只抽查部分限制。地区访问、价格和其他平台条款均未逐一验证。

**修复与验收**　为易变字段记录单位、适用套餐、默认值或上限、来源锚点和复核日期。相同数字由一份数据生成摘要或加入一致性测试。地区判断应保留样本与时间，不足时显示待验证。

## 建议的合并顺序

| 顺序 | 建议提交范围 | 合并前验证 |
|---|---|---|
| 1 | 测试基线与 CI | 在推送和 PR 运行结构检查与 Node 24.22.0 全套测试。先记录其他版本差异，再修复无扩展名 CLI 替身与写死的成功断言。将运行日志保存为 CI 产物，避免普通测试弄脏工作区 |
| 2 | 平台兼容性 | 先提交复现失败的回归用例，再修正现平台保留逻辑。30 组组合通过，已有兼容项目行为不变 |
| 3 | HTTP 验收 | 分开提交产物覆盖与 API 校验，三种产物场景、损坏正文和缺参全部有断言，浏览器差分仍为 115/115 |
| 4 | CLI 分流与迁移衔接 | 同一配置下 probe 与 check-env 对目标 CLI 的判断一致，套餐不改变 CLI 兼容性。矩阵 ID 往返不降级为未知 |
| 5 | 数据校准与维护 | 核对上述两处限额，补来源与复核日期。按场景拆分 4,007 行测试入口，保留原有一条命令运行方式 |

每次变更建议走独立分支，小批提交并立即推送，经远端分支 SHA 确认后再报完成。主分支保留人工合并。仓库当前未包含 GitHub Actions 工作流，上表为建议，尚未启用。

## 复核命令

在仓库根目录执行。第一条只输出审查样例的实际结果，便于对比修复前后，不计入原有 860 项断言。原始全套测试会覆盖受 Git 跟踪的 `tests/last-run.txt`，建议在独立副本运行。

```sh
node docs/review/reproduce.mjs
node tests/check-skill.mjs
node tests/run-tests.mjs
node tests/browser-diff.mjs
```

浏览器检查需要 Chrome 或 Edge，非标准路径可通过 `CHROME_PATH` 指定。复现脚本只监听本机回环地址并清理自己的临时目录。
