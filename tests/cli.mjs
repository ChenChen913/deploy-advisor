import path from "node:path";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { resolvePlan } from "../scripts/check-build.mjs";
import { parseDeployUrl, parseCfDeployOutput, verifyDeployedUrl, evaluateDeployProbe } from "../scripts/deploy-verdict.mjs";
import { classifyCfWhoami } from "../scripts/cf-auth.mjs";
import { classifyWranglerWhoami, extractAccountId } from "../scripts/wrangler-auth.mjs";
import { resolveCli, supportsCfNode } from "../scripts/cli-resolve.mjs";

export async function runCliTests({ root, work, assert, w, json, detect }) {
  // ---------------------------------------------------------------- 链路探针（本地假 wrangler，不接触真实账号）
  // 在项目子目录中运行时，阻止 git 向上找到开发者的真实远端。
  const fixtureEnv = {
    ...process.env, GIT_CEILING_DIRECTORIES: fs.realpathSync(work), CLOUDFLARE_API_TOKEN: "",
    CLOUDFLARE_ACCOUNT_ID: "", CF_FAKE_DEPLOY_URL: "", npm_config_offline: "true",
  };
  const probeArgs = ["--require", path.join(root, "tests/fixtures/probe-network.cjs"), path.join(root, "scripts/probe.mjs")];
  function installFake(bin, name, body) {
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, `fake-${name}.mjs`), body);
    if (process.platform === "win32") {
      fs.writeFileSync(path.join(bin, `${name}.cmd`), `@echo off\r\nnode "%~dp0fake-${name}.mjs" %*\r\n`);
    } else {
      fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec node "$(dirname "$0")/fake-${name}.mjs" "$@"\n`, { mode: 0o755 });
    }
  }
  const probeDir = path.join(work, "probe-cwd");
  const probeBin = path.join(probeDir, "node_modules", ".bin");
  fs.mkdirSync(probeBin, { recursive: true });
  const fakeWrangler = [
    'import fs from "node:fs";',
    'if (process.env.PROBE_CALL_LOG) { try { fs.appendFileSync(process.env.PROBE_CALL_LOG, process.argv.slice(2).join(" ") + "\\n"); } catch { /* 测试辅助，失败不影响探针 */ } }',
    "const a = process.argv.slice(2);",
    'if (a.includes("--version")) { console.log("4.0.0-fake"); process.exit(0); }',
    'if (a[0] === "whoami" && a.includes("--json")) { console.error("Unknown argument: json"); process.exit(1); }',
    'if (a[0] === "whoami") {',
    '  if (process.env.CF_FAKE_WHOAMI_EMPTY) { process.exit(0); }',
    '  if (process.env.CF_FAKE_WHOAMI_FALSE) { console.log("{\\"loggedIn\\":false}"); process.exit(0); }',
    '  if (process.env.CF_FAKE_WHOAMI_ERROR) { console.error("wrangler crashed"); process.exit(1); }',
    '  if (process.env.CF_FAKE_NOT_LOGGED) { console.log("You are not logged in. Please run npx wrangler login."); process.exit(0); }',
    '  console.log("You are logged in with an OAuth Token, associated with the email probe@example.com!");',
    '  console.log("| Account Name | Account ID |");',
    '  console.log("| probe | abcdef0123456789abcdef0123456789 |");',
    '  process.exit(0);',
    "}",
    'if (a[0] === "deploy") {',
    '  if (process.env.CF_FAKE_DEPLOY_FAIL) { console.error("fake deploy failed"); process.exit(1); }',
    '  if (process.env.CF_FAKE_DEPLOY_URL) { console.log("Published " + process.env.CF_FAKE_DEPLOY_URL); }',
    '  else { console.log("Deployed successfully (no URL in this output)"); }',
    '  process.exit(0);',
    "}",
    'if (a[0] === "delete") {',
    '  if (process.env.CF_FAKE_DELETE_FAIL) { console.error("fake delete failed"); process.exit(1); }',
    '  console.log("Successfully deleted");',
    "  process.exit(0);",
    "}",
    "process.exit(1);",
  ].join("\n");
  installFake(probeBin, "wrangler", fakeWrangler);
  const runProbe = (extraEnv = {}, extraArgs = []) => {
    const r = spawnSync(process.execPath, [...probeArgs, "--json", "--timeout", "3000", ...extraArgs], {
      encoding: "utf8", cwd: probeDir, timeout: 40000,
      env: { ...fixtureEnv, ...extraEnv },
    });
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* 交给断言报告原始输出 */ }
    return { code: r.status, json: parsed, out: r.stdout, err: r.stderr };
  };
  const spawnProbe = (args, extraEnv = {}) => spawnSync(process.execPath, [...probeArgs, ...args], {
    encoding: "utf8", cwd: probeDir, timeout: 40000,
    env: { ...fixtureEnv, ...extraEnv },
  });
  const pDefaultTimeout = spawnProbe(["--json"]);
  let pDefaultTimeoutJson = null;
  try { pDefaultTimeoutJson = JSON.parse(pDefaultTimeout.stdout); } catch { /* 断言里报告原始输出 */ }
  assert("探针 CLI：不传 --timeout 时使用默认 15000 并正常执行",
    pDefaultTimeout.status !== null && pDefaultTimeoutJson !== null
      && Array.isArray(pDefaultTimeoutJson.checks) && !/用法错误/.test(pDefaultTimeout.stderr || ""),
    `code=${pDefaultTimeout.status} out=${(pDefaultTimeout.stdout || "").slice(0, 100)} err=${(pDefaultTimeout.stderr || "").slice(0, 100)}`, "boundary");

  const pOk = runProbe();
  assert("探针 CLI：合法 --timeout 正整数保持原有行为",
    pOk.json !== null && Array.isArray(pOk.json.checks) && !/用法错误/.test(pOk.err || ""),
    `code=${pOk.code} out=${(pOk.out || "").slice(0, 100)} err=${(pOk.err || "").slice(0, 100)}`, "boundary");

  // --timeout 必须是有限正整数且不超过 Node.js 定时器上限；非法参数必须在任何网络/
  // wrangler/部署调用之前以退出码 2 结束，而不是包装成网络失败。fake wrangler 的
  // PROBE_CALL_LOG 证明这些进程没有再走到 wrangler/部署阶段（校验代码在 fetch 之前）。
  {
    const callLog = path.join(probeDir, "invalid-timeout-calls.log");
    fs.rmSync(callLog, { force: true });
    const invalidTimeoutCases = [
      ["非数字 abc", ["--timeout", "abc"]],
      ["负数 -1", ["--timeout", "-1"]],
      ["零 0", ["--timeout", "0"]],
      ["小数 1.5", ["--timeout", "1.5"]],
      ["超出定时器上限", ["--timeout", "2147483648"]],
      ["缺少值", ["--timeout"]],
      ["空字符串", ["--timeout", ""]],
    ];
    let invalidBad = 0;
    let invalidDetail = null;
    for (const [name, args] of invalidTimeoutCases) {
      const startedAt = Date.now();
      const r = spawnProbe(["--json", "--deploy", ...args], { PROBE_CALL_LOG: callLog });
      const elapsed = Date.now() - startedAt;
      const ok = r.status === 2 && !String(r.stdout || "").trim()
        && /用法错误/.test(r.stderr || "") && /--timeout/.test(r.stderr || "")
        && !/无法访问|api\.cloudflare\.com|网络连接失败/.test(r.stderr || "")
        && elapsed < 2000;
      if (!ok) {
        invalidBad++;
        if (!invalidDetail) invalidDetail = { name, code: r.status, elapsed, out: String(r.stdout || "").slice(0, 80), err: String(r.stderr || "").slice(0, 160) };
      }
    }
    const callLogText = fs.existsSync(callLog) ? fs.readFileSync(callLog, "utf8").trim() : "";
    assert("探针 CLI：非法 --timeout 全部退出码 2 且不进入网络/部署阶段",
      invalidBad === 0 && callLogText === "",
      JSON.stringify({ invalidBad, invalidDetail, wranglerCalls: callLogText.slice(0, 200) }), "adversarial");
  }
  const pAuth = pOk.json?.checks?.find((c) => c.id === "auth");
  assert("探针：whoami --json 调用失败时不误判未登录", pAuth?.status === "pass", pAuth ? JSON.stringify(pAuth) : `out=${pOk.out.slice(0, 200)} err=${pOk.err.slice(0, 200)}`);
  assert("探针：从纯文本提取 Account ID", pOk.json?.checks?.some((c) => c.id === "account-id" && c.status === "pass" && c.accountId === "abcdef0123456789abcdef0123456789"), JSON.stringify(pOk.json?.checks?.find((c) => c.id === "account-id")));
  assert("探针：wrangler 版本探测通过", pOk.json?.checks?.some((c) => c.id === "wrangler" && c.status === "pass"), JSON.stringify(pOk.json?.checks?.find((c) => c.id === "wrangler")));
  assert("探针：OAuth 登录态如实跳过 Token 权限检查", pOk.json?.checks?.some((c) => c.id === "api-read" && c.status === "skip"), JSON.stringify(pOk.json?.checks?.find((c) => c.id === "api-read")));
  const pNo = runProbe({ CF_FAKE_NOT_LOGGED: "1" });
  assert("探针：文本明确未登录时判 blocked", pNo.json?.checks?.some((c) => c.id === "auth" && c.status === "fail") && pNo.json?.status === "blocked" && pNo.code === 2, `status=${pNo.json?.status} code=${pNo.code}`);
  const pEmpty = runProbe({ CF_FAKE_WHOAMI_EMPTY: "1" });
  assert("探针：whoami 退出码 0 但空输出不得判已登录（fail-closed）",
    pEmpty.json?.checks?.find((c) => c.id === "auth")?.status === "fail" && pEmpty.json?.status === "blocked" && pEmpty.code === 2,
    JSON.stringify({ auth: pEmpty.json?.checks?.find((c) => c.id === "auth"), status: pEmpty.json?.status, code: pEmpty.code }), "adversarial");
  const pFalse = runProbe({ CF_FAKE_WHOAMI_FALSE: "1" });
  assert("探针：whoami 输出 loggedIn:false 判 blocked",
    pFalse.json?.checks?.find((c) => c.id === "auth")?.status === "fail" && pFalse.code === 2,
    JSON.stringify(pFalse.json?.checks?.find((c) => c.id === "auth")), "adversarial");
  const pErr = runProbe({ CF_FAKE_WHOAMI_ERROR: "1" });
  assert("探针：whoami 执行失败与未登录分开报告",
    pErr.json?.checks?.find((c) => c.id === "auth")?.status === "fail" && /执行失败/.test(pErr.json?.checks?.find((c) => c.id === "auth")?.detail || ""),
    JSON.stringify(pErr.json?.checks?.find((c) => c.id === "auth")), "boundary");

  // 登录判定纯函数：未知/本地化输出不能当成已登录；多账号不替用户选。
  const authCases = [
    [{ ok: true, stdout: "已登录", stderr: "" }, "unknown", "本地化但无正向证据"],
    [{ ok: true, stdout: "You are logged in with an OAuth Token, associated with probe@example.com!", stderr: "" }, "logged-in", "英文登录 + 邮箱"],
    [{ ok: true, stdout: "You are logged in with an OAuth Token.\nWarning: no account selected", stderr: "" }, "logged-in", "已登录但未选账号"],
    [{ ok: true, stdout: "You are not logged in. Please run npx wrangler login.", stderr: "" }, "logged-out", "明确未登录"],
    [{ ok: true, stdout: "", stderr: "" }, "unknown", "空输出"],
    [{ ok: false, stdout: "", stderr: "boom", error: "ENOENT" }, "error", "执行失败"],
    [{ ok: false, stdout: "You are not logged in.", stderr: "" }, "logged-out", "非零退出 + 未登录"],
  ];
  for (const [input, expected, label] of authCases) {
    const got = classifyWranglerWhoami(input);
    assert(`登录判定：${label} 判 ${expected}`, got.state === expected, JSON.stringify(got), "unit");
  }
  const multiAccount = "| Account Name | Account ID |\n| a | aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa |\n| b | bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb |";
  assert("登录判定：多账号 whoami 不替用户选 Account ID", extractAccountId(multiAccount) === null, JSON.stringify(extractAccountId(multiAccount)), "unit");

  // ---------------------------------------------------------------- cf（Cloudflare CLI 1.0）
  // 实测事实（2026-12-10，cf 1.0.0）：`cf auth whoami` 默认输出 JSON，**未登录时退出码仍是 0**，
  // 假 Token 时 authenticated=true 但 accounts 为空、tokenValid=null。所以「退出码 0 = 已登录」
  // 在这里必然 fail-open，必须解析字段。
  const cfAuthCases = [
    [{ ok: true, stdout: JSON.stringify({ authenticated: false, error: "Not logged in", profile: { name: "default", source: "default", overridden: false } }) }, "logged-out", "未登录 JSON（退出码 0）"],
    [{ ok: true, stdout: JSON.stringify({ authenticated: true, authSource: "CLOUDFLARE_API_TOKEN environment variable", tokenValid: null, accounts: [], profile: { name: "default" } }) }, "unknown", "假 Token：已认证但无账号、Token 未校验"],
    [{ ok: true, stdout: JSON.stringify({ authenticated: true, accounts: [{ id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }], tokenValid: false }) }, "unknown", "tokenValid=false"],
    [{ ok: true, stdout: JSON.stringify({ authenticated: true, authSource: "OAuth", accounts: [{ id: "abcdef0123456789abcdef0123456789" }], profile: { name: "work" } }) }, "logged-in", "单账号 OAuth"],
    [{ ok: true, stdout: JSON.stringify({ authenticated: true, accounts: [{ id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, { id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }] }) }, "logged-in", "多账号"],
    [{ ok: true, stdout: "", stderr: "" }, "unknown", "空输出"],
    [{ ok: true, stdout: "Some banner\n{\"authenticated\":true,\"accounts\":[{\"id\":\"abcdef0123456789abcdef0123456789\"}]}\n", stderr: "" }, "logged-in", "JSON 混在日志里"],
    [{ ok: false, stdout: "", stderr: "boom", error: "ENOENT" }, "error", "执行失败"],
    [{ ok: false, stdout: "Not logged in", stderr: "", error: "exit 1" }, "logged-out", "非零退出 + 明确未登录"],
  ];
  for (const [input, expected, label] of cfAuthCases) {
    const got = classifyCfWhoami(input);
    assert(`cf 登录判定：${label} 判 ${expected}`, got.state === expected, JSON.stringify(got), "unit");
  }
  const cfMulti = classifyCfWhoami({ ok: true, stdout: JSON.stringify({ authenticated: true, accounts: [{ id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, { id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }] }) });
  assert("cf 登录判定：多账号不替用户选 accountId", cfMulti.state === "logged-in" && cfMulti.accountId === null && cfMulti.accountIds.length === 2, JSON.stringify(cfMulti), "adversarial");
  const cfFakeToken = classifyCfWhoami({ ok: true, stdout: JSON.stringify({ authenticated: true, tokenValid: null, accounts: [] }) });
  assert("cf 登录判定：无账号证据绝不判可部署", cfFakeToken.state === "unknown" && /Token 未校验/.test(cfFakeToken.reason), JSON.stringify(cfFakeToken), "adversarial");

  // CLI 解析：项目内 .bin → PATH（须 --version 成功）→ npx --no-install；含空格路径也要能识别。
  const cliLocal = resolveCli("cf", { cwd: path.join(work, "cf env space"), platform: "win32", existsSync: () => true });
  assert("CLI 解析：项目内 .bin 优先且 Windows 用 .cmd", cliLocal.source === "local" && /cf\.cmd$/.test(cliLocal.cmd), JSON.stringify(cliLocal), "unit");
  const cliSpace = resolveCli("cf", { cwd: path.join(work, "cf env space"), platform: "linux", existsSync: () => true });
  assert("CLI 解析：含空格路径仍返回绝对路径（引号由调用方处理）", cliSpace.source === "local" && /cf env space[/\\]node_modules/.test(cliSpace.cmd), JSON.stringify(cliSpace), "boundary");
  const cliPath = resolveCli("cf", { cwd: path.join(work, "nope"), platform: "linux", existsSync: () => false, run: (n, a) => ({ ok: a[0] === "--version" && n === "cf" }) });
  assert("CLI 解析：PATH 上 --version 成功才算可用", cliPath.source === "path" && cliPath.cmd === "cf", JSON.stringify(cliPath), "unit");
  const cliNpx = resolveCli("cf", { cwd: path.join(work, "nope"), platform: "linux", existsSync: () => false, run: () => ({ ok: false }) });
  assert("CLI 解析：都不行时退回 npx --no-install（不联网下载）", cliNpx.source === "npx" && cliNpx.cmd === "npx" && cliNpx.prefix.join(" ") === "--no-install cf", JSON.stringify(cliNpx), "unit");

  // 识别层：项目该用哪个 CLI 只看配置，不看 CLI 版本。
  const cfCfg = `import { defineConfig } from "cf";
  // 注释里的 name: "commented-out" 不能被读到
  const DOC = \`worker: { name: "in-string" }\`;
  export default defineConfig({
    worker: {
      name: "cf-site",
      compatibilityDate: "2026-12-10",
      assets: { directory: "./dist", notFoundHandling: "404-page" },
    },
  });
  `;
  json("cfdet-cf/package.json", { name: "cfdet-cf", scripts: { build: "vite build" }, devDependencies: { vite: "^6.0.0" } });
  w("cfdet-cf/index.html", `<!doctype html><html><body><div id="root"></div></body></html>\n`);
  w("cfdet-cf/cloudflare.config.ts", cfCfg);
  json("cfdet-wrangler/package.json", { name: "cfdet-wrangler", scripts: { build: "vite build" } });
  w("cfdet-wrangler/index.html", `<!doctype html><html><body><div id="root"></div></body></html>\n`);
  w("cfdet-wrangler/wrangler.jsonc", `{ "name": "wrangler-site", "compatibility_date": "2026-11-14", "assets": { "directory": "./dist" } }\n`);
  json("cfdet-both/package.json", { name: "cfdet-both", scripts: { build: "vite build" } });
  w("cfdet-both/index.html", `<!doctype html><html><body><div id="root"></div></body></html>\n`);
  w("cfdet-both/wrangler.jsonc", `{ "name": "both-site", "compatibility_date": "2026-11-14", "assets": { "directory": "./dist" } }\n`);
  w("cfdet-both/cloudflare.config.ts", cfCfg);
  json("cfdet-none/package.json", { name: "cfdet-none", scripts: { build: "vite build" } });
  w("cfdet-none/index.html", `<!doctype html><html><body><div id="root"></div></body></html>\n`);

  const dCf = detect(path.join(work, "cfdet-cf"));
  assert("识别：cloudflare.config.ts 判为 cf 项目且字段来自真实声明（注释/字符串不干扰）",
    dCf.cloudflare?.cli?.state === "cf-config" && dCf.cloudflare?.cli?.recommended === "cf"
      && dCf.cloudflare?.cf?.worker?.name === "cf-site"
      && dCf.cloudflare?.cf?.worker?.assetsDirectory === "./dist"
      && dCf.cloudflare?.cf?.worker?.hasMain === false,
    JSON.stringify({ cli: dCf.cloudflare?.cli, cf: dCf.cloudflare?.cf }), "core");
  assert("识别：cf 配置让 target 置信度升到 high 且指向 workers",
    dCf.target?.suggested === "workers" && dCf.target?.confidence === "high",
    JSON.stringify(dCf.target), "core");
  const dWrangler = detect(path.join(work, "cfdet-wrangler"));
  assert("识别：只有 wrangler 配置时判 wrangler-only 并给出 cf 禁用命令",
    dWrangler.cloudflare?.cli?.state === "wrangler-only" && dWrangler.cloudflare?.cli?.recommended === "wrangler"
      && dWrangler.cloudflare?.cli?.migrateRequired === true
      && (dWrangler.cloudflare?.cli?.forbiddenCommands || []).includes("cf deploy"),
    JSON.stringify(dWrangler.cloudflare?.cli), "core");
  const dBoth = detect(path.join(work, "cfdet-both"));
  assert("识别：两套配置并存时报冲突，不替用户选",
    dBoth.cloudflare?.cli?.state === "both" && dBoth.cloudflare.cli.recommended === null && (dBoth.cloudflare?.cli?.conflicts || []).length === 1,
    JSON.stringify({ cli: dBoth.cloudflare?.cli, risks: dBoth.cloudflare?.risks }), "adversarial");
  const dNone = detect(path.join(work, "cfdet-none"));
  assert("识别：无配置时 recommended=cf 但不要求迁移",
    dNone.cloudflare?.cli?.state === "none" && dNone.cloudflare?.cli?.recommended === "cf"
      && dNone.cloudflare?.cli?.migrateRequired === false,
    JSON.stringify(dNone.cloudflare?.cli), "boundary");

  // 套餐分流：cf 走 Build Output 直传，官方 4.34.0 门槛限定在 Wrangler；cf + Pages 是冲突。
  const planCfWorkers = resolvePlan("paid", { target: "workers", cli: "cf" });
  assert("套餐分流：--cli cf --target workers 直接放宽到 100,000（无 Wrangler 版本门槛）",
    planCfWorkers.planInfo.limit === 100000 && planCfWorkers.planInfo.cli === "cf",
    JSON.stringify(planCfWorkers.planInfo), "core");
  const planCfPages = resolvePlan("paid", { target: "pages", cli: "cf" });
  assert("套餐分流：--cli cf --target pages 判冲突并退回 20,000",
    planCfPages.planInfo.limit === 20000 && (planCfPages.planInfo.missing || []).some((m) => /cf .*Pages|Pages .*cf/.test(m)),
    JSON.stringify(planCfPages.planInfo), "adversarial");
  const cfBadCli = spawnSync(process.execPath, [path.join(root, "scripts/check-build.mjs"), "--dir", path.join(work, "cfdet-cf"), "--mode", "static", "--cli", "nope"], { encoding: "utf8", timeout: 30000 });
  assert("check-build：非法 --cli 以退出码 2 报用法错误", cfBadCli.status === 2 && /未知 CLI/.test(cfBadCli.stderr || ""), `code=${cfBadCli.status} err=${(cfBadCli.stderr || "").slice(0, 120)}`, "boundary");

  // cf 部署输出：URL 与 Version ID 只在 stderr，stdout 是空的。
  const cfDeployLog = { stdout: "", stderr: "Deployed v9-empty triggers\n  https://v9-empty.shiny-echinodon.workers.dev\nCurrent Version ID: 2bbac45f-592f-4741-86e5-fcfc2454f5e3\n" };
  const cfParsed = parseCfDeployOutput(cfDeployLog);
  assert("cf 部署输出：从 stderr 解析 URL / Version ID / Worker",
    cfParsed.url === "https://v9-empty.shiny-echinodon.workers.dev"
      && cfParsed.versionId === "2bbac45f-592f-4741-86e5-fcfc2454f5e3"
      && cfParsed.worker === "v9-empty",
    JSON.stringify(cfParsed), "core");
  assert("cf 部署输出：只有 stdout 时不得编造 URL", parseCfDeployOutput({ stdout: "Deployed successfully", stderr: "" }).url === null, JSON.stringify(parseCfDeployOutput({ stdout: "Deployed successfully", stderr: "" })), "adversarial");

  // 探针端到端：cf 项目里 wrangler 缺失只是 skip，cf 与 cf-auth 才是判定依据。
  const cfProj = path.join(work, "cf-project");
  const cfBin = path.join(cfProj, "node_modules", ".bin");
  fs.mkdirSync(cfBin, { recursive: true });
  const fakeCf = [
    'import fs from "node:fs";',
    'if (process.env.PROBE_CALL_LOG) { try { fs.appendFileSync(process.env.PROBE_CALL_LOG, "cf " + process.argv.slice(2).join(" ") + "\\n"); } catch { /* 测试辅助 */ } }',
    "const a = process.argv.slice(2);",
    'if (a.includes("--version")) { console.log("1.0.0"); process.exit(0); }',
    'if (a[0] === "auth" && a[1] === "whoami") {',
    '  if (process.env.CF_FAKE_CF_LOGGED_OUT) { console.log(JSON.stringify({ authenticated: false, error: "Not logged in", profile: { name: "default" } })); process.exit(0); }',
    '  if (process.env.CF_FAKE_CF_FAKE_TOKEN) { console.log(JSON.stringify({ authenticated: true, tokenValid: null, accounts: [] })); process.exit(0); }',
    '  console.log(JSON.stringify({ authenticated: true, authSource: "OAuth", accounts: [{ id: "abcdef0123456789abcdef0123456789" }], profile: { name: "default" } }));',
    "  process.exit(0);",
    "}",
    "process.exit(1);",
  ].join("\n");
  installFake(cfBin, "cf", fakeCf);
  fs.writeFileSync(path.join(cfProj, "cloudflare.config.ts"), cfCfg);
  fs.writeFileSync(path.join(cfProj, "index.html"), `<!doctype html><html><body><div id="root"></div></body></html>\n`);
  const runCfProbe = (extraEnv = {}) => {
    const r = spawnSync(process.execPath, [...probeArgs, "--json", "--timeout", "3000"], {
      encoding: "utf8", cwd: cfProj, timeout: 40000,
      env: { ...fixtureEnv, ...extraEnv },
    });
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* 断言里报告原始输出 */ }
    return { code: r.status, json: parsed, out: r.stdout, err: r.stderr };
  };
  const cfProbeOk = runCfProbe();
  const cfCheck = (id) => cfProbeOk.json?.checks?.find((c) => c.id === id);
  assert("探针（cf 项目）：wrangler 缺失只是 skip，不拦 cf 部署",
    cfCheck("wrangler")?.status === "skip" && cfCheck("cf")?.status === "pass" && cfCheck("auth")?.status === "skip",
    JSON.stringify({ wrangler: cfCheck("wrangler"), cf: cfCheck("cf"), auth: cfCheck("auth") }), "core");
  assert("探针（cf 项目）：cf-auth 认出单账号并给出 accountId",
    cfCheck("cf-auth")?.status === "pass" && cfCheck("cf-auth")?.accountId === "abcdef0123456789abcdef0123456789",
    JSON.stringify(cfCheck("cf-auth")), "core");
  const cfProbeOut = runCfProbe({ CF_FAKE_CF_LOGGED_OUT: "1" });
  assert("探针（cf 项目）：cf 未登录（退出码 0）判 blocked",
    cfProbeOut.json?.checks?.find((c) => c.id === "cf-auth")?.status === "fail"
      && cfProbeOut.json?.status === "blocked" && cfProbeOut.code === 2,
    JSON.stringify({ auth: cfProbeOut.json?.checks?.find((c) => c.id === "cf-auth"), status: cfProbeOut.json?.status, code: cfProbeOut.code }), "adversarial");
  const cfProbeFake = runCfProbe({ CF_FAKE_CF_FAKE_TOKEN: "1" });
  assert("探针（cf 项目）：假 Token（有认证无账号）只 warn，不判 ready",
    cfProbeFake.json?.checks?.find((c) => c.id === "cf-auth")?.status === "warn"
      && cfProbeFake.json?.checks?.find((c) => c.id === "cf-auth")?.authState === "unknown",
    JSON.stringify(cfProbeFake.json?.checks?.find((c) => c.id === "cf-auth")), "adversarial");

  // 预检：cf 项目的 canDeploy 只认 cf 与 cf-auth。
  const cfEnvRun = spawnSync(process.execPath, [path.join(root, "scripts/check-env.mjs"), "--json"], {
    encoding: "utf8", cwd: cfProj, timeout: 40000, env: { ...fixtureEnv },
  });
  let cfEnvJ = null;
  try { cfEnvJ = JSON.parse(cfEnvRun.stdout); } catch { /* 断言里报告原始输出 */ }
  const [major, minor] = process.versions.node.split(".").map(Number);
  const supported = minor >= ({ 22: 23, 24: 22, 26: 12 })[major];
  assert("预检（cf 项目）：仅符合 cf 版本要求且已登录时可部署",
    cfEnvJ?.summary?.projectCli === "cf" && cfEnvJ?.summary?.deployCli === "cf" && cfEnvJ?.summary?.canDeploy === supported
      && cfEnvRun.status === (supported ? 0 : 1)
      && (supported || /Node/.test(cfEnvJ.checks.find(c => c.id === "cf-node")?.detail)),
    cfEnvJ ? JSON.stringify(cfEnvJ.summary) : `out=${(cfEnvRun.stdout || "").slice(0, 160)} err=${(cfEnvRun.stderr || "").slice(0, 160)}`, "core");
  const cfEnvOut = spawnSync(process.execPath, [path.join(root, "scripts/check-env.mjs"), "--json"], {
    encoding: "utf8", cwd: cfProj, timeout: 40000, env: { ...fixtureEnv, CF_FAKE_CF_LOGGED_OUT: "1" },
  });
  let cfEnvOutJ = null;
  try { cfEnvOutJ = JSON.parse(cfEnvOut.stdout); } catch { /* 断言里报告原始输出 */ }
  assert("预检（cf 项目）：cf 未登录时不可部署",
    cfEnvOutJ?.summary?.canDeploy === false && cfEnvOutJ?.checks?.find((c) => c.id === "cf-auth")?.status === "fail",
    cfEnvOutJ ? JSON.stringify({ summary: cfEnvOutJ.summary, auth: cfEnvOutJ.checks.find((c) => c.id === "cf-auth") }) : `out=${(cfEnvOut.stdout || "").slice(0, 160)}`, "adversarial");

  for (const [version, ok] of [["22.22.9", false], ["22.23.0", true], ["24.21.9", false],
    ["24.22.0", true], ["26.11.9", false], ["26.12.0", true], ["25.23.0", false]]) {
    assert("cf Node 版本边界 " + version, supportsCfNode(version) === ok, "", "boundary");
  }
  for (const plan of ["free", "paid"]) {
    for (const mode of ["static", "ssr"]) {
      const r = spawnSync(process.execPath, [path.join(root, "scripts/check-build.mjs"), "--dir", cfProj,
        "--cli", "cf", "--target", "pages", "--plan", plan, "--mode", mode], { encoding: "utf8" });
      assert(`CLI 产品冲突先于套餐和 SSR 跳过：${plan} ${mode}`, r.status === 2 && /冲突/.test(r.stderr)
        && resolvePlan(plan, { target: "pages", cli: "cf" }).planInfo.conflict, r.stderr.trim(), "boundary");
    }
  }
  installFake(cfBin, "wrangler", fakeWrangler);
  const envScript = [path.join(root, "scripts/check-env.mjs")];
  function checkBoth(args, env = {}, cwd = cfProj) {
    const run = entry => {
      const r = spawnSync(process.execPath, [...entry, "--json", ...args], {
        cwd, encoding: "utf8", timeout: 30000, env: { ...fixtureEnv, ...env },
      });
      return { code: r.status, result: r.stdout ? JSON.parse(r.stdout) : null, error: r.stderr };
    };
    return { probe: run(probeArgs), check: run(envScript) };
  }
  const mixed = checkBoth([], { CF_FAKE_NOT_LOGGED: "1" });
  assert("cf 已登录、Wrangler 未登录时按目标工具和版本判定",
    mixed.probe.result?.checks.some(c => c.id === "auth" && c.status === "skip")
      && mixed.probe.result?.checks.some(c => c.id === "cf-auth" && c.status === "pass")
      && mixed.probe.code === (supported ? 0 : 2) && mixed.check.result?.summary.canDeploy === supported,
    JSON.stringify(mixed.check.result?.summary), "combination");
  for (const args of [["--cli"], ["--cli", "bad"], ["--cli", "wrangler"], ["--cli", "cf", "--cli", "cf"]]) {
    const { probe, check } = checkBoth(args);
    assert("CLI 缺值、重复或冲突：" + args.join(" "), [probe, check].every(r => r.code === 2 && !r.result && /--cli|CLI/.test(r.error)));
  }
  fs.writeFileSync(path.join(cfProj, "wrangler.toml"), 'name = "review"');
  const bothLog = path.join(work, "both.log");
  const both = checkBoth([], { PROBE_CALL_LOG: bothLog });
  const guarded = spawnSync(process.execPath, [...probeArgs, "--deploy", "--json"], {
    cwd: cfProj, encoding: "utf8", timeout: 30000, env: { ...fixtureEnv, PROBE_CALL_LOG: bothLog },
  });
  assert("双配置必须选择 CLI，显式部署也不调用任何 CLI", both.probe.code === 2 && both.check.code === 1
    && both.check.result?.summary.deployCli === null && both.check.result?.summary.canBuild
    && guarded.status === 2 && !fs.existsSync(bothLog), JSON.stringify(both.check.result?.summary));
  const buildOnly = spawnSync(process.execPath, [...envScript, "--build-only", "--json"], { cwd: cfProj, env: fixtureEnv });
  assert("双配置不影响仅构建检查", buildOnly.status === 0);
  const wrSelected = checkBoth(["--cli", "wrangler"], { CF_FAKE_CF_LOGGED_OUT: "1" });
  assert("双配置选择 Wrangler，忽略未登录的 cf", wrSelected.probe.code === 0 && wrSelected.check.code === 0
    && wrSelected.probe.result?.checks.some(c => c.id === "cf-auth" && c.status === "skip"));
  const cfSelected = checkBoth(["--cli", "cf"], { CF_FAKE_CF_LOGGED_OUT: "1" });
  assert("双配置选择 cf，Wrangler 登录不能代替 cf", cfSelected.probe.code === 2 && cfSelected.check.code === 1
    && !cfSelected.probe.result?.checks.some(c => c.id === "account-id"));
  const single = path.join(work, "cfdet-wrangler");
  const singleBin = path.join(single, "node_modules", ".bin");
  installFake(singleBin, "cf", fakeCf);
  installFake(singleBin, "wrangler", fakeWrangler);
  const wrOnly = checkBoth([], { CF_FAKE_CF_LOGGED_OUT: "1" }, single);
  assert("Wrangler 配置不受 cf 登录影响", wrOnly.probe.code === 0 && wrOnly.check.code === 0
    && wrOnly.check.result?.summary.deployCli === "wrangler");

  // ---------------------------------------------------------------- 部署探针判定（纯逻辑 + 本地假 wrangler 端到端）
  assert("部署探针：能从输出解析 workers.dev URL", parseDeployUrl("Published https://cf-probe-abc.my-account.workers.dev (1.2s)") === "https://cf-probe-abc.my-account.workers.dev");
  assert("部署探针：输出里没有 URL 返回 null", parseDeployUrl("Deployed successfully") === null);
  const fetchOk = async () => ({ status: 200, text: async () => "ok" });
  const fetch503 = async () => ({ status: 503, text: async () => "" });
  const fetch302 = async () => ({ status: 302, text: async () => "" });
  const fetchWrongBody = async () => ({ status: 200, text: async () => "not ok" });
  const fetchThrow = async () => { throw new Error("ECONNREFUSED"); };
  const httpServed = await verifyDeployedUrl("https://x.workers.dev", fetchOk, { attempts: 2, delayMs: 0 });
  assert("部署探针：200 + 内容匹配才算通过", httpServed.served === true && httpServed.attempts === 1);
  const httpRedirect = await verifyDeployedUrl("https://x.workers.dev", fetch302, { attempts: 1, delayMs: 0 });
  assert("部署探针：跳转响应不算线上验证通过", httpRedirect.served === false && /重定向未跟随/.test(httpRedirect.reason), JSON.stringify(httpRedirect), "adversarial");
  const httpNotServed = await verifyDeployedUrl("https://x.workers.dev", fetch503, { attempts: 2, delayMs: 0 });
  assert("部署探针：非 200 重试后仍不算通过", httpNotServed.served === false && httpNotServed.attempts === 2);
  const httpWrongBody = await verifyDeployedUrl("https://x.workers.dev", fetchWrongBody, { attempts: 1, delayMs: 0 });
  assert("部署探针：200 但内容不匹配不算通过", httpWrongBody.served === false && /内容不匹配/.test(httpWrongBody.reason));
  const httpUnreachable = await verifyDeployedUrl("https://x.workers.dev", fetchThrow, { attempts: 1, delayMs: 0 });
  assert("部署探针：URL 不可访问不算通过", httpUnreachable.served === false && /ECONNREFUSED/.test(httpUnreachable.reason));

  const dFail = evaluateDeployProbe({ deployOk: false, deployErr: "error: auth", worker: "w1", cleanupOk: true });
  assert("部署探针：部署命令失败判 fail", dFail.deploy.status === "fail" && dFail.deploy.verified === false);
  const dNoUrl = evaluateDeployProbe({ deployOk: true, deployOut: "deployed", url: null, http: null, worker: "w1", cleanupOk: true });
  assert("部署探针：成功但没 URL 绝不判 pass", dNoUrl.deploy.status !== "pass" && dNoUrl.deploy.verified === false, dNoUrl.deploy.status);
  const dUnreachable = evaluateDeployProbe({ deployOk: true, url: "https://x.workers.dev", http: httpUnreachable, worker: "w1", cleanupOk: true });
  assert("部署探针：URL 不可访问判 fail", dUnreachable.deploy.status === "fail" && dUnreachable.deploy.verified === false);
  const dOk = evaluateDeployProbe({ deployOk: true, url: "https://x.workers.dev", http: httpServed, worker: "w1", cleanupOk: true });
  assert("部署探针：拿到 URL 且 HTTP 通过才判 pass", dOk.deploy.status === "pass" && dOk.deploy.verified === true);
  const dCleanupFail = evaluateDeployProbe({ deployOk: true, url: "https://x.workers.dev", http: httpServed, worker: "w1", cleanupOk: false });
  assert("部署探针：清理失败单独记 warn，不影响 deploy", dCleanupFail.cleanup.status === "warn" && dCleanupFail.deploy.status === "pass");
  const dCleanupSkipped = evaluateDeployProbe({ deployOk: false, deployErr: "error: auth", worker: "w1", cleanupSkipped: true });
  assert("部署探针：部署失败时清理结论为 skip，并提示可能残留",
    dCleanupSkipped.cleanup.status === "skip" && /未确认成功/.test(dCleanupSkipped.cleanup.detail) && /手动删除/.test(dCleanupSkipped.cleanup.detail),
    JSON.stringify(dCleanupSkipped.cleanup));

  const pDeployNoUrl = runProbe({ CF_FAKE_DELETE_FAIL: "1" }, ["--deploy"]);
  const pDepCheck = pDeployNoUrl.json?.checks?.find((c) => c.id === "deploy");
  const pCleanup = pDeployNoUrl.json?.checks?.find((c) => c.id === "deploy-cleanup");
  assert("探针端到端：--deploy 成功但无 URL 不判 pass", pDepCheck?.status === "warn" && pDepCheck.verified === false, JSON.stringify(pDepCheck));
  assert("探针端到端：清理失败单独记录", pCleanup?.status === "warn", JSON.stringify(pCleanup));
  assert("探针端到端：nextSteps 提示未完成线上验证", pDeployNoUrl.json?.nextSteps?.some((s) => /没有完成线上验证/.test(s)), JSON.stringify(pDeployNoUrl.json?.nextSteps));
  const pDeployFail = runProbe({ CF_FAKE_DEPLOY_FAIL: "1" }, ["--deploy"]);
  assert("探针端到端：部署命令失败判 fail", pDeployFail.json?.checks?.find((c) => c.id === "deploy")?.status === "fail");
  assert("探针端到端：部署失败时不声称清理失败", (() => {
    const c = pDeployFail.json?.checks?.find((x) => x.id === "deploy-cleanup");
    return c?.status === "skip" && /未确认成功/.test(c.detail || "");
  })(), JSON.stringify(pDeployFail.json?.checks?.find((c) => c.id === "deploy-cleanup")));

  // ---------------------------------------------------------------- 预检退出码
  const envRun = spawnSync(process.execPath, [path.join(root, "scripts/check-env.mjs"), "--json"], { encoding: "utf8", timeout: 40000, cwd: probeDir, env: fixtureEnv });
  const envJ = JSON.parse(envRun.stdout);
  // 从 checks[] 独立推导退出码，避免用脚本自己的 summary 证明自己（summary 恒真/恒假的回归也能被发现）。
  const envFail = envJ.checks.filter((c) => c.status === "fail").map((c) => c.id);
  const expectCanBuild = !envFail.includes("node") && !envFail.includes("git");
  const expectCanDeploy = expectCanBuild
    && envJ.checks.find((c) => c.id === "wrangler")?.status === "pass"
    && envJ.checks.find((c) => c.id === "wrangler-auth")?.status === "pass";
  const expectedCode = !expectCanBuild ? 2 : expectCanDeploy ? 0 : 1;
  assert("预检：退出码与可构建/可部署结论一致",
    envRun.status === expectedCode && envJ.summary.canBuild === expectCanBuild && envJ.summary.canDeploy === expectCanDeploy,
    `code=${envRun.status} expected=${expectedCode} canBuild=${envJ.summary.canBuild}/${expectCanBuild} canDeploy=${envJ.summary.canDeploy}/${expectCanDeploy}`);
  const envBuildOnly = spawnSync(process.execPath, [path.join(root, "scripts/check-env.mjs"), "--build-only", "--json"], { encoding: "utf8", timeout: 40000, cwd: probeDir, env: fixtureEnv });
  assert("预检：--build-only 只按可构建判定", envBuildOnly.status === (expectCanBuild ? 0 : 2), `code=${envBuildOnly.status}`);

  // 项目目录含空格时，Windows 下本地 .cmd 的绝对路径必须正确加引号才能执行。
  const spaceDir = path.join(work, "cf env space");
  const spaceBin = path.join(spaceDir, "node_modules", ".bin");
  fs.mkdirSync(spaceBin, { recursive: true });
  installFake(spaceBin, "wrangler", fakeWrangler);
  const envSpace = spawnSync(process.execPath, [path.join(root, "scripts/check-env.mjs"), "--json"], {
    encoding: "utf8", cwd: spaceDir, timeout: 40000, env: { ...fixtureEnv },
  });
  let envSpaceJ = null;
  try { envSpaceJ = JSON.parse(envSpace.stdout); } catch { /* 断言里带上原始输出 */ }
  assert("预检：含空格的项目路径仍能执行本地 wrangler",
    envSpaceJ?.checks?.find((c) => c.id === "wrangler")?.status === "pass",
    envSpaceJ ? JSON.stringify(envSpaceJ.checks.find((c) => c.id === "wrangler")) : `out=${(envSpace.stdout || "").slice(0, 160)} err=${(envSpace.stderr || "").slice(0, 160)}`);
  assert("预检：whoami 用实际解析到的本地 wrangler，而不是一律 npx",
    envSpaceJ?.checks?.find((c) => c.id === "wrangler-auth")?.status === "pass",
    JSON.stringify(envSpaceJ?.checks?.find((c) => c.id === "wrangler-auth")));

  // 登录判定 fail-closed：退出码 0 但输出不可信时不得 canDeploy=true。
  const envAuthMode = (mode) => {
    const r = spawnSync(process.execPath, [path.join(root, "scripts/check-env.mjs"), "--json"], {
      encoding: "utf8", cwd: spaceDir, timeout: 40000, env: { ...fixtureEnv, [mode]: "1" },
    });
    let j = null;
    try { j = JSON.parse(r.stdout); } catch { /* 断言里带上原始输出 */ }
    return { code: r.status, json: j, out: r.stdout, err: r.stderr };
  };
  const envFalse = envAuthMode("CF_FAKE_WHOAMI_FALSE");
  const envFalseAuth = envFalse.json?.checks?.find((c) => c.id === "wrangler-auth");
  assert("预检：whoami 输出 loggedIn:false 判 warn 且不可部署",
    envFalseAuth?.status === "warn" && envFalseAuth.authState === "logged-out"
      && envFalse.json?.summary?.canDeploy === false && envFalse.code !== 0,
    JSON.stringify({ auth: envFalseAuth, summary: envFalse.json?.summary, code: envFalse.code }), "adversarial");
  const envEmpty = envAuthMode("CF_FAKE_WHOAMI_EMPTY");
  const envEmptyAuth = envEmpty.json?.checks?.find((c) => c.id === "wrangler-auth");
  assert("预检：whoami 退出码 0 但空输出判 warn（unknown）且不可部署",
    envEmptyAuth?.status === "warn" && envEmptyAuth.authState === "unknown"
      && /没有可验证的登录证据/.test(envEmptyAuth.detail || "")
      && envEmpty.json?.summary?.canDeploy === false,
    JSON.stringify({ auth: envEmptyAuth, summary: envEmpty.json?.summary }), "adversarial");
}
