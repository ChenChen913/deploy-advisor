# SPEC：deploy-advisor 适配 Cloudflare CLI（cf）1.0 GA（B 方案）

状态：**审阅稿，未实施**。撰写日期 2026-12-10。本文档只描述要做什么，不改动任何现有文件。

阅读约定：

- 文中引用**已存在**的仓库文件时用 `目录/文件名`；引用**计划新增**的文件时只写文件名并注明所在目录，避免结构自检（`tests/check-skill.mjs`）把尚未存在的路径当成失效引用。
- 事实分两级：**已核实**＝来自 Cloudflare 官方文档或本机文件；**待实测**＝文档未写明或存在冲突，必须先做 Phase 0 才能写进技能。
- 本文档不含本机绝对路径。

---

## 1. 背景与事实基线

Cloudflare 于 2026-12-08 发布 **Cloudflare CLI（`cf`）1.0 GA**，并称其为所有 Cloudflare 项目（新的和已有的）默认推荐 CLI。npm 上 `cf@1.0.0` 已发布（本机 `npm view cf version` 确认）；本机当前既未安装 `cf`，也未安装 `wrangler`。

### 1.1 已核实事实（可写进技能）

| # | 事实 | 影响 |
|---|---|---|
| F1 | `cf` 覆盖整个公开 API，2900+ 条命令，多数由 API schema 生成 | 技能不必硬编码平台细节，可用命令发现机制 |
| F2 | `cf cli search "任务描述"` 本地搜命令、**无需登录**，返回最多 5 条 JSON；`cf schema <命令>` 查 API 路径/参数/body；`cf docs search` 搜实时文档（需联网、不需登录） | Agent 可自助查命令，降低文档过期风险 |
| F3 | 结果 JSON 走 stdout，提示/进度/分页元数据（`result_info:`）走 stderr；失败时非零退出并在 stderr 报错 | 解析必须分离 stdout/stderr，禁止 `2>&1` 后直接 JSON.parse |
| F4 | 每条 API 命令支持 `--dry-run`，打印请求但不发送，**不需要凭据** | 可做免凭据预检 |
| F5 | `cf auth login` / `cf auth whoami` / 命名 profile（`cf auth create|activate|deactivate|delete|list`）；**`cf` 有独立凭据，不复用 Wrangler 登录**；不支持 Global API Key | 现有只查 `wrangler whoami` 的认证判定不完整 |
| F6 | 凭据优先级：`CLOUDFLARE_API_TOKEN` > `--profile` > `CLOUDFLARE_AUTH_PROFILE` > 目录绑定 profile > 默认 profile；账号优先级：`CLOUDFLARE_ACCOUNT_ID` > `cloudflare.config.ts` 的 `accountId` > 唯一账号 | 与现有 probe 的账号判定方向一致，但多出 profile 与 config 两条来源 |
| F7 | `cf` 会从 `.env` / `.env.local` / `.env.<MODE>` 读取 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_ZONE_ID`、`CLOUDFLARE_COMPLIANCE_REGION`、`CLOUDFLARE_ACCESS_CLIENT_ID/SECRET`、`CLOUDFLARE_DEPENDENCIES_INSTRUMENTATION` | 必须补"不打印 `.env` 内容"的规则 |
| F8 | 项目配置从 `wrangler.jsonc/toml` 迁到 TypeScript 的 `cloudflare.config.ts`；`mode` / `isPreview` 取代 `env` 块；`cf migrate --dry-run` → `cf migrate` 一条命令转换 | 现有模板与 detect 逻辑只认 wrangler 配置 |
| F9 | `cf build` 写标准化产物到 `.cloudflare/output/v1/`，`cf deploy --prebuilt` 部署同一产物；`--mode` 必须与产物记录一致，否则上传前就停止 | 新增"构建一次、部署同一产物"的可验证链路 |
| F10 | `cf deploy ./dist` 跳过构建，部署为**纯静态资源 Worker**（不是 Pages）；无 `.assetsignore` 时套默认忽略规则（`/functions`、`/_worker.js`、`/_routes.json`、`/package.json`、`/tsconfig.json`） | 静态直传语义与 Pages 不同，选型与产物检查需相应说明 |
| F11 | `cf previews deploy` 部署 Worker Preview（预览名默认取分支，CI 读 `GITHUB_HEAD_REF`/`GITHUB_REF_NAME` 等，可用 `--preview-name` 覆盖） | 与技能"先预览再验收"流程天然契合 |
| F12 | **红线**：在只有 `wrangler.*`、没有 `cloudflare.config.ts` 的项目里跑 `cf dev/build/deploy`，可能生成忽略 Wrangler 配置的新配置，并改写 `package.json`、lockfile、`vite.config.ts`；无终端/CI 下**不询问直接改** | 必须写进技能的安全边界 |
| F13 | 官方给 Agent 的规则：除非项目有 Wrangler 配置文件，否则一律用 `cf`；有 Wrangler 配置则继续用 Wrangler 做 dev/build/deploy，`cf` 只用于资源类命令 | 项目 CLI 三态判定的依据 |
| F14 | 1.0 破坏性变化：部署前账号一致性保护（`CLOUDFLARE_ACCOUNT_ID` 与 Build Output 记录的 `accountId` 不一致则在发请求前失败）；`cf migrate` 改用 `--wrangler-config <PATH>` 且移除 `--bundler`/`--no-install`；`cf init workers` 移除；`cf update` → `cf self-update`；`cf o11y telemetry tail` → `cf observability tail`；一批 API 命令改名且无别名 | 排障清单与命令表需更新 |
| F15 | `cf` 要求 Node 最新 LTS 或最新 active 版本，**不支持 Bun**；项目内安装的 `cf` 优先于全局 | 现有 Node 判定（>=22 且偶数才 pass）需复核 |
| F16 | 非交互（无终端或 CI）下：提示取默认值、无默认值的提示直接失败；破坏性命令无 `--force` 时打印 `Aborted.`、不改动、**GA 文档写退出码 1** | 退出码语义与 wrangler 不同，必须实测 |
| F17 | Pages 侧存在 `cf pages create|get|delete`（API 生成）与 `cf pages deploy [directory]`（内置工具命令，只传目录、不构建） | Pages 部署路径可能可替换，待实测 |
| F18 | Cloudflare 官方 `cloudflare/skills` 仓库已提供 `cf-cli` skill（专门讲"何时用 cf、何时用 Wrangler"）与 `wrangler` skill | 技能应避免重复实现命令发现，定位为多平台选型/迁移/验收 |

### 1.2 待实测事实（Phase 0 必须先确认）

| # | 待确认 | 为什么重要 |
|---|---|---|
| V1 | `cf pages` 组的完整子命令与参数（是否有 `--project-name` / `--branch` / `--commit-hash` 等价物；是否同样按 cwd 记录 Source commit） | 决定 Pages 部署是否从 wrangler 切到 cf |
| V2 | `cf auth whoami` 的输出形态（JSON 还是文本）、退出码、设置 `CLOUDFLARE_API_TOKEN` 时的行为 | 决定 cf 登录态判定权威的实现 |
| V3 | 非交互破坏性命令 abort 的**真实退出码**（GA 文档写 1；官方 beta 版 cf-cli skill 写 0，两者冲突） | 决定"退出码 0 不等于成功"的判定细节 |
| V4 | `cf deploy` / `cf previews deploy` 的部署 URL 出现在 stdout 还是 stderr、是否为 JSON | 决定 URL 解析与"没 URL 不算验证"的实现 |
| V5 | Workers Static Assets 文件数放宽到 100,000 在 cf / Build Output 下的证据条件（本仓 references 记录的官方原文核实日期为 2026-11-14，写的是 Wrangler >= 4.34.0；需确认现行官方表述） | 决定 `check-build` 是否新增 cf 证据路径 |
| V6 | Pages 的 `PAGES_WRANGLER_MAJOR_VERSION=4` 在 `cf pages deploy` 下是否仍必需 | 决定 Pages 文件数判定是否保持不变 |
| V7 | `cf` 能否用 `npx --no-install cf` 调用；项目内 `node_modules/.bin/cf.cmd` 的 Windows 引号行为 | 决定 CLI 解析器是否复用现有三段式逻辑 |
| V8 | `cf` 的 `engines` 字段与实际 Node 下限；是否拒绝奇数版本 | 决定 check-env 的 Node 判定文案 |
| V9 | `cf deploy --dry-run` 在无 `cloudflare.config.ts` 的项目里是否真的会改文件/装依赖（文档说会先跑自动配置） | 决定 dry-run 预检的只读性边界 |
| V10 | `.cloudflare/output/v1/` 的目录结构与 `config.json` 中 `buildContext.mode` 的字段名 | 决定是否新增 Build Output 校验 |
| V11 | cf 的 telemetry 默认值与关闭方式（文档：`CF_SEND_TELEMETRY=false` / `DO_NOT_TRACK=1`） | 决定是否写进安全参考 |
| V12 | `cf` 是否存在与 `wrangler deploy --temporary` 等价的"临时账号验证网络"能力 | 决定 probe 的 nextSteps 文案 |

---

## 2. 目标与非目标

### 2.1 目标（B 方案范围）

1. **认证与环境检测正确**：`probe` 与 `check-env` 能同时识别 `cf` 与 `wrangler`，按项目实际需要的 CLI 判定可否部署，保持 fail-closed。
2. **项目 CLI 判定**：`detect-project` 输出"这个项目该用哪个 CLI"，并对未迁移 Wrangler 项目给出明确红线。
3. **部署与验收链路分流**：SKILL 与部署流程文档按项目 CLI 给出正确命令；把 `cf deploy --dry-run` 做成预检闸门；把 `cf previews deploy` 接入"预览 → 真实 HTTP 验收"闭环。
4. **文档与事实同步**：SKILL、两份 README、facts、相关 references、模板与平台矩阵反映 cf 1.0 GA，删除"cf 是 beta、不要进生产 CI"等过期结论。
5. **测试与结构约束不退化**：既有 829 项测试继续通过，新增用例覆盖新逻辑，`check-skill` 通过。

### 2.2 非目标（明确不做）

- 不做 C 档内容：不用 cf 自动改 DNS / 域名 / zone / secrets（仍需用户确认后人工或显式授权执行）。
- 不把"命令发现"实现成技能内置逻辑（交给 `cf cli search` / `cf schema` / `cf docs search` 与官方 skills）。
- 不改变 Pages 与 Workers 的产品定位，不做真实多平台部署验证，不做大陆实测。
- 不删除或破坏现有 wrangler 路径（向后兼容，老项目照常可用）。
- 不自动执行 `cf init` / `cf migrate`（写操作，必须用户同意）。

---

## 3. 现状盘点（本机事实）

### 3.1 规模

- 全项目 35 个文件、631 处 `wrangler` 引用（不含 `node_modules` 与 `tests/last-run.txt`）。分布最高的：`tests/run-tests.mjs` 132、`scripts/detect-project.mjs` 86、`tests/results.md` 62、`scripts/check-env.mjs` 49、`SKILL.md` 43、`scripts/check-build.mjs` 39、`scripts/probe.mjs` 35。
- 脚本 14 个、references 19 个、测试 829 项（`facts.md` 第 43–49 行给出可复现命令）。

### 3.2 关键实现位置

| 关注点 | 位置 | 现状 |
|---|---|---|
| CLI 解析（重复实现） | `scripts/probe.mjs` 146–156；`scripts/check-env.mjs` 86–110 | 两处各写一套"项目内 .bin → PATH → `npx --no-install`"，注释里写明"与 check-env 保持一致" |
| wrangler 登录判定权威 | `scripts/wrangler-auth.mjs` 20–36（`extractAccountId`）、46–76（`classifyWranglerWhoami`） | 纯函数、fail-closed、要求正向证据 |
| probe 认证与账号 | `scripts/probe.mjs` 208–256、258–278 | 只查 `wrangler --version` 与 `wrangler whoami`；`--json` 仅作可选增强 |
| probe 部署探针 | `scripts/probe.mjs` 280–302；判定在 `scripts/deploy-verdict.mjs` | 临时 Worker + `parseDeployUrl` 解析文本输出 |
| check-env 结论 | `scripts/check-env.mjs` 136–164、166–179、191–193 | `canDeploy` 依赖 wrangler 可用且已登录 |
| 项目配置识别 | `scripts/detect-project.mjs` 260–304（wrangler 字段提取）、451–503（target 判定）、518–533（unknowns）、551–555（outputDir 证据） | 只识别 `wrangler.jsonc|json|toml`；无 `cloudflare.config.ts` 概念 |
| 配置解析权威 | `scripts/config-scan.mjs` | 提供 `stripJsComments` / `stripHashComments` / `parseJsonc` / `tomlField` / `tomlHasKey` / `jsTopLevelValue` |
| 文件数上限判定 | `scripts/check-build.mjs` 42–48、80–130、149–170、207–213 | `--target pages|workers` + wrangler 版本证据，证据不足退回 Free 20,000 |
| 矩阵校验与选型 | `scripts/platform-matrix.mjs` 36–151（校验）、213–292（筛选）、294–431（选型）；静态默认在 362–375 | 静态站首选 `cloudflare-pages`；矩阵校验严格（核心平台必须 5 个） |
| 部署命令 | `SKILL.md` 269–286；`references/deployment-workflows.md` 23–49、65–97 | 写死 `npx wrangler pages deploy` / `npx wrangler deploy` |
| CLI 选择结论（已过期） | `references/platform-selection.md` 141–153、170–180 | 写"cf 2026-09-28 公测""不要放进生产 CI" |
| 测试夹具 | `tests/run-tests.mjs` 2836–2955（fake wrangler + probe 断言）、3037–3081（check-env 断言）、1004–1018（主模块守卫）、3751–3768（check-skill 回归） | 假 wrangler 通过 `node_modules/.bin` 注入，用 `CF_FAKE_*` 与 `PROBE_CALL_LOG` 控制 |
| 文档数字与事实 | `facts.md` 20–49；`README.md` / `README.en.md` | 脚本数、测试数、references 数、环境变量表、限制清单 |

### 3.3 硬约束（实施时不能违反）

1. `tests/run-tests.mjs` 末尾会对仓库根跑 `tests/check-skill.mjs` 并断言退出码 0（3767–3768 行）。因此任何新增 `.md` 都必须通过结构自检：不得出现指向不存在文件的 `references|templates|scripts|tests/...` 形式路径、不得有失效的相对 Markdown 链接、不得含本机绝对路径、文件名必须 ASCII。
2. `SKILL.md` 超过 400 行只给"说明"不判失败，但 `facts.md` 明确写了 400 行；新增内容应下沉到 references，把 SKILL.md 控制在 400 行内。
3. frontmatter `description` 必须 40–1024 字符，`name` 必须等于目录名 `deploy-advisor`。
4. 脚本保持零依赖、只用 Node 内置模块；Windows 下 `.cmd` 必须经 shell 且路径含空格/元字符时要加引号（现有测试覆盖）。
5. 所有判定保持 fail-closed：没有正向证据最多 `warn`，不得判 `pass`。
6. 解析/判定必须走单一权威实现（HTML → `html-scan.mjs`；配置 → `config-scan.mjs`；登录态 → 现有 wrangler 权威 + 新增 cf 权威），不允许在调用方再写正则模拟。

---

## 4. 关键设计决策

### D1 项目 CLI 三态判定（新增，核心）

规则（依据 F13）：

| 项目状态 | 推荐 CLI | 允许的 cf 命令 | 禁止 |
|---|---|---|---|
| 有 `cloudflare.config.ts` | `cf` | 全部 | — |
| 只有 `wrangler.jsonc|json|toml` | `wrangler` | 仅资源/账号类（如 `cf zones list`、`cf d1 list`） | `cf dev` / `cf build` / `cf deploy` / `cf previews deploy` / `cf init` |
| 两者都没有 | `cf` | 全部（`cf init .` 与自动配置会写文件，需用户同意） | — |
| 两者都有 | `cf`（视为已迁移） | 全部 | 同时维护两套配置；需提示确认是否残留 wrangler 配置 |

落点：`detect-project` 新增输出字段 `cli`（见 §6.1），`probe` / `check-env` 只做存在性判断并复用该规则给出 nextSteps，**不解析配置内容**（解析归 `detect-project`）。

### D2 认证检测与 `canDeploy` 语义

- `probe` 与 `check-env` 各自新增 `cf` 可用性与 `cf-auth` 登录态检查项，保留现有 `wrangler` / `wrangler-auth` 项（**不重命名**，避免破坏既有断言与下游习惯）。
- `canDeploy`（check-env）与 `ready`（probe）的新定义：**项目所需 CLI 可用且其登录态有正向证据**。项目所需 CLI 由 D1 判定；无法判定（当前目录没有可识别的 Cloudflare 配置）时保持 fail-closed：任一 CLI 可用且已认证只给 `warn`（limited），并提示先确认项目配置，不据此断言可部署。
- 另一套 CLI 的状态只作 `warn` / `skip`，并在 nextSteps 提示"另一个 CLI 未登录不影响本次部署，但不要混用"。
- 保持 fail-closed：退出码 0 但输出无正向证据 → `unknown` → 不可部署。

### D3 Pages 部署命令（依赖 V1）

- **默认保持 `npx wrangler pages deploy`**，直到 V1 实测确认 `cf pages deploy` 的参数与行为等价（项目名、分支、Source commit 记录、输出 URL 位置）。
- 实测确认后，Pages 目标在"项目已用 cf"时优先 `cf pages deploy`，在"wrangler 项目"时保持 wrangler；两者都必须在文档里写清不可混用。

### D4 `--dry-run` 预检闸门的只读性边界（依赖 V9）

- `cf deploy --dry-run` 免凭据、可校验构建产物，**但在没有 `cloudflare.config.ts` 的项目里会先跑自动配置，可能装依赖并改文件**。
- 规则：只有在"项目已有 `cloudflare.config.ts`"或"用户明确同意"时才允许执行；否则跳过并说明原因。`--prebuilt` 可跳过自动配置，作为"已构建产物"的只读校验路径。
- 注意：`cf deploy --dry-run` 会**执行项目自己的构建命令**（官方文档：builds the project and validates the result），因此它不是纯产物检查；`--prebuilt` 才是"只校验已有 Build Output"的路径。
- 该闸门定位为**第 4 步的补充**，不替代 `check-build`（产物静态检查）与 `check-env`（环境与认证）。

### D5 选型默认值（需老板确认）

- 现状：静态/SSG/SPA 首选 `cloudflare-pages`（`platform-matrix.mjs` 362–375），`references/platform-selection.md` §1 已写明"官方建议新项目从 Workers 起步，但本技能平台层对纯静态仍默认 Pages"。
- 建议：**保持默认不变**（避免在缺少实测数据时改动选型结论），但在三处补充"Workers Static Assets（`cf deploy ./dist`）是等价候选，且是 cf 项目的默认静态路径"，并把"新项目 + 已用 cf"的情形写成显式分支。
- 若老板要求改为"新项目默认 Workers Static Assets"，则需同步改矩阵 `selection_pools`、选型函数与两份 README，并新增回归测试——本 SPEC 默认按"保持不变"编写。

### D6 文件数上限证据（依赖 V5 / V6）

- 保持 fail-closed：默认 Free 20,000；只有显式 `--plan paid` + 明确 `--target` + 证据齐全才放宽。
- 新增 `--cli cf|wrangler`（或等价证据字段）仅用于**记录证据与给 warn**，在 V5/V6 实测确认前**不得**据此放宽到 100,000。
- Pages 的 `PAGES_WRANGLER_MAJOR_VERSION=4` 判定保持不变（该变量仍是 Pages 专属）。

### D7 与官方 skills 的关系

- 技能不实现 cf 命令发现逻辑；文档只写"用 `cf cli search` / `cf schema` / `cf docs search` 查命令，不要凭记忆翻译 wrangler 命令"。
- 在 README 与新参考文件里注明可与官方 `cloudflare/skills`（含 `cf-cli`）并存，定位差异是"多平台选型 + 大陆风险 + 迁移回滚 + HTTP 验收"。

### D8 向后兼容

- 不删除任何 wrangler 路径、参数或检查项；新增均为"并列 + 分流"。
- 现有 JSON 字段（`checks[].id`、`summary.canBuild/canDeploy`、`target`、`plan`）保持含义与 id 不变；新增字段只增不改。

---

## 5. 改动清单

### 5.1 脚本

| 文件 | 动作 | 内容 | 验收 |
|---|---|---|---|
| `scripts/wrangler-auth.mjs` | 不改 | 保持 `extractAccountId` 与 `classifyWranglerWhoami` 导出不变，作为账号 ID 提取与 wrangler 判定的唯一权威 | 既有断言全绿 |
| 新增 `cf-auth.mjs`（scripts 目录） | 新增 | 纯函数 `classifyCfWhoami({ok,stdout,stderr,error})` → `{state,email,accountId,reason}`；**import** `wrangler-auth.mjs` 的 `extractAccountId`（不复制实现）；正向/负向证据规则按 V2 实测结果定稿；解析 JSON 失败时退回文本证据；不执行命令、不读环境变量、不联网 | 新增单测覆盖 logged-in / logged-out / error / unknown / 多账号不替用户选 / JSON 与文本两种形态 |
| 新增 `cli-resolve.mjs`（scripts 目录） | 新增 | `resolveCli(name, {cwd, platform, run})` → `{cmd, prefix, label, available, version}`；顺序与现有两处实现一致（项目内 `.bin` → PATH → `npx --no-install`）；Windows 引号规则沿用现有 `shellCommand` 逻辑 | 现有"含空格路径"与"whoami 用实际解析到的本地 wrangler"两条断言继续通过 |
| `scripts/probe.mjs` | 改 | ①用 `cli-resolve` 替换 146–156 的 `wrangler()`；②新增 `cf` 检查项（`cf --version`）；③**保留现有 `auth`（wrangler 登录态）id 不变**，新增 `cf-auth` 项并带 `authState`；如确需把 `auth` 改名为 `wrangler-auth`，必须同步全部既有断言（见 §5.6）；④按 D1 判定项目所需 CLI 并据此决定 blocked / nextSteps；⑤`--deploy` 分支：默认仍走 wrangler，V4 实测后再加 cf 分支；⑥保持"参数错误先于任何网络/CLI 调用"与 fail-closed | 既有 probe 断言全绿；新增 cf 相关用例；`PROBE_CALL_LOG` 仍证明非法参数不进入 CLI 阶段 |
| `scripts/check-env.mjs` | 改 | ①用 `cli-resolve`；②新增 `cf` 与 `cf-auth` 项；③`canDeploy` 按 D2 新定义；④Node 判定文案按 V8 更新；⑤新增"存在 `.env` 且含 Cloudflare 凭据键名"时的提示（只报键名存在，不打印值）；⑥保留 `--build-only` 与退出码 0/1/2 | 既有断言全绿；新增组合用例（cf-only / wrangler-only / both / none） |
| `scripts/detect-project.mjs` | 改 | ①新增 `cloudflare.config.ts` 存在性与**受限静态读取**（用 `config-scan.mjs` 的 `stripJsComments` + 新增嵌套提取函数；现有 `jsTopLevelValue` 只读 depth=1 的键，而 `defineConfig({ worker: { ... } })` 是嵌套结构，函数式配置 `defineConfig(({ mode, isPreview }) => ...)` 无法静态确认字段，必须标 `inferred` / `unknown`；**绝不执行该文件**）；②新增 `cli` 输出字段（D1 三态 + 冲突 + `migrateRequired`）；③`target` 对 cf 配置给出候选与依据；④`risks` 增加"未迁移 Wrangler 项目禁止 cf dev/build/deploy""存在 `.cloudflare` 目录说明用过 cf build"；⑤`unknowns` 区分 cf / wrangler 登录态 | 新增用例：cf 配置识别（含注释/字符串不误报）、三态判定、两者并存冲突、无配置 |
| `scripts/check-build.mjs` | 改 | ①新增 `--cli cf|wrangler` 仅记录证据与 warn（D6，不放宽上限）；②目标为 Workers 静态直传时新增 `assetsignore` 提示项（无 `.assetsignore` 时 cf 套默认忽略规则）；③可选 `--build-output <dir>` 只读校验 Build Output 结构与记录的 mode（依赖 V10，未确认前不实现） | 文件数判定在无证据时仍为 20,000；新增用例覆盖新参数与非法值（非法值退出码 2） |
| `scripts/deploy-verdict.mjs` | 改 | 新增 cf 部署/预览输出的 URL 解析（依赖 V4）；保持"没 URL 不算线上验证""清理失败单独记 warn" | 新增用例：JSON 输出、URL 在 stderr、无 URL |
| `scripts/platform-matrix.mjs` | 改 | `validateMatrix` 允许可选字段 `cli`（类型校验 + 缺失不报错）；`platformDetails` 透传 `cli`；**不改**筛选与选型逻辑（除非 D5 改判） | 矩阵校验用例更新；核心平台仍必须 5 个 |
| `references/platform-matrix.json` | 改 | 两条 Cloudflare 条目新增 `cli` 字段与 cf 来源链接；更新 `checked_at`；`cloudflare-workers` 的 `migration_notes.platform_features` / `best_for` 补 Workers Static Assets（cf 静态直传） | 校验通过；`node -e` 复核平台数与核心数不变 |
| `scripts/select-platform.mjs` | 改（轻） | 输出里附带目标平台的 `cli` 建议（只读透传） | 既有选型用例不变 |
| 不改 | — | `html-scan.mjs`、`net-retry.mjs`、`redirect-policy.mjs`、`verify-deployment.mjs`（仅在文档层说明预览 URL 来源变化）、`migration-plan.mjs`（除非 §5.2 迁移文档需要新增提示字段） | — |

### 5.2 references

| 文件 | 改什么 |
|---|---|
| `references/prerequisites.md` | 新增 cf 章节：安装（`npm i -g cf`；`cf` 与 `cloudflare` 两个等价命令；PATH 冲突时用 `cloudflare`）、登录（`cf auth login` / `--no-browser` / `--force` / profile / **不复用 wrangler 登录**）、`cf auth whoami`、凭据与账号优先级、`.env` 自动读取、Node 要求与 Bun 不支持、CI 用 Token + Account ID（+ Zone ID）；保留 wrangler 章节并标注"wrangler 项目继续用 wrangler" |
| `references/platform-selection.md` | §4 部署方式表更新；§5 CLI 选择改写为 cf 1.0 GA（删除"beta""不要放进生产 CI"）；新增"项目 CLI 三态判定"与"未迁移 Wrangler 项目红线"；文件数上限证据补 cf 情形（按 V5/V6 结论，未确认前写"待实测"）；来源补 cf 文档与 GA 公告 |
| `references/deployment-workflows.md` | 部署命令按 CLI 分流（cf：`cf build` / `cf deploy` / `cf deploy ./dist` / `cf previews deploy`；wrangler：保持现状）；**Pages 目标是否改用 `cf pages deploy` 由 D3 决定，未实测等价前文档只写 wrangler**；`--prebuilt` 与 mode 匹配规则；secrets（`cf workers secrets update --worker <NAME>`、`--secrets-file`）；CI 示例（`npx cf build` → `cf deploy --prebuilt --dry-run` → 正式部署）；回滚（Workers 版本/部署） |
| `references/cross-platform.md` | 补 `cf auth login` / `--no-browser`；命令存在性检查（`Get-Command cf`）；CI 不做交互登录 |
| `references/console-paths.md` | 标注哪些控制台步骤已有 cf 等价命令（只列路径与命令，不承诺自动执行） |
| `references/security.md` | cf 凭据与 profile；`.env` 会被 cf 读取的风险；telemetry 关闭（`CF_SEND_TELEMETRY=false` / `DO_NOT_TRACK=1`）；`--force` 在某些命令上同时是 API 参数；非交互破坏性命令 abort 语义；不得打印 `.env` / Token |
| `references/troubleshooting.md` | 新增 cf 典型故障：账号不一致保护、mode 不匹配、`Aborted.`、未迁移项目被自动配置改写后的恢复步骤（`git status` → 还原被改文件 → 删除新生成的 `cloudflare.config.ts` / `wrangler.config.ts` / `.cloudflare` → 再 `cf migrate`） |
| `references/runtime-compat.md` | 把"本地 `wrangler dev` 跑通 ≠ 线上跑通"扩展到 `cf dev`；`--temporary` 说明按 V12 更新 |
| `references/verification.md` | 本地 dev 不算线上证据的表述扩展到 cf |
| `references/pages-runtime.md` | 本地端口说明按实测更新（未确认前保留现状并标"待实测"） |
| `references/migration-guide.md`、`references/cross-platform-migration.md` | Pages → Workers 迁移时补 wrangler → cf 的配置迁移（`cf migrate --dry-run` → `cf migrate` → 处理 `TODO(@cloudflare)` → `cf build` + `cf deploy --dry-run` 验证） |
| 新增 `cf-cli.md`（references 目录） | cf 能力速查：命令发现（`cf cli search` / `cf schema` / `cf docs search` + `Accept: text/markdown`）、输出约定（stdout JSON / stderr 提示 / `result_info:` 分页 / 禁止 `2>&1` 后 JSON.parse）、`--dry-run`、非交互行为、Build Output 与 mode、三态 CLI 判定、官方 skills 关系。**目的：把细节从 SKILL.md 下沉，控制 400 行预算** |

### 5.3 templates

| 文件 | 改什么 |
|---|---|
| 新增 `cloudflare.config.ts` 模板（templates 目录） | Workers + 静态资源、纯静态、mode 分支三种最小示例；顶部注释写明"仅在用户同意时创建""不要与 wrangler 配置并存" |
| `templates/wrangler.pages.toml`、`templates/wrangler.workers.jsonc` | 保留；顶部注释补"cf 项目请改用 `cloudflare.config.ts` 模板；未迁移前不要跑 cf dev/build/deploy" |
| `templates/deployment-plan.md` | 部署方式与命令字段增加 cf 选项（`cf build` / `cf deploy` / `cf deploy ./dist` / `cf previews deploy` / `cf pages deploy`）；"需要确认"补 `cf init` / `cf migrate` / `--deploy` 探针 |
| `templates/deployment-report.md` | 概要表补"使用的 CLI""Build Output / 预览地址来源"；文件数依据字段补 cf 情形（待实测） |
| `templates/migration-plan.md`、`templates/migration-report.md` | 迁移步骤补 wrangler → cf 配置迁移与回滚 |

### 5.4 SKILL.md（保持 ≤ 400 行）

| 位置 | 改什么 |
|---|---|
| frontmatter `description`（第 3 行） | 可补 cf 关键词；**必须实测长度 ≤ 1024 字符** |
| 一、先决条件（19–36 行） | "登录态""Wrangler"两行改为"Cloudflare CLI（按项目用 cf 或 wrangler）"；Node 行补 cf 要求；补"cf 凭据与 wrangler 独立" |
| 三、跨系统差异（75–81 行） | 登录方式补 `cf auth login` / `--no-browser`；CI 仍用 Token |
| 四、工作流 第 0 步（121–142 行） | probe 说明补双 CLI 与项目 CLI 判定；blocked 的 nextSteps 按 CLI 分流；`--deploy` 说明按 D3 |
| 第 1 步（144–166 行） | detect 输出新增 `cli` 字段说明；三态规则一句话 + 指向新参考文件 |
| 第 2.5 步（205–207 行） | 补"cf 项目的静态路径是 Workers Static Assets（`cf deploy ./dist`）" |
| 第 4 步（225–263 行） | check-env / check-build 新参数；新增"cf dry-run 预检（受 D4 只读边界约束）" |
| 第 5 步（265–286 行） | 用分流矩阵替换写死的两条 wrangler 命令；新增三条红线：未迁移不跑 cf dev/build/deploy；一个项目只用一个 CLI；`--force` 与破坏性命令需确认 |
| 五、必须遵守的判断（320–352 行） | 新增：cf 凭据独立、自动配置会改文件、账号一致性保护、mode 必须匹配、非交互 abort 语义 |
| 七、参考资料（365–393 行） | 新增 cf 参考文件与模板；脚本清单补新增脚本 |

### 5.5 README / facts

| 文件 | 改什么 |
|---|---|
| `README.md`、`README.en.md` | 命令示例（部署段）、配置表（新增 `CLOUDFLARE_ZONE_ID` 等）、项目结构（脚本数 / references 数）、限制与常见问题（cf 1.0 GA；cf 与 wrangler 并存规则）；两份必须同步 |
| `facts.md` | A 部分：脚本数量、参考资料数量、测试数量、环境变量清单、CLI 子命令与退出码、目录结构描述（模板与参考文件）；B 部分如涉及"不声称自动部署"表述需复核；核对记录补本次 |

### 5.6 tests

| 项 | 内容 |
|---|---|
| 新增 fake cf 夹具 | 与现有 fake wrangler 同构（写入临时工作区的 `node_modules/.bin`，Windows 写 `.cmd`）；env 开关覆盖：`--version`、whoami 各形态（已登录 / 未登录 / 空输出 / `loggedIn:false` / 执行失败）、deploy/preview 输出（含 URL / 无 URL / URL 在 stderr）、abort 行为；沿用 `PROBE_CALL_LOG` 证明"非法参数不进入 CLI 阶段" |
| 新增用例 | ①cf-auth 纯函数各分支；②cli-resolve 三段式与含空格路径、Windows `.cmd` 引号；③probe：cf-only / wrangler-only / both / none 的 blocked 与 nextSteps；④check-env：`canDeploy` 组合矩阵、`--build-only`、退出码一致；⑤detect：`cloudflare.config.ts` 识别（注释与字符串不误报、函数式配置、无法静态确认时 `inferred`/`unknown`）、三态 CLI、两者并存冲突；⑥check-build：`--cli` 非法值退出码 2、证据不足仍 20,000、`assetsignore` 提示；⑦deploy-verdict：cf 输出 URL 解析；⑧矩阵：`cli` 字段校验（缺失不报错、类型错误报错） |
| 需同步的既有断言 | 按 id 断言的用例（probe 的 `wrangler` / `auth` / `account-id` / `api-read`；check-env 的 `wrangler` / `wrangler-auth`）：本方案**不重命名既有 id**，因此这些断言无需修改，只需为新增的 `cf` / `cf-auth` 补用例。若后续决定改名，必须同步全部相关断言并更新 `tests/results.md` |
| 主模块守卫与安装回归 | `tests/run-tests.mjs` 1004–1018 会把 `scripts` 目录下所有 `.mjs` 复制到临时安装目录再执行，新增脚本自动被覆盖，这段无需改；但新增脚本必须同样实现主模块守卫（realpath 比较），否则以 symlink/junction 安装时会静默 exit 0 |
| 文档型测试产物 | `tests/results.md` 更新已知限制与新增覆盖说明；`tests/last-run.txt` 由脚本自动生成，不手改 |
| 回归门槛 | `node tests/run-tests.mjs` 全绿（当前 829 项，新增后总数变化需同步 README / facts）；`node tests/check-skill.mjs` 退出码 0 |

### 5.7 明确不改动

`deployment-notes/`（真实历史部署记录）、`UPGRADE-PLAN.md`（历史计划）、`LICENSE`、`scripts/html-scan.mjs`、`scripts/net-retry.mjs`、`scripts/redirect-policy.mjs`、`tests/fixtures/html5-oracle.json`。

---

## 6. 接口契约

### 6.1 `detect-project` 新增字段 `cli`

```json
{
  "cli": {
    "recommended": "cf | wrangler",
    "state": "cf-config | wrangler-only | none | both",
    "migrateRequired": false,
    "conflicts": ["同时存在 wrangler 配置与 cloudflare.config.ts"],
    "basis": ["存在 cloudflare.config.ts"],
    "confidence": "confirmed | inferred | unknown"
  }
}
```

规则：`recommended` 只给"该用哪个 CLI"，不是部署决定；`state=both` 必须给 `conflicts` 并要求人工确认；`confidence=unknown` 时不得据此执行写操作。

### 6.2 `probe` / `check-env` 检查项

- probe 保留：`network`、`git`、`wrangler`、`auth`（wrangler 登录态）、`account-id`、`api-read`、`deploy`、`cleanup`。
- check-env 保留：`node`、`git`、`wrangler`、`gh`、`gh-auth`、`curl`、`openssl`、`dns`、`wrangler-auth`。
- 两者均新增：`cf`（`cf --version`）、`cf-auth`（`cf auth whoami`，含 `authState`）。**不重命名既有 id**（`auth` 与 `wrangler-auth` 各自保持原样），避免破坏既有断言与下游解析。
- `summary.canDeploy`（check-env）与 `status`（probe）按 D2 判定；退出码语义不变（probe 0/1/2；check-env 0/1/2，`--build-only` 0/2）。

### 6.3 `check-build` 新增参数

`--cli cf|wrangler`（仅记录证据与 warn，不放宽上限）；非法值 → 退出码 2（与现有 `--mode` / `--plan` / `--target` 一致）。`--build-output <dir>` 为可选增强，V10 未确认前不实现。

### 6.4 矩阵新增可选字段 `cli`

```json
"cli": { "default": "cf", "pages_deploy": "wrangler | cf", "notes": "..." }
```

校验：存在时必须是对象且 `default` ∈ {cf, wrangler}；缺失不报错；`selection_pools`、`core`、核心平台数量等既有约束不变。

---

## 7. Phase 0：实测清单（实施前阻塞项）

前置：需要老板同意在本机安装 `cf`（`npm i -g cf`，全局安装，会改动本机环境；也可在临时目录用 `npx cf@1.0.0`）。**未获同意前，SPEC 中所有"待实测"项保持标注状态，不写进技能。**

| 编号 | 实测动作 | 判定标准 | 影响 |
|---|---|---|---|
| V1 | `cf pages --help`、`cf pages deploy --help`；在临时目录用最小静态产物试跑（不指向真实项目） | 是否支持项目名 / 分支 / commit 记录；URL 输出位置 | D3、部署命令表 |
| V2 | 未登录与已登录两种状态下 `cf auth whoami`（含 `--json` 试错）；设置 `CLOUDFLARE_API_TOKEN` 后再测 | 输出形态、退出码、是否可解析账号 ID | `cf-auth.mjs` 实现 |
| V3 | 非交互下执行一条破坏性命令（不带 `--force`，在无危害资源上） | `Aborted.` 的真实退出码 | 判定文案与排障 |
| V4 | `cf deploy --dry-run` 与 `cf previews deploy --dry-run` 的 stdout/stderr 分离观察 | URL 是否在 stdout、是否为 JSON | `deploy-verdict.mjs`、probe `--deploy` |
| V5 | 查 Workers Static Assets 文件数上限的现行官方表述，并确认 cf / Build Output 下的证据条件 | 是否仍以 Wrangler >= 4.34.0 为准 | D6、`check-build` |
| V6 | 查 Pages 文件数上限与 `PAGES_WRANGLER_MAJOR_VERSION` 的现行表述 | cf 路径下是否仍需该变量 | D6 |
| V7 | 项目内安装 cf 后，验证 `.bin/cf.cmd` 与 `npx --no-install cf` 行为（含含空格路径） | 是否可复用现有三段式解析 | `cli-resolve.mjs` |
| V8 | `npm view cf engines` 与实际运行下限 | Node 判定文案 | `check-env.mjs` |
| V9 | 在**无** `cloudflare.config.ts` 的临时项目里跑 `cf deploy --dry-run`，用 `git status` 观察改动 | 是否改文件 / 装依赖 | D4 只读边界 |
| V10 | `cf build` 后查看 `.cloudflare/output/v1/` 结构与 `config.json` | 字段名与 mode 记录方式 | 是否实现 `--build-output` |
| V11 | `cf cli telemetry status` 与关闭方式 | 环境变量名 | `security.md` |
| V12 | 查 cf 是否有临时账号部署能力 | 有 / 无 | probe nextSteps 文案 |

Phase 0 产出：一份实测记录（建议放 `deployment-notes/` 之外的新增文档，或并入本 SPEC 附录），逐条把"待实测"改为"已核实"或"不成立"。

---

## 8. 实施顺序

| 阶段 | 内容 | 可独立回归 | 依赖 |
|---|---|---|---|
| P0 | Phase 0 实测（§7） | 是（不改仓库） | 老板同意安装 cf |
| P1 | 只读检测层：新增 `cf-auth.mjs`、`cli-resolve.mjs`（scripts 目录）；`detect-project` 的 `cli` 字段与 cf 配置识别 | 是（`run-tests` + `check-skill`） | V2、V7 |
| P2 | `probe` / `check-env` 双 CLI 与 `canDeploy` 新定义 | 是 | P1、V2 |
| P3 | 文档与模板：SKILL、references、templates、README ×2、facts | 是（`check-skill`） | P1、P2 结论 |
| P4 | 部署分流与 dry-run 闸门：SKILL 第 5 步、`deployment-workflows.md`、`check-build` 新参数、`deploy-verdict` URL 解析 | 是 | V1、V4、V5、V6、V9 |
| P5 | 测试补齐、数字同步、`tests/results.md`、最终回归 | 是 | 全部 |

每阶段结束都要跑 `node tests/run-tests.mjs` 与 `node tests/check-skill.mjs`，并把阶段结论写进修改日志。

---

## 9. 验收标准（DoD）

1. `node tests/run-tests.mjs` 全绿（既有 829 项不回归，新增用例通过）；`node tests/check-skill.mjs` 退出码 0。
2. `SKILL.md` ≤ 400 行；frontmatter `description` 40–1024 字符；`name` 仍为 `deploy-advisor`。
3. 无本机绝对路径；新增文件名 ASCII；新增 `.md` 不引入失效路径引用。
4. 两份 README 与 `facts.md` 的命令、数字、限制一致且可复现（脚本数、references 数、测试数附复核命令）。
5. 全部判定保持 fail-closed；非法参数仍在任何网络/CLI 调用前以退出码 2 结束。
6. 未迁移 Wrangler 项目的红线在 SKILL、references、模板三处一致出现。
7. 实施前有整目录备份，过程中有修改日志（每阶段一条：改了什么、为什么、验证命令与结果）。

---

## 10. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 在未迁移项目上误跑 `cf dev/build/deploy` 导致用户文件被静默改写 | 高（改用户仓库） | D1 三态判定 + SKILL 红线 + 文档恢复步骤；技能内不自动 `cf init` / `cf migrate` |
| 文档与 cf 实际行为不符（尤其 V1–V12） | 中 | Phase 0 前置；未实测项在文档里显式标"待实测"，不写成结论 |
| Pages 命令切换导致部署失败 | 中 | D3 默认保留 wrangler，实测等价后再切 |
| 双 CLI 判定误判导致误报 blocked 或误放行 | 中 | fail-closed + `state=both` 冲突警告 + 组合用例测试 |
| 文件数上限证据被误用导致线上超限 | 中 | D6 保持 20,000 默认，未实测不放宽 |
| SKILL.md 超 400 行 / description 超 1024 | 低 | 细节下沉到新增 cf 参考文件；改 frontmatter 前先量长度 |
| 新增脚本破坏"零依赖 / Windows 引号 / 主模块守卫"约定 | 低 | 复用 `cli-resolve` 单一实现；沿用现有测试夹具模式；新增脚本同样走主模块守卫与 symlink 安装回归 |

---

## 11. 需要老板确认的问题

1. **Phase 0 是否允许安装 cf**（`npm i -g cf` 或临时目录 `npx cf@1.0.0`）？不允许的话，V1–V12 全部保持"待实测"，实施范围收缩为 P1–P3（只做检测与文档，不改部署命令）。
2. **D3**：Pages 部署在实测等价前保持 `npx wrangler pages deploy`，是否认可？
3. **D5**：静态站平台层默认仍为 Cloudflare Pages（只补"cf 项目静态走 Workers Static Assets"的分支），是否认可？还是要改成"新项目默认 Workers"？
4. **是否新增 cf 参考文件**（references 目录下的 `cf-cli.md`）以控制 SKILL.md 行数？
5. **是否在文档中引用官方 `cloudflare/skills`**（含 `cf-cli` skill）并说明并存关系？
6. **备份方式**：实施前把技能目录整体复制为同级备份目录（建议命名 `deploy-advisor.bak-20261210`），是否可以？修改日志放在仓库内还是仓库外？

---

## 附录：来源

- Cloudflare CLI 1.0 GA 公告：https://developers.cloudflare.com/changelog/post/2026-12-08-general-availability/
- Cloudflare CLI 概览：https://developers.cloudflare.com/cf/
- 安装、登录、凭据与账号选择：https://developers.cloudflare.com/cf/get-started/
- 项目命令（build / deploy / 静态目录 / prebuilt / modes / preview）：https://developers.cloudflare.com/cf/projects/
- 与 coding agent 协作（命令发现、输出约定、安全规则）：https://developers.cloudflare.com/cf/agents/
- CI 与非交互行为：https://developers.cloudflare.com/cf/ci/
- Wrangler 用户迁移与红线：https://developers.cloudflare.com/cf/wrangler/
- Wrangler → cf 命令与配置映射：https://developers.cloudflare.com/cf/wrangler/reference/
- 内置工具命令索引：https://developers.cloudflare.com/api/tooling/
- Pages 部署（cf）：https://developers.cloudflare.com/api/tooling/pages/deploy/
- Pages 限额：https://developers.cloudflare.com/pages/platform/limits
- 官方 Agent Skills：https://raw.githubusercontent.com/cloudflare/skills/main/README.md
