// 审查复现工具。只用本地临时目录和回环服务器，输出观察值，不接触部署账号。
// 从仓库根目录执行 node docs/review/reproduce.mjs
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { filterCandidates, loadMatrix, selectPlatforms } from "../../scripts/platform-matrix.mjs";

const run = promisify(execFile);
async function cli(name, ...args) {
  const file = fileURLToPath(new URL("../../scripts/" + name + ".mjs", import.meta.url));
  let result;
  try {
    result = await run(process.execPath, [file, ...args, "--json"], { timeout: 15000 });
  } catch (error) {
    if (error.killed || ![1, 2].includes(error.code)) throw error;
    result = error;
  }
  return { code: result.code || 0, data: result.stdout ? JSON.parse(result.stdout) : null, error: result.stderr.trim() };
}
const show = (label, value) => console.log(label, JSON.stringify(value));
const matrix = loadMatrix();
const opts = { matrix, backend: "long-running", budget: "free", audience: "overseas", usageType: "commercial" };
for (const existing of ["none", "cloudflare-workers", "render-free"]) {
  const input = { ...opts, render: "api", existing, existingStatus: existing === "none" ? "unknown" : "healthy" };
  const pool = filterCandidates(input);
  const { primary } = selectPlatforms({ ...input, ...pool });
  show("常驻 API", { existing, primary: primary?.id, candidates: pool.candidates });
}

const conflicts = [];
for (const render of ["api", "ssr", "fullstack"]) {
  for (const existing of matrix.platforms.map(p => p.id)) {
    const input = { ...opts, render, existing, existingStatus: "healthy" };
    const { primary } = selectPlatforms({ ...input, ...filterCandidates(input) });
    if (primary && !primary.selection_pools.includes("long-running")) conflicts.push([render, primary.id]);
  }
}
show("30 组常驻服务组合中首选不在常驻池的情况", conflicts);

for (const target of ["vercel", "vercel-hobby", "netlify-free", "render-free", "railway", "fly-io"]) {
  const { data, code } = await cli("migration-plan", "--source", "github-pages", "--target", target, "--project-type", "ssg");
  show("迁移 ID", { target, code, known: data?.target.known, degraded: data?.degraded });
}
const apiPlan = await cli("migration-plan", "--source", "render", "--target", "cloudflare-workers", "--project-type", "api");
show("迁移 API", { code: apiPlan.code, error: apiPlan.error });

const dir = await mkdtemp(join(tmpdir(), "deploy-advisor-review-"));
const page = '<!doctype html><title>Review</title><script src="/a.js"></script><script src="/b.js"></script>';
const server = createServer((req, res) => {
  if (req.url === "/") return res.writeHead(200, { "content-type": "text/html" }).end(page);
  if (["/a.js", "/b.js"].includes(req.url)) return res.writeHead(200, { "content-type": "text/javascript" }).end("ok()");
  if (req.url === "/health") return res.writeHead(200, { "content-type": "application/json" }).end('{"ok":');
  return res.writeHead(404).end();
});
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const verify = (...args) => cli("verify-deployment", "--url", url, "--mode", "static", ...args);
  await writeFile(join(dir, "index.html"), page);
  await writeFile(join(dir, "a.js"), "ok()");
  for (const localB of [null, "ok()", "old()"]) {
    if (localB !== null) await writeFile(join(dir, "b.js"), localB);
    const { code, data } = await verify("--dist", dir);
    const item = data.checks.find(c => c.id === "artifact");
    show("产物比对", { localB, code, status: item.status, compared: item.compared, total: item.total, missing: item.missingLocal.length });
  }
  for (const args of [["--api", "/health"], ["--api", "/health", "--expect-json", '{"ok":true}'], ["--api"]]) {
    const { code, data, error } = await verify(...args);
    const item = data?.checks.find(c => c.id === "api");
    show("API 验收", { args, code, status: item?.status || "未执行", error });
  }
} finally {
  server.close();
  await rm(dir, { recursive: true, force: true });
}
