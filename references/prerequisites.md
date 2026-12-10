# 前提条件

这份技能能跑起来，取决于本机工具链和 Cloudflare 账号状态。缺什么就明确说，不要假设。

## 1. Cloudflare 账号

- 注册地址：`https://dash.cloudflare.com/sign-up`
- 需要：邮箱、密码、邮箱验证。官方注册流程没有要求绑定支付方式。
- 免费计划可以创建 Pages、Workers，并使用各自的免费额度。
- 以下情况需要付款方式或订阅：
  - 升级 Workers Paid（$5/月/账号）
  - 使用 R2（首次要在控制台走一次 checkout，免费额度也需开通）
  - 超出免费额度后继续使用计量产品
  - 使用 Containers（产品要求 Workers Paid；Docker 只影响本地构建/推送，见第 5 节）

查当前套餐：控制台 `Manage Account → Billing → Subscriptions`。查 R2 是否开通：`npx wrangler r2 bucket list`，返回权限或订阅错误即未开通。

检查是否已登录：

```bash
npx wrangler whoami     # Wrangler 项目
cf auth whoami          # cf 项目（默认输出 JSON）
```

`wrangler whoami` 会显示账号邮箱和账号 ID，未登录时以非零状态退出。**`cf auth whoami` 不一样：未登录时退出码也是 0**，必须看输出里的 `authenticated`（详见 `references/cf-cli.md` §5）。两套 CLI 的凭据互相独立，登录一个不等于另一个可用。

`whoami --json` 是官方文档化的 flag（Wrangler → General commands：`--json`，官方原文：“Return user information as JSON. Exits with a non-zero status if not authenticated.”）；`wrangler auth token --json` 同样是官方命令。本技能的 `probe.mjs` 仍以**纯文本 whoami** 做基本登录判定：不依赖 JSON 字段结构，跨 Wrangler 版本更稳；`--json` 只作可选增强，旧版本不支持或调用失败都不影响「已登录」结论。官方页面：https://developers.cloudflare.com/workers/wrangler/commands/general/

## 2. 登录方式：三选一

| 场景 | 命令 | 说明 |
|---|---|---|
| 本地桌面 | `npx wrangler login` | 默认自动打开浏览器，OAuth 回调 `localhost:8976` |
| 只想复制链接 | `npx wrangler login --browser=false` | 不自动开浏览器，打印链接 |
| 远程 SSH / 容器 / Codespaces | `npx wrangler login --device` | 使用 OAuth Device Grant，不依赖 localhost 回调；终端会给一个验证码 |
| CI / 完全无头 | 不登录，设置 `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` | 官方推荐做法；Git 集成也需要仓库管理员在控制台授权 |

`--device` 仍然会尝试打开浏览器；在纯终端环境加 `--browser=false`。设备码 5 分钟内有效。

> `wrangler login` 是交互式流程：执行后要在终端等待并完成 Allow。常见 OAuth 等待超时约 2 分钟；不要把它挂后台无人值守。超时后重跑，或改用 `--device` / API Token。

容器里如果坚持用回调流程，需要把宿主机的 8976 映射到容器，并加 `--callback-host=0.0.0.0`；否则用 `--device` 更简单。

## 2.1 Cloudflare CLI（`cf`）的安装与登录

只有 cf 项目（有 `cloudflare.config.ts`）或要用 cf 的资源类命令时才需要。**Wrangler 项目不要装 cf 去跑 dev/build/deploy**。

```bash
npm i -g cf          # 也可项目内 npm i -D cf
cf --version
cf auth login        # OAuth；远程/无头用 cf auth login --no-browser
cf auth whoami
```

- **Node 要求**：`^22.23.0 || ^24.22.0 || ^26.12.0`（`cf@1.0.0` 的 `engines`，实测）。22.0 这种不满足；不支持 Bun。
- 可执行名有 `cf` 和 `cloudflare` 两个；PATH 上有别的同名命令时用 `cloudflare`。
- **`cf` 不复用 Wrangler 的登录**，也不支持 Global API Key。要重新登录就 `cf auth login`，CI 用 `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`。
- 命名 profile：`cf auth create <name>` → `cf auth activate <name> [dir]`；切换账号时用它，不要靠改全局 Token。
- `.env` / `.env.local` / `.env.<MODE>` 里出现 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_ZONE_ID` 等键时，`cf` 会自动读取。**含真 Token 的 `.env` 不要提交进仓库。**

## 2.2 项目该用哪个 CLI

看配置，不看喜好：有 `cloudflare.config.ts` → cf；只有 `wrangler.*` → wrangler；两者都有 → 先确认哪套生效（冲突要处理）；都没有 → cf（`cf init` 会写文件，需用户同意）。`scripts/detect-project.mjs` 的 `cloudflare.cli` 字段就是这个判定。

## 3. API Token

创建路径：

1. 登录控制台
2. **My Profile → API Tokens → Create Token**（直接打开 `https://dash.cloudflare.com/profile/api-tokens`）
3. 选模板或从空白开始
4. 设置权限、账号范围、有效期
5. 创建后**只显示一次**，立即保存到密码管理器或 CI secret

部署所需的最小权限（按实际用到的产品勾选）：

