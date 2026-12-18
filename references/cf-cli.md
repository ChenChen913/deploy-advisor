# Cloudflare CLI（`cf`）速查与实测记录

`cf` 是 Cloudflare 2026-12-08 发布 1.0 GA 的统一 CLI（2900+ 命令，多数由 API schema 生成），官方称其为**新项目和已有项目的默认推荐 CLI**。它和 Wrangler 不是替代关系：**项目已有 Wrangler 配置时，dev/build/deploy 继续用 Wrangler**；`cf` 负责其余场景与资源类命令。

本文的“实测”指 2026-12-10 在本机对 `cf@1.0.0` 的实际执行，不是文档转述。凡标「实测」的都带命令/退出码依据；标「文档」的只来自官方页面。

## 1. 先判定项目用哪个 CLI

只看配置文件的存在性，不看内容：

| 项目状态 | 推荐 CLI | `cf` 能做什么 | 禁止 |
|---|---|---|---|
| 只有 `cloudflare.config.ts` | `cf` | 全部 | — |
| 只有 `wrangler.jsonc` / `wrangler.json` / `wrangler.toml` | `wrangler` | 只做资源/账号类（`cf zones list`、`cf d1 list` 等） | `cf dev` / `cf build` / `cf deploy` / `cf previews deploy` / `cf init` |
| 两者都没有 | `cf` | 全部（`cf init` 会写文件，需用户同意） | — |
| 两者都有 | 暂不选择 | 先确认使用哪套配置 | 未明确选择前停止部署 |

`scripts/detect-project.mjs` 输出 `cloudflare.cli`：

```json
{
  "recommended": "cf",
  "state": "cf-config | wrangler-only | none | both",
  "migrateRequired": false,
  "conflicts": [],
  "basis": ["存在 cloudflare.config.ts（cf 的项目配置）"],
  "confidence": "confirmed",
  "forbiddenCommands": []
}
```

`recommended` 只回答「该用哪个 CLI」，不是部署决定。`state=both` 时 `recommended=null`，必须人工确认。确认后在 probe 和 check-env 使用相同的 `--cli cf` 或 `--cli wrangler`。单配置时不能用相反的参数覆盖。无配置时检测建议新项目使用 cf，两个预检默认沿用 Wrangler，可显式选择 cf。非目标工具跳过登录检查，不提供账号信息。

## 2. 安装与版本

- `npm i -g cf`；可执行名有 `cf` 和 `cloudflare` 两个（`bin` 字段同时提供）。
- **Node 要求（实测 `package.json` 的 `engines`）**：`^22.23.0 || ^24.22.0 || ^26.12.0`。不是「随便一个 22」：22.0 不满足。
- **不支持 Bun**（文档）。
- 项目内安装的 `cf` 优先于全局（`node_modules/.bin/cf`）。
- 升级用 `cf self-update`（1.0 起；旧的 `cf update` 已改名）。

## 3. 命令发现（不要凭记忆翻译 wrangler 命令）

| 命令 | 作用 | 需要登录 |
|---|---|---|
| `cf cli search "<任务描述>"` | 本地搜命令，返回最多 5 条 JSON（`command` / `summary`） | 否 |
| `cf schema <命令>` | 查该命令的 API 路径、参数、body | 否 |
| `cf docs search "<问题>"` | 搜实时官方文档，返回最多 5 条（`title` / `description` / `url`）；用 `Accept: text/markdown` 取全文 | 否（需联网） |

实测：查询词必须是**一个参数**。`cf cli search "deploy static site"`（整串作为一个 argv）返回 5 条；被 shell 拆成多个词时会报 `Unknown commands: static, site`。

## 4. 输出约定（实测）

- 结果 JSON 走 **stdout**；提示、进度、`result_info:` 分页元数据走 **stderr**。
- 失败时**非零退出**，错误框写在 stderr。
- **`cf deploy` 是例外**：实测 stdout 为 0 字节，进度与 URL 全在 stderr。
- `--dry-run` 对参数类命令输出一段 JSON，例如：
  `{"command":"cf pages deploy","dryRun":true,"executed":false,"validated":"arguments only"}`

