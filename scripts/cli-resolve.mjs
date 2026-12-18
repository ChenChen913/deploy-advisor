#!/usr/bin/env node
/**
 * cli-resolve.mjs — 「这个 CLI 用哪个可执行文件」的单一实现。
 *
 * probe.mjs 与 check-env.mjs 以前各写一套「项目内 node_modules/.bin → PATH → npx --no-install」，
 * 注释里互相要求「与对方保持一致」，实际靠人工同步。这里抽成一处，cf 与 wrangler 共用。
 *
 * 顺序不变（就是原来两处的顺序）：
 *   1. 项目内 node_modules/.bin/<name>（Windows 是 .cmd）—— 版本由项目锁定
 *   2. PATH 上的 <name>（真的执行一次 --version 才算可用）
 *   3. npx --no-install <name> —— 不联网下载，装过才成功
 *
 * 纯函数：不自己 spawn，执行能力由调用方注入（便于单测）。
 */

import fs from "node:fs";
import path from "node:path";

/** Windows 下 .cmd/.bat 必须经 shell 执行；路径含空格或 meta 字符时要加引号。 */
export const shellCommand = (cmd) => (process.platform === "win32" && /[\s&|<>^()]/.test(cmd) ? `"${cmd}"` : cmd);

/**
 * @param {"cf"|"wrangler"|"git"|string} name CLI 名称（也是 npm 包名/可执行名）
 * @param {{cwd?: string, platform?: string, existsSync?: Function, run?: Function}} deps
 *   run(name, args) 必须返回 { ok: boolean, ... }；不提供则跳过 PATH 探测。
 * @returns {{cmd:string, prefix:string[], label:string, source:"local"|"path"|"npx"}}
 */
export function resolveCli(name, deps = {}) {
  const {
    cwd = process.cwd(),
    platform = process.platform,
    existsSync = fs.existsSync,
    run = null,
  } = deps;

  const bin = platform === "win32" ? `${name}.cmd` : name;
  const local = path.join(cwd, "node_modules", ".bin", bin);
  if (existsSync(local)) return { cmd: local, prefix: [], label: `项目内 ${name}`, source: "local" };

  if (typeof run === "function") {
    const onPath = run(name, ["--version"]);
    if (onPath && onPath.ok) return { cmd: name, prefix: [], label: `PATH 上的 ${name}`, source: "path" };
  }

  return { cmd: "npx", prefix: ["--no-install", name], label: `npx --no-install ${name}`, source: "npx" };
}

// cf 1.0.0 engines，不能仅按 Node 主版本判断。
export const CF_NODE_REQUIREMENT = "cf 需要 Node ^22.23 / ^24.22 / ^26.12，请先升级到支持的版本";
export function supportsCfNode(version = process.versions.node) {
  const [major, minor] = version.split(".").map(Number);
  return (major === 22 && minor >= 23) || (major === 24 && minor >= 22) || (major === 26 && minor >= 12);
}

export function projectConfig(root) {
  const find = files => files.find(file => fs.existsSync(path.join(root, file))) || null;
  const cfFile = find(["cloudflare.config.ts", "cloudflare.config.mts", "cloudflare.config.js", "cloudflare.config.mjs"]);
  const wranglerFile = find(["wrangler.jsonc", "wrangler.json", "wrangler.toml"]);
  const state = cfFile ? (wranglerFile ? "both" : "cf-config") : (wranglerFile ? "wrangler-only" : "none");
  return { cfFile, wranglerFile, state };
}

export function cliOption(argv) {
  const i = argv.indexOf("--cli");
  if (i < 0) return null;
  if (argv.lastIndexOf("--cli") !== i || !["cf", "wrangler"].includes(argv[i + 1])) {
    throw new Error("未知 CLI 或重复参数，请只传一次 --cli cf 或 --cli wrangler");
  }
  return argv[i + 1];
}

export function deploymentContext(root, argv) {
  const { state } = projectConfig(root);
  const projectCli = state === "cf-config" ? "cf" : state === "wrangler-only" ? "wrangler" : null;
  const choice = cliOption(argv);
  if (projectCli && choice && projectCli !== choice) {
    throw new Error(`--cli ${choice} 与当前项目配置冲突，请使用 ${projectCli}`);
  }
  const deployCli = choice || projectCli || (state === "none" ? "wrangler" : null);
  const conflict = deployCli ? null : "检测到两套配置，请确认后显式指定 --cli cf 或 --cli wrangler";
  return { projectCli, deployCli, conflict };
}
