# 安全与供应链

部署把代码执行从一台机器搬到了 CI 和云账号。新增攻击面是：凭证、第三方 Action、预览地址、构建依赖。

## 1. Cloudflare 凭证

- 用 **API Token**，不要用 Global API Key。
- 最小权限：只给需要的账号和产品（Pages:Edit / Workers Scripts:Edit，按需 KV/D1/R2:Edit）。不要顺手给 Zone:Edit。
- 一个环境一个 Token；CI 只给部署 job，不给构建 job。
- 放 GitHub **environment secret**，不要放仓库级 secret。
- 定期轮换；怀疑泄漏立即撤销。

```bash
export CLOUDFLARE_API_TOKEN="..."
export CLOUDFLARE_ACCOUNT_ID="..."
npx wrangler whoami
```

不要打印 Token 值。`wrangler whoami` 显示账号，不显示密钥。

### 1.1 `cf` 的凭证与遥测

`cf` 在 1.0 GA 后成为官方默认 CLI，但它有**独立的凭证存储**，不复用 Wrangler 登录，也不支持 Global API Key：

- 登录态在命名 profile 里（`cf auth list` / `create` / `activate`）。删除 profile 才算真正清掉本机凭证（`cf auth delete <name>`）。
- 凭据优先级：`CLOUDFLARE_API_TOKEN` > `--profile` > `CLOUDFLARE_AUTH_PROFILE` > 目录绑定 profile > 默认 profile。用 `--profile` 时注意别把生产 Token 带到别人的项目目录。
- **`.env` 会被自动读取**：`.env` / `.env.local` / `.env.<MODE>` 里的 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_ZONE_ID`、`CLOUDFLARE_ACCESS_CLIENT_ID/SECRET` 等都会被 cf 拿去用。仓库里的 `.env` 必须进 `.gitignore`；不要让 Agent 打印 `.env` 内容，只报键名。
- **遥测默认开启**（实测 `cf cli telemetry status` → `Status: Enabled`）。要关：`cf cli telemetry disable`，或每次调用 `CF_SEND_TELEMETRY=false`，`DO_NOT_TRACK` 同样生效。CI 里建议显式关闭。
- `--force` 在不同命令上语义不同（`cf deploy --force` = 覆盖流量分配、并允许 CI 下与远端冲突的 Worker 变更）。看到 `--force` 先确认它到底放开的是什么，不要当「跳过确认」用。
- 非交互（CI/无终端）下破坏性命令没有 `--force` 会打印 `Aborted.` 且不改动——这是保护，不要为了让 CI 过就无脑加 `--force`。
- 部署前会校验 `CLOUDFLARE_ACCOUNT_ID` 与 Build Output 记录的 `accountId`；多账号环境必须显式固定账号，不要靠「唯一账号」推断。

## 2. GitHub Actions 权限

在 workflow 或 job 上声明最小权限：

```yaml
permissions:
  contents: read
  pages: write       # 只有 Pages 部署需要
  id-token: write    # deploy-pages 的 OIDC 需要
