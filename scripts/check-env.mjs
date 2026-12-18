#!/usr/bin/env node
/**
 * check-env.mjs — 检查本机工具链和 Cloudflare/GitHub 登录状态。
 *
 * 用法：
 *   node scripts/check-env.mjs [--json] [--cli cf|wrangler] [--build-only]
 *
 * 退出码：0 可部署；1 可构建但不可部署；2 连构建条件都不满足。
 * --build-only 只按「可构建」判定，用于本就不打算部署的场景。
 *
 * 只读：只执行版本/登录查询，不安装、不登录、不改配置。
 */

import { spawnSync } from "node:child_process";
import { classifyWranglerWhoami } from "./wrangler-auth.mjs";
import { classifyCfWhoami } from "./cf-auth.mjs";
import { resolveCli, deploymentContext, supportsCfNode, CF_NODE_REQUIREMENT, shellCommand } from "./cli-resolve.mjs";

const json = process.argv.includes("--json");
const root = process.cwd();
let context;
try { context = deploymentContext(root, process.argv.slice(2)); }
catch (error) { console.error("用法错误：" + error.message); process.exit(2); }
const { projectCli, deployCli, conflict } = context;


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

if (conflict) checks.push({ id: "cli-choice", label: "部署 CLI", status: "fail", detail: conflict, required: true });
const selected = deployCli && resolveCli(deployCli, { cwd: root, run });
function checkCli(name) {
  if (name !== deployCli) return { id: name, label: name, status: "skip", detail: "未选择此 CLI", required: false };
  return checkCommand(name, selected.label, selected.cmd, [...selected.prefix, "--version"], { required: true });
}
const wrangler = checkCli("wrangler");
const cf = checkCli("cf");
checks.push(wrangler, cf);
if (deployCli === "cf" && !supportsCfNode()) {
  checks.push({ id: "cf-node", label: "cf Node 版本", status: "fail", required: true,
    detail: `当前 Node ${process.versions.node}，${CF_NODE_REQUIREMENT}` });
}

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
  const who = run(selected.cmd, [...selected.prefix, "whoami"], 15000);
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
    status: "skip",
    version: null,
    detail: "未选择 wrangler 或工具不可用。",
    required: false,
  });
}

// cf 登录态：cf 有独立凭据（不复用 Wrangler 登录）；`cf auth whoami` 未登录时退出码仍是 0，
// 所以必须解析输出，不能只看退出码。
if (cf.status === "pass") {
  const who = run(selected.cmd, [...selected.prefix, "auth", "whoami"], 20000);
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
    status: loggedIn ? "pass" : "fail",
    version: null,
    detail,
    authState: auth.state,
    authSource: auth.authSource,
    profile: auth.profile,
    accountIds: auth.accountIds,
    accountId: auth.accountId,
    required: deployCli === "cf",
  });
} else {
  checks.push({
    id: "cf-auth",
    label: "Cloudflare CLI 登录（cf）",
    status: "skip",
    version: null,
    detail: "未选择 cf 或工具不可用。",
    required: deployCli === "cf",
  });
}

const blocking = checks.filter((c) => c.status === "fail").map((c) => c.id);
const warnings = checks.filter((c) => c.status === "warn").map((c) => c.id);

const cfAuthPass = checks.find((c) => c.id === "cf-auth")?.status === "pass";
const wranglerAuthPass = checks.find((c) => c.id === "wrangler-auth")?.status === "pass";
// 部署判定按项目实际用的 CLI：cf 项目要 cf 可用 + cf 已登录；wrangler 项目要 wrangler 可用 + 已登录。
// 没有可识别的配置时沿用 wrangler 判定（不凭「任一 CLI 已登录」就宣布可部署）。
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
    canDeploy: !blocking.length && cliReady,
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
    const mark = c.status === "pass" ? "通过" : c.status === "warn" ? "警告" : c.status === "skip" ? "跳过" : "失败";
    console.log(`[${mark}] ${c.label}${c.version ? ` — ${c.version}` : ""}${c.detail ? `\n       ${c.detail}` : ""}`);
  }
  console.log(`\n可构建=${result.summary.canBuild} 可部署=${result.summary.canDeploy}`);
  if (blocking.length) console.log(`阻断项：${blocking.join("、")}`);
  if (!result.summary.canDeploy && result.summary.canBuild && !blocking.length) {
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
