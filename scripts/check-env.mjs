#!/usr/bin/env node
/**
 * check-env.mjs — 检查本机工具链和 Cloudflare/GitHub 登录状态。
 *
 * 用法：
 *   node scripts/check-env.mjs [--json] [--build-only]
 *
 * 退出码：0 可部署；1 可构建但不可部署；2 连构建条件都不满足。
 * --build-only 只按「可构建」判定，用于本就不打算部署的场景。
 *
 * 只读：只执行版本/登录查询，不安装、不登录、不改配置。
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { classifyWranglerWhoami } from "./wrangler-auth.mjs";
import { classifyCfWhoami } from "./cf-auth.mjs";
import { resolveCli } from "./cli-resolve.mjs";

const json = process.argv.includes("--json");
const root = process.cwd();

// Windows 下 .cmd/.bat 必须经过 shell 执行；命令路径可能含空格或 & 等 meta 字符
// （例如 ...\My Project\node_modules\.bin\wrangler.cmd），不加引号会被 cmd 截断成两个命令。
const shellCommand = (cmd) => (process.platform === "win32" && /[\s&|<>^()]/.test(cmd) ? `"${cmd}"` : cmd);

function run(cmd, args = [], timeout = 8000) {
  const r = spawnSync(shellCommand(cmd), args, {
    cwd: root,
    encoding: "utf8",
    timeout,
    shell: process.platform === "win32",
    windowsHide: true,
  });
  return {
    ok: r.status === 0,
    status: r.status,
    stdout: (r.stdout || "").trim(),
    stderr: (r.stderr || "").trim(),
    error: r.error ? String(r.error.code || r.error.message) : null,
  };
}

function firstLine(s) {
  return (s || "").split(/\r?\n/)[0].slice(0, 200);
}

function checkCommand(id, label, cmd, args, opts = {}) {
  const r = run(cmd, args);
  const ok = r.ok && !r.error;
  return {
    id,
    label,
    status: ok ? "pass" : opts.required ? "fail" : "warn",
    version: ok ? firstLine(r.stdout || r.stderr) : null,
    detail: ok ? null : r.error || firstLine(r.stderr) || `退出码 ${r.status}`,
    required: Boolean(opts.required),
  };
}

const checks = [];

// 三档标准，别混：
//   本技能的脚本：最低 Node 18（ESM + 内置 fetch，零依赖）
//   完整部署：建议 Node 22+（当前仍在维护的最老 LTS 线）
//   Wrangler：只支持 Current / Active / Maintenance 三个分支
const nodeMajor = Number(process.versions.node.split(".")[0]);
const nodeEven = nodeMajor % 2 === 0;
const nodeDetail = nodeMajor < 18
  ? "脚本需要 Node 18+（ESM 与内置 fetch）；先升级 Node。"
  : nodeMajor < 22
    ? "脚本能跑（最低 Node 18），但 Node 18/20 已 EOL，Wrangler 只支持 Current/Active/Maintenance；部署前升级到 Node 22+。"
    : !nodeEven
      ? `Node ${nodeMajor} 是奇数版本，已结束支持；Wrangler 只支持 Current/Active/Maintenance，建议换到偶数 LTS（22/24/26）。`
      : null;
checks.push({
  id: "node",
  label: "Node.js",
  status: nodeMajor >= 22 && nodeEven ? "pass" : nodeMajor >= 18 ? "warn" : "fail",
  version: process.version,
  detail: nodeDetail,
  required: true,
});

checks.push(checkCommand("git", "git", "git", ["--version"], { required: true }));

// 项目用哪套配置决定「缺哪个 CLI 才算问题」。没有配置时沿用 wrangler 判定（向后兼容：
// 老项目与手工目录照旧），新项目请先跑 detect-project 确认 cli。
const hasCfConfig = ["cloudflare.config.ts", "cloudflare.config.mts", "cloudflare.config.js", "cloudflare.config.mjs"]
  .some((f) => fs.existsSync(path.join(root, f)));
const hasWranglerConfig = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"]
  .some((f) => fs.existsSync(path.join(root, f)));
const projectCli = hasCfConfig ? "cf" : hasWranglerConfig ? "wrangler" : null;

// 解析规则见 cli-resolve.mjs：项目内 .bin → PATH → npx --no-install。
// whoami 必须用实际解析到的那个可执行文件：PATH 上的不等于能用 npx --no-install 调起。
const wr = resolveCli("wrangler", { cwd: root, run: (cmd, args) => run(cmd, args, 8000) });
const wranglerCmd = wr.cmd;
const wranglerPrefix = wr.prefix;
const wLabel = wr.source === "local" ? "wrangler（项目内）" : wr.source === "npx" ? "wrangler（npx --no-install）" : "wrangler";
let wrangler = checkCommand("wrangler", wLabel, wr.cmd, [...wr.prefix, "--version"], { required: wr.source === "local" });
if (wrangler.status !== "pass" && !wrangler.required) {
  wrangler = {
    ...wrangler,
    status: projectCli === "cf" ? "skip" : "warn",
    detail: "未找到 wrangler；执行 npx wrangler@latest，或在项目内安装。",
  };
}
checks.push(wrangler);

// cf（Cloudflare CLI 1.0）：与 wrangler 并列，缺它只在 cf 项目里算问题。
const cfR = resolveCli("cf", { cwd: root, run: (cmd, args) => run(cmd, args, 8000) });
const cfLabel = cfR.source === "local" ? "cf（项目内）" : cfR.source === "npx" ? "cf（npx --no-install）" : "cf";
let cf = checkCommand("cf", cfLabel, cfR.cmd, [...cfR.prefix, "--version"], { required: false });
const nodeText = process.versions.node;
const nodeParts = nodeText.split(".").map(Number);
// cf 1.0.0 的 package.json engines：^22.23.0 || ^24.22.0 || ^26.12.0（实测；不支持 Bun）。
const cfNodeOk = (nodeParts[0] === 22 && nodeParts[1] >= 23)
  || (nodeParts[0] === 24 && nodeParts[1] >= 22)
  || (nodeParts[0] === 26 && nodeParts[1] >= 12);
if (cf.status !== "pass") {
  cf = {
    ...cf,
    status: projectCli === "cf" ? "fail" : "skip",
    detail: `未找到 cf；npm i -g cf（要求 Node ^22.23 / ^24.22 / ^26.12，不支持 Bun），或 npx cf@1.0.0（会联网下载）${cfNodeOk ? "" : `；当前 Node ${nodeText} 低于 cf 要求`}`,
  };
} else if (!cfNodeOk) {
  cf = {
    ...cf,
    status: "warn",
    detail: `${cf.version || "cf"} 已装，但当前 Node ${nodeText} 不在 cf 支持范围（^22.23 / ^24.22 / ^26.12）；升级 Node 后再用 cf`,
  };
}
checks.push(cf);

const gh = checkCommand("gh", "GitHub CLI", "gh", ["--version"], { required: false });
checks.push(gh);

checks.push(checkCommand("curl", "curl", "curl", ["--version"], { required: false }));
checks.push(checkCommand("openssl", "openssl", "openssl", ["version"], { required: false }));

const dnsTool = process.platform === "win32"
  ? checkCommand("dns", "DNS 查询工具", "nslookup", ["-version"], { required: false })
  : checkCommand("dns", "DNS 查询工具", "dig", ["-v"], { required: false });
if (process.platform === "win32") dnsTool.version = null; // nslookup 输出是本地化编码
checks.push({ ...dnsTool, id: "dns" });

if (gh.status === "pass") {
  const auth = run("gh", ["auth", "status"]);
  checks.push({
    id: "gh-auth",
    label: "GitHub 登录",
    status: auth.ok ? "pass" : "warn",
    version: null,
    detail: auth.ok ? firstLine(auth.stdout || auth.stderr) : "未登录。执行：gh auth login",
    required: false,
  });
}

if (wrangler.status === "pass") {
  const who = run(wranglerCmd, [...wranglerPrefix, "whoami"], 15000);
  // 单一权威：退出码 0 不等于已登录，必须有可验证的登录证据。
  const auth = classifyWranglerWhoami({ ok: who.ok, stdout: who.stdout, stderr: who.stderr, error: who.error });
  const loggedIn = auth.state === "logged-in";
  const detail = loggedIn
    ? auth.reason
    : auth.state === "logged-out"
      ? "未登录。执行：npx wrangler login（或设置 CLOUDFLARE_API_TOKEN）。"
      : `${auth.reason}；到 \`npx wrangler whoami\` 手动确认，当前不能判定为已登录`;
  checks.push({
    id: "wrangler-auth",
    label: "Cloudflare 登录",
    status: loggedIn ? "pass" : "warn",
    version: null,
    detail,
    authState: auth.state,
    required: false,
  });
} else {
  checks.push({
    id: "wrangler-auth",
    label: "Cloudflare 登录",
    status: "warn",
    version: null,
    detail: "跳过：wrangler 不可用。",
    required: false,
  });
}

// cf 登录态：cf 有独立凭据（不复用 Wrangler 登录）；`cf auth whoami` 未登录时退出码仍是 0，
// 所以必须解析输出，不能只看退出码。
if (cf.status === "pass") {
  const who = run(cfR.cmd, [...cfR.prefix, "auth", "whoami"], 20000);
  const auth = classifyCfWhoami({ ok: who.ok, stdout: who.stdout, stderr: who.stderr, error: who.error });
  const loggedIn = auth.state === "logged-in";
  const detail = loggedIn
    ? auth.reason
    : auth.state === "logged-out"
      ? "未登录。执行：cf auth login（或设置 CLOUDFLARE_API_TOKEN）；cf 不复用 wrangler 的登录态。"
      : `${auth.reason}；到 \`cf auth whoami\` 手动确认，当前不能判定为已登录`;
  checks.push({
    id: "cf-auth",
    label: "Cloudflare CLI 登录（cf）",
    status: loggedIn ? "pass" : projectCli === "cf" ? "fail" : "warn",
    version: null,
    detail,
    authState: auth.state,
    authSource: auth.authSource,
    profile: auth.profile,
    accountIds: auth.accountIds,
    accountId: auth.accountId,
    required: projectCli === "cf",
  });
} else {
  checks.push({
    id: "cf-auth",
    label: "Cloudflare CLI 登录（cf）",
    status: projectCli === "cf" ? "fail" : "skip",
    version: null,
    detail: "跳过：cf 不可用。",
    required: projectCli === "cf",
  });
}

const blocking = checks.filter((c) => c.status === "fail").map((c) => c.id);
const warnings = checks.filter((c) => c.status === "warn").map((c) => c.id);

const cfAuthPass = checks.find((c) => c.id === "cf-auth")?.status === "pass";
const wranglerAuthPass = checks.find((c) => c.id === "wrangler-auth")?.status === "pass";
// 部署判定按项目实际用的 CLI：cf 项目要 cf 可用 + cf 已登录；wrangler 项目要 wrangler 可用 + 已登录。
// 没有可识别的配置时沿用 wrangler 判定（不凭「任一 CLI 已登录」就宣布可部署）。
const deployCli = projectCli || "wrangler";
const cliReady = deployCli === "cf"
  ? cf.status === "pass" && cfAuthPass
  : wrangler.status === "pass" && wranglerAuthPass;

const result = {
  schemaVersion: 1,
  platform: `${process.platform} ${process.arch}`,
  cwd: root,
  checks,
  summary: {
    canBuild: !blocking.includes("node") && !blocking.includes("git"),
    canDeploy: !blocking.includes("node") && !blocking.includes("git") && cliReady,
    deployCli,
    projectCli,
    blocking,
    warnings,
  },
};

if (json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  for (const c of checks) {
    const mark = c.status === "pass" ? "通过" : c.status === "warn" ? "警告" : "失败";
    console.log(`[${mark}] ${c.label}${c.version ? ` — ${c.version}` : ""}${c.detail ? `\n       ${c.detail}` : ""}`);
  }
  console.log(`\n可构建=${result.summary.canBuild} 可部署=${result.summary.canDeploy}`);
  if (blocking.length) console.log(`阻断项：${blocking.join("、")}`);
  if (!result.summary.canDeploy && result.summary.canBuild) {
    console.log(`下一步：${deployCli === "cf" ? "cf auth login" : "npx wrangler login"}，或设置 CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID；再跑一次本脚本。`);
  }
}

// 退出码要和结论一致，否则 Agent 会以为「可部署=false」还能继续。
// 0 = 可部署；1 = 可构建但不可部署；2 = 连构建条件都不满足。
if (process.argv.includes("--build-only")) {
  process.exitCode = result.summary.canBuild ? 0 : 2;
} else {
  process.exitCode = !result.summary.canBuild ? 2 : result.summary.canDeploy ? 0 : 1;
}
