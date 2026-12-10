// cf（Cloudflare CLI，2026-12-08 GA 1.0）的项目配置示例。
//
// 什么时候用：只有项目确定用 `cf` 部署时才创建本文件。
// 创建前必须得到用户同意：`cf dev` / `cf build` / `cf deploy` 在缺配置时会自动改写项目文件
// （package.json、tsconfig.json、vite.config.ts），CI 下不会询问。
// 不要与 wrangler.toml / wrangler.jsonc 并存：并存时 cf 会把它当成迁移来源，先 `cf migrate --dry-run`。
//
// 字段名以 `cf docs search "cloudflare config"` 的结果为准；本模板演示结构，
// 其中 `worker.name` 与 `worker.compatibilityDate` 已实测会被 cf 读取并写入
// .cloudflare/output/v1/workers/default/worker.config.json。
//
// 文档：https://developers.cloudflare.com/cf/projects/

// ---------------------------------------------------------------------------
// 形态 1：纯静态站（assets-only，没有 Worker 脚本）
// 对应部署命令：cf deploy <输出目录>，或 cf build && cf deploy --prebuilt
// ---------------------------------------------------------------------------

export default {
  worker: {
    name: "替换成 Worker 名",
    compatibilityDate: "2026-12-10",
    assets: {
      directory: "./dist", // 也可以直接 cf deploy ./dist，让产物目录成为唯一事实
      // SPA 用 "single-page-application"；多页站用 "404-page"，并确保产物根有 404.html
      notFoundHandling: "404-page",
    },
    // 多账号时显式固定，避免 cf 在唯一账号之外自行推断
    // accountId: "替换成 Account ID",
  },
};

// ---------------------------------------------------------------------------
// 形态 2：Worker + 静态资源（API 与页面同源）
// 加上 main 后就是真正的 Worker 脚本，assets 作为静态资源绑定
// ---------------------------------------------------------------------------

// export default {
//   worker: {
//     name: "替换成 Worker 名",
//     compatibilityDate: "2026-12-10",
//     main: "./src/index.ts",
//     assets: {
//       directory: "./dist",
//       binding: "ASSETS",
//       // 需要 Worker 先处理 /api/* 时打开
//       runWorkerFirst: ["/api/*"],
//     },
//   },
// };

// ---------------------------------------------------------------------------
// 形态 3：Worker + 绑定（KV / D1 / R2 等）
// 绑定块的字段名随产品变化，先用 `cf docs search "bindings"` 核对再写
// ---------------------------------------------------------------------------

// export default {
//   worker: {
//     name: "替换成 Worker 名",
//     compatibilityDate: "2026-12-10",
//     main: "./src/index.ts",
//     vars: { API_BASE_URL: "https://example.com" },
//   },
// };

// 注意：
// - 不要在这里写 API Token。用 CLOUDFLARE_API_TOKEN 或 cf 的命名 profile。
// - `pages` 块只在旧版 Pages 场景出现；cf 1.0 不能部署旧版 Pages（实测报
//   "Legacy Pages is not supported in cf"），Pages 目标继续用 wrangler。
