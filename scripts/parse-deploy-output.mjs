#!/usr/bin/env node
/**
 * parse-deploy-output.mjs — 从部署日志里取出线上地址（cf 与 wrangler 通用）。
 *
 * 为什么单独做一个脚本：cf deploy 的进度、URL、Version ID **全部写在 stderr**
 * （2026-12-10 在 cf 1.0.0 上实测：stdout 是 0 字节），而 wrangler 也把地址写在输出里。
 * 把两股流合并后交给这里，比让 Agent 自己写正则可靠；解析权威在 deploy-verdict.mjs。
 *
 * 用法（把部署日志接进 stdin）：
 *   cf deploy 2>&1 | node scripts/parse-deploy-output.mjs
 *   node scripts/parse-deploy-output.mjs --json < deploy.log
 *
 * 退出码：0 = 找到 URL；1 = 没找到。
 * 拿到地址后仍要用 scripts/verify-deployment.mjs 做真实 HTTP 验收——
 * 「命令成功」和「线上能访问」是两件事。
 *
 * 只读 stdin：不联网、不执行命令、不读项目文件。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseCfDeployOutput } from "./deploy-verdict.mjs";

function main() {
  const json = process.argv.includes("--json");
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => chunks.push(c));
    process.stdin.on("end", () => {
      const text = chunks.join("");
      const r = parseCfDeployOutput({ stdout: text });
      if (json) {
        process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      } else if (r.url) {
        process.stdout.write(`${r.url}\n`);
      } else {
        process.stderr.write("没有从日志里找到 workers.dev 地址；确认日志包含部署输出（cf 的地址在 stderr，需要 2>&1），或到控制台核对。\n");
      }
      resolve(r.url ? 0 : 1);
    });
  });
}

// 用 realpath 比较：通过 symlink/junction 安装技能时 argv[1] 是链接路径，
// 直接比较会判成「不是主模块」，脚本静默不执行（exit 0、无输出）。
const isMain = (() => {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();
if (isMain) {
  main().then((code) => { process.exitCode = code; });
}