| 产品 | 权限 |
|---|---|
| Pages | Account → Cloudflare Pages → Edit |
| Workers | Account → Workers Scripts → Edit |
| KV（如使用） | Account → Workers KV Storage → Edit |
| D1（如使用） | Account → D1 → Edit |
| R2（如使用） | Account → R2 → Edit |
| 自定义域名自动化（可选） | Zone → DNS → Edit；Zone → Zone → Read |

不要用 Global API Key。不要把 Token 写进 `wrangler.toml`、`.env`、仓库或聊天记录。

验证 Token：

```bash
curl "https://api.cloudflare.com/client/v4/user/tokens/verify" \
  --header "Authorization: Bearer $CLOUDFLARE_API_TOKEN"
```

返回 `"status": "active"` 才算有效。

## 4. Account ID

三个入口，任选：

- Account Home → 搜索 `Copy account ID` → 选择结果
- Workers & Pages → 页面底部 **Account Details** → Account ID 旁的复制按钮
- 域名 Overview → 页面底部 **API** 区域 → Account ID

CI 里设置：

```bash
export CLOUDFLARE_ACCOUNT_ID="..."
export CLOUDFLARE_API_TOKEN="..."
```

## 5. 本机工具

| 工具 | 要求 | 检查 |
|---|---|---|
| Node.js | 脚本最低 18；部署建议 22+（Wrangler 只支持 Current / Active / Maintenance）；用 cf 则必须 `^22.23 / ^24.22 / ^26.12` | `node -v` |
| Wrangler | 项目内安装或用 `npx wrangler`（Wrangler 项目） | `npx wrangler --version` |
| Cloudflare CLI（`cf`） | 只有 cf 项目需要；`npm i -g cf` | `cf --version` |
| Git | 任意较新版本 | `git --version` |
| GitHub CLI | 可选，仓库自动化才需要 | `gh --version` / `gh auth status` |
| Docker | 只有本地构建/推送 Containers 镜像时才需要 | `docker info`；预构建镜像或 CI/Workers Builds 构建都不强制本机 Docker |

> **区分「本地 Docker 环境要求」和「Cloudflare Containers 产品要求」**：Containers 产品本身只要求 Workers Paid；本地 Docker 只用于本地构建/推送镜像。没有本地 Docker 时，先问能否用预构建镜像或 CI/Workers Builds，不要直接排除 Containers。

Wrangler 的系统要求（官方）：

- macOS **13.5+**
- Windows **11**
- Linux，glibc **2.35+**

Windows 10 不在官方支持范围内。WSL2 的 Ubuntu 22.04+ 通常满足 glibc 要求，但浏览器登录回调可能不通，优先用 `--device` 或 Token。

安装 Wrangler 的推荐方式是项目内安装：

```bash
npm i -D wrangler@latest
npx wrangler --version
```

不想改 `package.json` 时，直接 `npx wrangler@latest ...`。

## 6. 域名与 DNS

只有绑定自定义域名时才需要：

- **Pages + apex 域名**：域名的 NS 必须在 Cloudflare（作为 zone 接入）。
- **Pages + 子域名**：可以在外部 DNS 建一条 CNAME 指向 `<project>.pages.dev`；但必须先在 Pages 项目里添加域名，再去加 CNAME，否则 522。
- **Workers + 任意自定义域名**：域名的 NS 必须在 Cloudflare。
- 如果域名有 CAA 记录，确认允许 Cloudflare 的 CA 签发证书。

## 7. GitHub 侧

- 仓库读权限（公开仓库不需要额外授权）。
- Git 集成 / Workers Builds 需要仓库管理员在 Cloudflare 控制台完成授权；CLI 不能替代。
- 如果技能要代你创建仓库或改 DNS，才需要 GitHub CLI 登录或额外的 Token。

## 8. 缺条件时的处理

| 缺什么 | 技能应该怎么做 |
|---|---|
| 没账号 | 给注册链接和步骤，停止部署 |
| 没登录 | 给对应 CLI 的 `login` 命令（wrangler 项目 `npx wrangler login`，cf 项目 `cf auth login`），停止部署 |
| 没 Token / Account ID | 给创建路径和权限表，停止 CI 部署 |
| 没域名 | 先部署到 `pages.dev` / `workers.dev`，不要阻塞 |
| 没 R2 订阅 | 如果项目不需要 R2，跳过；需要就先开通 |
| 免费计划却要用 Containers | 明确说明必须 Workers Paid，给「升级」和「换方案」两个选项 |
| 没 Docker 却要 Containers | 先判断能否用预构建镜像或 CI/Workers Builds 构建；能构建就不受本地 Docker 限制，不能构建再准备 Docker 或换方案，不要直接排除 Containers |
| 没 Git 集成权限 | 用 Direct Upload / `wrangler deploy` 先完成预览，再让管理员接 Git |

## 来源

- 创建账号：https://developers.cloudflare.com/fundamentals/account/create-account/
- 创建 API Token：https://developers.cloudflare.com/fundamentals/api/get-started/create-token/
- 查找 Account ID：https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/
- Wrangler 登录与无头：https://developers.cloudflare.com/workers/wrangler/commands/general/
- Wrangler 系统要求：https://developers.cloudflare.com/workers/wrangler/install-and-update/
- cf 安装与认证：https://developers.cloudflare.com/cf/get-started/
- R2 开通：https://developers.cloudflare.com/r2/get-started/
- Containers 镜像/预构建：https://developers.cloudflare.com/containers/guides/image-management/
