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