因此：**不要 `2>&1` 后直接 `JSON.parse`**；要解析部署地址时用 `scripts/parse-deploy-output.mjs`（把两股流合并后取 URL）。

## 5. 认证（与 Wrangler 完全独立）

- `cf auth login`（OAuth）、`cf auth whoami`、`cf auth logout`、`cf auth scopes`；
  命名 profile：`cf auth create <name>` / `activate <name> [dir]` / `deactivate [dir]` / `delete <name>` / `list`。
- **`cf` 不复用 Wrangler 的登录**，也不支持 Global API Key。wrangler 登录过 ≠ cf 能用。
- 凭据优先级：`CLOUDFLARE_API_TOKEN` > `--profile` > `CLOUDFLARE_AUTH_PROFILE` > 目录绑定的 profile > 默认 profile。
- 账号优先级：`CLOUDFLARE_ACCOUNT_ID` > `cloudflare.config.ts` 里的 `accountId` > 唯一账号。
- 会自动读取 `.env` / `.env.local` / `.env.<MODE>` 里的 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_ZONE_ID`、`CLOUDFLARE_COMPLIANCE_REGION`、`CLOUDFLARE_ACCESS_CLIENT_ID/SECRET`、`CLOUDFLARE_DEPENDENCIES_INSTRUMENTATION`。**不要把含 Token 的 `.env` 提交进仓库**（`security.md`）。

### `cf auth whoami` 的两个坑（实测）

1. **默认就输出 JSON**，不需要 `--json`；加 `--json` 结果一样。
2. **未登录时退出码仍是 0**。只看退出码一定 fail-open。

未登录：

```json
{"authenticated":false,"error":"Not logged in","profile":{"name":"default","source":"default","overridden":false}}
```

设置了**无效** Token：

```json
{"authenticated":true,"authSource":"CLOUDFLARE_API_TOKEN environment variable","tokenValid":null,"accounts":[],"profile":{"name":"default","source":"default","overridden":true}}
```

注意第二条：`authenticated:true` 但 `accounts` 为空、`tokenValid:null`。**这种状态不能判「可部署」**。`scripts/cf-auth.mjs` 的判定：`authenticated===true` 且至少一个可核对账号 → `logged-in`；账号为空或 Token 未校验 → `unknown`；`authenticated===false` → `logged-out`；执行失败 → `error`。多账号时返回 `logged-in` 但不替用户选账号。

## 6. 项目命令

| 命令 | 做什么 | 关键参数 | 备注 |
|---|---|---|---|
| `cf build` | 构建到 `.cloudflare/output/v1/` | `--mode`、`--dry-run` | 需要项目装了 dev server（`@cloudflare/vite-plugin` 或 `wrangler`），否则报错退出 1（实测） |
| `cf deploy` | 构建并部署 Worker / 静态站 / 全栈 | `--prebuilt`、`--mode`、`--tag`、`--message`、`--worker`、`--secrets-file`、`--provision`、`-f/--force`、`--dispatch-namespace`、`--containers-rollout` | `--dry-run` 会**真的执行构建**再校验 |
| `cf deploy ./dist` | 跳过构建，把目录当**纯静态资源 Worker** 上传 | 同上 | 位置参数只用于 assets-only 项目；有服务端代码要走委托构建 |
| `cf previews deploy` | 部署 Worker Preview | `--preview-name`（默认取 CI/分支）、`--prebuilt`、`--worker`、`--secrets-file` | 预览名在无分支时必须显式给 |
| `cf previews delete <name>` | 删除 Preview | — | |
| `cf init [dir]` | 新建或接管项目 | `--install/--no-install`、`--package-manager`、`--dry-run` | 会写文件、装依赖；空目录拿到 hello-world Worker |
| `cf migrate` | 把 Wrangler 配置转成 `cloudflare.config.ts` | `--wrangler-config <PATH>`、`--dry-run` | 1.0 移除了 `--bundler` / `--no-install` |

### `cf pages` 的真实能力（实测，重要）

- `cf pages deploy [directory]` **执行即报错**：
  `Legacy Pages is not supported in `cf`. To deploy to the new version of Pages on Workers, use `cf deploy` instead.`（退出码 1）
- `cf pages --dry-run` 仍能过参数校验，**但这不代表能部署**。
- `cf pages` 其余子命令是管理类：`create` / `get` / `edit` / `delete` / `list` / `domains` / `deployments` / `source` / `build-cache`。

结论：**Pages 目标的部署命令继续用 `npx wrangler pages deploy`**；想把 Pages 迁到 cf，等于迁到 Workers（新版 Pages on Workers），不是换个命令。

## 7. Build Output（实测结构）

```
.cloudflare/output/v1/config.json
.cloudflare/output/v1/workers/default/worker.config.json
.cloudflare/output/v1/workers/default/assets/...
```

`config.json` 实测内容：`{"producer":{"name":"cf","version":"1.0.0"},"buildContext":{"isPreview":false}}`
（**没有 `mode` 字段**，只有 `buildContext.isPreview`；不要把「mode 记录在产物里」当既有事实。）

`worker.config.json`：`{"name":"v9-empty","compatibilityDate":"2026-12-07"}`

`cf deploy --prebuilt` 部署这里已有的产物；`--mode` 必须与产物记录一致，否则上传前就停。**产物可能过期**：存在 `.cloudflare/` 说明跑过 build，部署前应重新构建。

## 8. `.assetsignore`（实测默认规则）

没有 `.assetsignore` 时，实测 stderr 打印的默认跳过列表：

```
.wrangler  .dev.vars*  !.dev.vars.example  .env*  !.env.example
/_worker.js  /_routes.json  /functions  node_modules  .git  .DS_Store  .npmrc
/.cloudflare  /.gitignore  /cloudflare.config.ts  /wrangler.config.ts
/package.json  /tsconfig.json  /package-lock.json
```

两点实务结论：默认就会跳过 `.env*`（好事，避免把密钥传上去）；但**默认规则不覆盖 `.map` 或自定义目录**，需要时自己写 `.assetsignore`。

## 9. 自动配置红线（实测）

在没有 `cloudflare.config.ts` 的目录里：

- `cf deploy --dry-run` 会打印**将要**创建的 `package.json` / `tsconfig.json` / `cloudflare.config.ts`、要装的 `cf` + `typescript`、要改的 `package.json` scripts，然后停在 `Autoconfig process run in dry-run mode, exiting now.`。**dry-run 不落盘**（实测目录与 git status 都干净）。
- `cf deploy`（非 dry-run、无终端、无 stdin）**真的会写**：实测在纯静态目录生成了 `.cloudflare/`（git status 出现 `?? .cloudflare/`），退出码 0，直接以 assets-only 方式部署成功。
- 目录里**有** `package.json` 时，自动配置还会改写 `package.json`、lockfile、`vite.config.ts`，CI 下不询问。

所以：**未迁移的 Wrangler 项目禁止跑 `cf dev` / `cf build` / `cf deploy` / `cf previews deploy` / `cf init`**。要迁移就先 `cf migrate --dry-run` 看差异，用户确认后再 `cf migrate`。

## 10. 非交互与破坏性命令

- 无终端 / CI：提示取默认值；没有默认值直接失败。
- 破坏性命令没有 `--force` 时打印 `Aborted.` 且不改动。官方 GA 文档写退出码 1；实测未认证路径也是 1。**判定看「非零退出 + `Aborted.` 文案 + 无副作用」三者，不要只认某个单一退出码。**
- `--force` 在不同命令上含义不同（`cf deploy --force` = 覆盖流量分配并在 CI 下允许与远端冲突的 Worker 变更）。部署到生产前必须用户确认。

## 11. 账号一致性保护（1.0 破坏性变化）

部署前会校验 `CLOUDFLARE_ACCOUNT_ID` 与 Build Output 里记录的 `accountId`：不一致时**在发请求前就失败**。多账号环境下先固定 `CLOUDFLARE_ACCOUNT_ID`，不要靠「唯一账号」推断。

## 12. 文件数上限

| 目标 | Free | Paid | 放宽条件 |
|---|---|---|---|
| Workers Static Assets | 20,000 | 100,000 | 官方原文把门槛限定为「in Wrangler 需 >= 4.34.0」；**cf 走 Build Output，无此版本门槛** |
| Pages | 20,000 | 100,000 | Pages 项目设置 `PAGES_WRANGLER_MAJOR_VERSION=4`（仍是必需） |

`check-build.mjs --cli cf` 只认「目标 workers + 显式 `--plan paid`」；`--cli cf` 配 `--target pages` 在免费、付费和跳过静态检查的模式下都判冲突，退出 2。

## 13. 遥测

实测 `cf cli telemetry status` → `Status: Enabled`（**默认开启**）。关闭：`cf cli telemetry disable`，或每次调用加 `CF_SEND_TELEMETRY=false`；`DO_NOT_TRACK` 同样生效。

## 14. 与官方 skills 的关系

Cloudflare 官方 `cloudflare/skills` 仓库已有 `cf-cli` skill（讲「何时用 cf、何时用 Wrangler」）和 `wrangler` skill。本技能的定位不是重复命令发现，而是**多平台选型 + 大陆风险 + 迁移回滚 + 真实 HTTP 验收**；命令细节用 `cf cli search` / `cf schema` / `cf docs search` 现查，不要在这里硬背。

## 15. 实测记录（2026-12-10，cf 1.0.0）

| 编号 | 实测动作 | 结果 |
|---|---|---|
| V1 | `cf pages deploy .` / `cf pages deploy . --dry-run` | 真实执行报 "Legacy Pages is not supported"（退出 1）；dry-run 只校验参数 |
| V2 | `cf auth whoami`（未登录 / 假 Token / 已登录） | 默认 JSON；未登录退出码 0；假 Token → `authenticated:true` 且 `accounts:[]` |
| V3 | 未认证执行 API 命令 | 退出码 1，stderr 结构化错误框并提示 `--temporary-account` |
| V4 | `cf deploy . --temporary-account` | stdout 空，URL/Version ID 全在 stderr；输出 `https://<name>.<random>.workers.dev` |
| V5 | Workers 限额页 | Static Assets 20,000 / 100,000；4.34.0 门槛明确限定 "in Wrangler" |
| V6 | Pages 限额页 | 仍要求 `PAGES_WRANGLER_MAJOR_VERSION=4` 才能用 100,000 |
| V7 | `.bin/cf.cmd` / `npx --no-install cf` / `cloudflare` 别名 | 三者都返回 1.0.0，三段式解析可直接复用 |
| V8 | `package.json` engines | `^22.23.0 \|\| ^24.22.0 \|\| ^26.12.0` |
| V9 | 无配置目录 `cf deploy --dry-run` / `cf deploy` | dry-run 只打印计划不落盘；真实 deploy 生成 `.cloudflare/` |
| V10 | `cf build` 后产物结构 | 见 §7；`config.json` 无 `mode` 字段 |
| V11 | `cf cli telemetry status` | `Status: Enabled`（默认开） |
| V12 | 未登录提示 | 存在 `--temporary-account`：用临时账号并打印 claim URL，60 分钟内可认领 |

`cf build` 的额外实测：项目没装 `@cloudflare/vite-plugin` 或 `wrangler` 时报
`No Cloudflare dev server is installed`（退出 1）。纯静态项目不需要 `cf build`，直接 `cf deploy <目录>`。

## 来源

- 1.0 GA 公告：https://developers.cloudflare.com/changelog/post/2026-12-08-general-availability/
- CLI 概览：https://developers.cloudflare.com/cf/
- 安装与认证：https://developers.cloudflare.com/cf/get-started/
- 项目命令：https://developers.cloudflare.com/cf/projects/
- 与 Agent 协作：https://developers.cloudflare.com/cf/agents/
- CI 与非交互：https://developers.cloudflare.com/cf/ci/
- Wrangler 迁移：https://developers.cloudflare.com/cf/wrangler/
- 命令映射：https://developers.cloudflare.com/cf/wrangler/reference/
- Workers 限额：https://developers.cloudflare.com/workers/platform/limits/
- Pages 限额：https://developers.cloudflare.com/pages/platform/limits/