```

Workers 部署通常 `contents: read` 就够。

避免：

- `permissions: write-all`
- `pull_request_target` + checkout PR 代码（fork PR 能拿到 secrets 和写权限）
- 任何分支都能部署生产，且没有环境保护规则

给 `github-pages` environment 加保护规则，只允许默认分支部署生产。

## 3. 第三方 Action 固定版本

`uses: actions/checkout@v4` 指向一个可移动 tag。固定到完整 SHA：

```yaml
- uses: actions/checkout@08eba0b27e820071cde6df949e0beb9ba4906955 # v4.3.0
```

- 优先用官方（`actions/*`）或审计过的 Action。
- 用 Dependabot 的 `github-actions` 生态提 PR，不要手动改 tag。
- 检查 `run:` 里有没有 `curl ... | bash` 这种直接执行远程脚本的步骤。

## 4. 密钥

- 仓库级 secret 对所有 workflow 可见；部署凭证用 **environment secret**。
- secret 写入后不能读回；删 commit 不能从历史里移除。**先轮换**。
- `echo`、`set -x`、错误堆栈都可能泄漏；GitHub 的掩码不是万能的（base64、拼接可绕过）。
- 不要提交 `.env`、`.dev.vars`、`node_modules/.cache/wrangler`，或含 Token 的 `cloudflare.config.ts`。
- 构建期变量会进入产物；产物公开，就等于值公开。

## 5. 预览部署

- `https://<hash>.<project>.pages.dev` 默认公开。
- 含后台、测试数据、未发布内容的预览，用 Cloudflare Access 保护。
- `X-Robots-Tag: noindex` 不是访问控制。
- 预览不要连生产数据库。

## 6. 构建供应链

- 有锁文件时用 `npm ci`，不要 `npm install`。
- 提交锁文件。
- 固定运行时（`actions/setup-node` 指定大版本；不要依赖 runner 默认值）。
- Python 用 hash 固定的 requirements。PyPI 重新打包 sdist 会让旧 hash 失效；过渡期保留两个 hash。
- 不要把依赖升级和平台迁移放在同一个 PR。

## 7. 验收请求的重定向边界

`verify-deployment.mjs` 只发 GET / HEAD / OPTIONS，且用 `redirect: "manual"`。它**只自动跟随同源重定向**（同源 = 协议 + 主机 + 端口，判定在 `scripts/redirect-policy.mjs`）：

- 跨源（`127.0.0.1`、内网 IP、别的主机或端口、HTTP ↔ HTTPS 协议变化）不请求目标，只记录 Location、状态码和重定向链；主站标 `warn` + `verified: false`，资源标 `warn`。
- `file:` / `data:` / `ftp:` 等非 HTTP(S) 目标直接拒绝。
- 主站、资源与 `--backup` 共用 `MAX_REDIRECTS=5`：最多跟随 5 次同源重定向并额外请求一次最终地址；最终地址仍返回 3xx（第 6 次重定向）才判超限，且不请求它的目标。跨源恰好发生在边界时仍按跨源分类、不跟随。
- Location 缺失或无法解析、重定向循环 / 超过跳数，各自单独分类并判失败，详见 `references/verification.md` 的 `redirectOutcome`。
- 备用站是否跳到主站只靠解析 `hops[].location` 判断，不需要为了识别去请求主站。
- 首页里的子资源引用（`src` / `srcset` / `poster` / `<object data>` / `<link href>`；导航链接、canonical、`<base>` 不算）会先解析再按 origin 过滤：跨源、畸形地址只记进 `ignored`，不发请求。包括 `\127.0.0.1:port/...` 这种会被 URL 解析成协议相对地址的伪装写法。
- HTML 识别统一走 `scripts/html-scan.mjs`（显式状态机，零依赖），不再用标签正则：注释、RAWTEXT（script/style/xmp/iframe/noembed/noframes）、RCDATA（title/textarea）、template、属性值和畸形标签里的伪标签不会被当成真实元素。改解析规则只改这个模块并补回归测试。
- 登录态判定统一走 `scripts/wrangler-auth.mjs`，且是 fail-closed：`whoami` 退出码 0 但输出为空 / `loggedIn:false` / 没有邮箱或 Account ID 等正向证据时判 unknown，不会让 `canDeploy` 或 `probe` ready。
- 只有最终 200 的首页才做内容检查；4xx/5xx 错误页的 title/canonical/资源不作为站点证据。

这条边界防止被验收的站点用 3xx 把脚本导向本机回环地址、内网服务或云厂商元数据端点。**跨源目标返回 200 也不是原始站点的通过证据**；要确认跨源跳转是否符合预期，人工用浏览器另行访问。

## 8. 凭证泄漏后的顺序

1. **先撤销/轮换**。
2. 查 Cloudflare Audit Log 和 GitHub Security Log，确认有没有被使用。
3. 看有没有新建 Token、部署、成员、DNS 记录。
4. 再清理历史（`git filter-repo`），并通知所有协作者重新 clone。
5. 复盘：为什么凭证会在那里，是流程问题还是权限过大。

## 检查清单

- [ ] API Token 限定单账号、最小产品权限
- [ ] cf 项目用独立 profile 或 `CLOUDFLARE_API_TOKEN`，没有混用 wrangler 登录态
- [ ] CI 里显式关闭 cf 遥测（`CF_SEND_TELEMETRY=false` 或 `DO_NOT_TRACK=1`）
- [ ] `.env` 在 `.gitignore` 里，报告与日志只有键名
- [ ] Token 放 environment secret，不放仓库 secret
- [ ] workflow 显式声明 `permissions`
- [ ] 第三方 Action 固定到 SHA
- [ ] 没有 `pull_request_target` + PR 代码 checkout
- [ ] 生产部署有环境保护规则
- [ ] 预览有保护，或明确接受公开
- [ ] 产物和报告里没有密钥
- [ ] 验收结果里跨源重定向写成「目标未验证」，没有被当成通过
- [ ] 锁文件已提交并在 CI 使用
- [ ] 轮换路径有记录

## 来源

- GitHub Actions 安全加固：https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions
- Cloudflare API Token：https://developers.cloudflare.com/fundamentals/api/get-started/create-token/
- cf 认证与 profile：https://developers.cloudflare.com/cf/get-started/
- Cloudflare Access：https://developers.cloudflare.com/cloudflare-one/applications/
