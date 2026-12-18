import path from "node:path";
import { spawnSync } from "node:child_process";
import { buildMigrationPlan, renderMigrationReport } from "../scripts/migration-plan.mjs";

export function runMigrationTests({ root, matrix, assert }) {
  // ---------------------------------------------------------------- 跨平台迁移
  function migration(args) {
    const r = spawnSync(process.execPath, [path.join(root, "scripts/migration-plan.mjs"), ...args], { encoding: "utf8", timeout: 30000 });
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* --human / --report 或错误输出 */ }
    return { code: r.status, json: parsed, out: r.stdout, err: r.stderr };
  }

  for (const { id } of matrix.platforms) {
    const source = id === "github-pages" ? "cloudflare-pages" : "github-pages";
    const plan = buildMigrationPlan({ matrix, source, target: id, projectType: "ssg" });
    const reverse = buildMigrationPlan({ matrix, source: id, target: source, projectType: "ssg" });
    assert("迁移矩阵 ID 双向识别：" + id, plan.target.known && plan.target.matrix_id === id
      && reverse.source.known && reverse.source.matrix_id === id && !plan.degraded);
  }
  for (const [alias, id] of [["vercel", "vercel-hobby"], ["netlify", "netlify-free"], ["render", "render-free"]]) {
    const to = target => buildMigrationPlan({ matrix, source: "github-pages", target, projectType: "ssg" });
    const old = to(alias);
    const current = to(id);
    assert("迁移兼容别名：" + alias, old.target.id === alias && old.target.matrix_id === id
      && JSON.stringify(old.platform_tips) === JSON.stringify(current.platform_tips)
      && JSON.stringify(old.dual_live) === JSON.stringify(current.dual_live) && current.target.steps === "specific");
    assert("别名和矩阵 ID 不构成迁移：" + alias,
      migration(["--source", alias, "--target", id, "--project-type", "ssg"]).code === 2);
  }
  const generic = buildMigrationPlan({ matrix, source: "render-free", target: "railway", projectType: "ssr" });
  assert("矩阵内通用流程明确告知", generic.target.steps === "generic" && generic.warnings.some(w => /通用/.test(w)));
  const api = migration(["--source", "render-free", "--target", "cloudflare-workers", "--project-type", "api"]);
  assert("API 迁移包含可执行验收与回滚", api.code === 0 && api.json?.verification_mode === "api"
    && api.json.status === "needs_input" && api.json.precheck.some(x => x.id === "database" && x.status === "pending")
    && api.json.report.includes("--mode api --api") && !api.json.report.includes("| 首页 |")
    && api.json.dns.requires_confirmation && api.json.rollback.retain_source_days >= 7);
  assert("纯 API 到静态平台阻断",
    migration(["--source", "render", "--target", "github-pages", "--project-type", "api"]).code === 1);
  const buildApi = spawnSync(process.execPath, [path.join(root, "scripts/check-build.mjs"), "--mode", "api", "--json"], { encoding: "utf8" });
  assert("API 模式跳过静态构建检查", buildApi.status === 0 && JSON.parse(buildApi.stdout).checks[0].id === "mode-api");

  const migGhCf = buildMigrationPlan({
    matrix,
    source: "github-pages",
    target: "cloudflare-pages",
    projectType: "ssg",
    buildCommand: "bundle exec jekyll build",
    outputDir: "_site",
    envKeys: ["SITE_URL", "ANALYTICS_ID"],
    domain: "example.com",
    dnsProvider: "cloudflare",
    retainDays: 7,
  });
  assert("迁移：GitHub Pages → Cloudflare Pages 生成完整计划",
    migGhCf.status === "needs_input" && migGhCf.precheck.length >= 6
      && migGhCf.dual_live.length === 5 && migGhCf.dns.requires_confirmation === true
      && migGhCf.rollback.retain_source_days === 7,
    JSON.stringify({ status: migGhCf.status, precheck: migGhCf.precheck.length, steps: migGhCf.dual_live.length }));
  assert("迁移：环境变量只记录键名，不记录值",
    migGhCf.precheck.some((p) => p.id === "env" && p.detail.includes("SITE_URL") && p.detail.includes("ANALYTICS_ID") && p.detail.includes("清单已提供")),
    migGhCf.precheck.find((p) => p.id === "env")?.detail);
  const migPre = Object.fromEntries(migGhCf.precheck.map((p) => [p.id, p]));
  assert("迁移：用户提供信息只标 provided，不冒充 verified",
    migPre.build?.status === "provided" && migPre.env?.status === "provided"
      && migPre.domain?.status === "provided" && migPre.target_support?.status === "inferred"
      && !migGhCf.precheck.some((p) => p.status === "verified"),
    JSON.stringify({ build: migPre.build?.status, env: migPre.env?.status, domain: migPre.domain?.status, support: migPre.target_support?.status }));
  assert("迁移：提供域名不等于 DNS 已核实",
    /DNS 记录和 TTL 尚未核实/.test(migPre.domain?.detail || ""),
    migPre.domain?.detail);
  assert("迁移：GitHub Pages → Cloudflare Pages 提示控制台导入",
    migGhCf.platform_tips.some((tip) => /Workers & Pages/.test(tip) && /Pages/.test(tip)),
    migGhCf.platform_tips.join(" | "));

  const migrationPaths = [
    ["github-pages", "cloudflare-pages"],
    ["cloudflare-pages", "github-pages"],
    ["github-pages", "vercel"],
    ["vercel", "github-pages"],
    ["cloudflare-pages", "vercel"],
    ["vercel", "cloudflare-pages"],
  ];
  const migrationPlans = migrationPaths.map(([source, target]) => buildMigrationPlan({ matrix, source, target, projectType: "ssg" }));
  assert("迁移：六条高频路径都生成计划",
    migrationPlans.every((plan) => plan.status !== "blocked" && plan.dual_live.length === 5 && plan.precheck.length >= 6),
    migrationPlans.map((p) => `${p.source.id}->${p.target.id}:${p.status}`).join(" | "));
  assert("迁移：GitHub Pages → Vercel 提示 base path / vercel.json",
    migrationPlans[2].platform_tips.some((tip) => /base path/.test(tip) && /vercel\.json/.test(tip)),
    migrationPlans[2].platform_tips.join(" | "));
  assert("迁移：迁出 Vercel 提示自动 promote 风险",
    migrationPlans[3].platform_tips.some((tip) => /promote/.test(tip)),
    migrationPlans[3].platform_tips.join(" | "));
  assert("迁移：Cloudflare Pages → Vercel 提示 vercel.json",
    migrationPlans[4].platform_tips.some((tip) => /vercel\.json/.test(tip)),
    migrationPlans[4].platform_tips.join(" | "));
  const migPagesWorkers = buildMigrationPlan({ matrix, source: "cloudflare-pages", target: "cloudflare-workers", projectType: "ssr" });
  assert("迁移：Pages → Workers 区分两个产品和配置",
    migPagesWorkers.status !== "blocked"
      && migPagesWorkers.platform_tips.some((tip) => /Pages → Workers/.test(tip) && /wrangler/.test(tip)),
    migPagesWorkers.platform_tips.join(" | "));
  const migHobbyPro = buildMigrationPlan({ matrix, source: "vercel", target: "vercel-pro", projectType: "ssr" });
  assert("迁移：Vercel Hobby → Pro 提示商业限制",
    migHobbyPro.status !== "blocked"
      && migHobbyPro.platform_tips.some((tip) => /Hobby → Pro/.test(tip) && /商业/.test(tip)),
    migHobbyPro.platform_tips.join(" | "));

  const migBlocked = buildMigrationPlan({ matrix, source: "vercel", target: "github-pages", projectType: "ssr" });
  assert("迁移：SSR → GitHub Pages 判 blocked",
    migBlocked.status === "blocked" && migBlocked.warnings.some((w) => /未声明支持/.test(w))
      && migBlocked.precheck.some((p) => p.id === "target_support" && p.status === "blocked"),
    JSON.stringify({ status: migBlocked.status, warnings: migBlocked.warnings }));

  const migNetlifyRender = buildMigrationPlan({ matrix, source: "netlify", target: "render", projectType: "fullstack" });
  assert("迁移：Netlify → Render 提示源配置和 Render 休眠",
    migNetlifyRender.precheck.find((p) => p.id === "redirects")?.detail.includes("netlify.toml")
      && migNetlifyRender.platform_tips.some((tip) => /休眠/.test(tip)),
    JSON.stringify({ redirects: migNetlifyRender.precheck.find((p) => p.id === "redirects")?.detail, tips: migNetlifyRender.platform_tips }));
  assert("迁移：全栈标记数据库检查",
    migNetlifyRender.precheck.some((p) => p.id === "database" && p.status === "pending"),
    JSON.stringify(migNetlifyRender.precheck.find((p) => p.id === "database")));

  const migUnknown = buildMigrationPlan({ matrix, source: "custom-host", target: "cloudflare-pages", projectType: "static" });
  assert("迁移：未知源平台生成通用清单和警告",
    migUnknown.source.known === false && migUnknown.degraded === true
      && migUnknown.warnings.some((w) => /未纳入矩阵/.test(w)) && migUnknown.dual_live.length === 5
      && migUnknown.status !== "blocked",
    JSON.stringify({ known: migUnknown.source.known, status: migUnknown.status, warnings: migUnknown.warnings }));

  const migRetain = buildMigrationPlan({ matrix, source: "github-pages", target: "cloudflare-pages", projectType: "static", retainDays: 3 });
  assert("迁移：回滚保留期少于 7 天被调整",
    migRetain.rollback.retain_source_days === 7 && migRetain.warnings.some((w) => /至少 7 天/.test(w)),
    JSON.stringify({ retain: migRetain.rollback.retain_source_days, warnings: migRetain.warnings }));

  const migNoMatrix = buildMigrationPlan({ matrix: null, source: "github-pages", target: "cloudflare-pages", projectType: "static" });
  assert("迁移：矩阵缺失生成通用计划并降级",
    migNoMatrix.degraded === true && migNoMatrix.warnings.some((w) => /矩阵不可用/.test(w))
      && migNoMatrix.dual_live.length === 5,
    JSON.stringify({ degraded: migNoMatrix.degraded, warnings: migNoMatrix.warnings }));

  const migReport = renderMigrationReport(migGhCf);
  assert("迁移：报告骨架包含检查、DNS、回滚、观察期",
    /迁移前检查/.test(migReport) && /DNS 变更记录/.test(migReport) && /回滚路径/.test(migReport) && /建议观察期/.test(migReport),
    migReport.split("\n").slice(0, 3).join(" / "));
  assert("迁移：报告包含 provided / verified 状态定义",
    /状态定义/.test(migReport) && /provided/.test(migReport) && /verified/.test(migReport),
    migReport.split("\n").find((line) => /状态定义/.test(line)) || "");

  const migHuman = migration(["--source", "github-pages", "--target", "cloudflare-pages", "--project-type", "ssg", "--human"]);
  assert("迁移：--human 输出计划和报告骨架",
    migHuman.code === 0 && /# 迁移计划/.test(migHuman.out) && /## 报告骨架/.test(migHuman.out),
    migHuman.out.split("\n")[0]);
  const migReportOnly = migration(["--source", "github-pages", "--target", "cloudflare-pages", "--project-type", "ssg", "--report"]);
  assert("迁移：--report 只输出报告骨架",
    migReportOnly.code === 0 && /^# 迁移报告/.test(migReportOnly.out.trim()) && !/^# 迁移计划/m.test(migReportOnly.out.trim()),
    migReportOnly.out.split("\n")[0]);
  const migSame = migration(["--source", "github-pages", "--target", "github-pages", "--project-type", "ssg"]);
  assert("迁移：同平台拒绝", migSame.code === 2 && /用法错误/.test(migSame.err), migSame.err.trim());
  const migEnvLeak = migration(["--source", "github-pages", "--target", "cloudflare-pages", "--project-type", "ssg", "--env-keys", "API_KEY=secret"]);
  assert("迁移：拒绝键值形式的环境变量", migEnvLeak.code === 2 && /只接受环境变量键名/.test(migEnvLeak.err), migEnvLeak.err.trim());
}
