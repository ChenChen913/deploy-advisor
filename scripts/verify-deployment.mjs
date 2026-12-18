#!/usr/bin/env node
/**
 * verify-deployment.mjs — 对已部署站点做 HTTP 验收。
 *
 * 用法：
 *   node scripts/verify-deployment.mjs --url https://site.example.com \
 *     [--mode static|spa|ssg|ssr|api] [--backup https://owner.github.io/repo/] \
 *     [--origin https://app.example.com] [--cors-url https://api.example.com/items] \
 *     [--cors-method POST] [--cors-headers "content-type,authorization"] [--cors-credentials] \
 *     [--api /api/health --expect-json '{"ok":true}'] \
 *     [--expect-404 /__missing__] [--assets-limit 20] [--dist dist] [--json]
 *
 * 模式必须和 check-build.mjs 用同一个值：
 *   static / ssg  未知路径应当 404
 *   spa           未知路径应当回退到 app shell（200 + HTML）
 *   api           只请求 --api 指定的 JSON 接口和可选 CORS 目标
 *   ssr           未知路径通常 404；额外检查服务端渲染内容、TTFB 和 --api 接口
 *
 * --expect-json 的语义：把预期值解析为 JSON，要求它「是响应 JSON 的子集」，
 * 与字段顺序、缩进空白无关。旧版的字符串包含判断已废弃（无法判断结构）。
 * CORS 预检只对用户显式提供的 --cors-method / --cors-headers / --cors-credentials
 * 做断言；没提供的检查会列进 notChecked，绝不替用户推断实际请求方法或请求头。
 * `*` 只在无凭据请求里是通配符（Fetch 规范）；带凭据时它是字面值，
 * 且 Authorization 永远不被 `*` 覆盖。GET/HEAD/POST 是 CORS-safelisted method，
 * 不要求出现在 Allow-Methods 里；方法名按规范大小写敏感比较（已知方法先规范化为大写）。
 * 简单请求的凭据模式只由 --cors-credentials 声明：响应里带 ACAC: true 不代表
 * 请求带了凭据，不能据此判 ACAO=* 无效。脚本本身不发 Cookie / Authorization。
 *
 * 主站与资源的重定向都只自动跟随「同源」（协议 + 主机 + 端口，见 redirect-policy.mjs）；
 * 跨源、协议变化、非 http/https 协议、Location 缺失或无法解析一律不请求目标，
 * 只记录 Location、状态码和重定向链，避免 3xx 把验收脚本带去 127.0.0.1、
 * 内网地址或云厂商元数据端点。主站结果用 redirectOutcome 区分
 * 同源验证成功 / 跨源目标未验证 / 循环或超跳数 / Location 无法解析 / 协议不受支持。
 * 两者共用 MAX_REDIRECTS：最多跟随 5 次同源重定向，并额外请求一次最终地址；
 * 该地址再返回 3xx（第 6 次重定向）即判超限，且不请求它的目标。
 * 资源 3xx 只要带可解析的 Location 就记为发生过重定向，不看链长度。
 *
 * 3xx 只有 301/302/303/307/308 是需要读取 Location 的重定向。304 Not Modified
 * 是缓存协商结果，不进入重定向链，也不会因为缺少 Location 被报成无效重定向；
 * 其他 3xx（300、305 等）既不跟随，也不能当作成功。主站链、资源探针和
 * `/index.html` 检查共用 classifyStatus()，避免三处规则分叉。
 *
 * canonical 只在协议、主机、规范化路径三者都一致时才算指向自身；协议不同单独标 warn。
 * href 缺失、空值、无法解析会分别报告，绝不把空 href 解析成当前站点后判成 self-canonical；
 * 属性值支持双引号、单引号和不带引号三种合法写法。
 *
 * 只读：只发 GET/HEAD/OPTIONS。跨源目标不会被请求。
 * 相对路径按站点根解析（支持 /repo/ 这样的子路径站点），以 / 开头的按域名根解析。
 * 不能证明搜索引擎实际选择的 canonical，也不能替代浏览器里的 CORS 判定。
 */

import { classifyRedirect, classifyStatus } from "./redirect-policy.mjs";
import { parseHtml, getAttribute, relTokens, effectiveBaseUrl, resourceReferences } from "./html-scan.mjs";
import { DEFAULT_RETRIES, RETRY_BACKOFF_MS, isTransientNetworkError, parseRetries } from "./net-retry.mjs";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const argv = process.argv.slice(2);
const getArg = (name, fallback = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};
const json = argv.includes("--json");
const base = getArg("--url");
const backup = getArg("--backup");
const origin = getArg("--origin");
const notFoundPath = getArg("--expect-404", `__cf_deploy_check_${Date.now()}/`);
const timeoutRaw = getArg("--timeout", "15000");
const assetsLimitRaw = getArg("--assets-limit", "20");
const retriesIdx = argv.indexOf("--retries");
const retriesEq = argv.find((a) => a.startsWith("--retries="));
const retriesRaw = retriesIdx >= 0
  ? (argv[retriesIdx + 1] && !argv[retriesIdx + 1].startsWith("--") ? argv[retriesIdx + 1] : "")
  : retriesEq ? retriesEq.slice("--retries=".length) : String(DEFAULT_RETRIES);
const timeout = Number(timeoutRaw);
const assetsLimit = Number(assetsLimitRaw);
const retries = parseRetries(retriesRaw);
const MODES = ["static", "spa", "ssg", "ssr", "api"];
const mode = argv.includes("--spa") ? "spa" : (getArg("--mode") || "static");
const apiPaths = [];
for (const [i, flag] of argv.entries()) {
  if (flag !== "--api" && flag !== "--expect-json") continue;
  const value = argv[i + 1];
  if (!value?.trim() || value.startsWith("--")) {
    console.error(`用法错误：${flag} 缺少值`);
    process.exit(2);
  }
  if (flag === "--api") apiPaths.push(value);
}
const apiOnly = mode === "api";
if (apiOnly && (!apiPaths.length || ["--dist", "--backup", "--expect-404"].some(flag => argv.includes(flag)))) {
  console.error("用法错误：--mode api 必须提供 --api，不能与 --dist、--backup 或 --expect-404 同用");
  process.exit(2);
}
const expectJson = getArg("--expect-json");
const corsMethod = getArg("--cors-method");
const corsHeadersArg = getArg("--cors-headers");
const corsCredentials = argv.includes("--cors-credentials");
const distRaw = getArg("--dist");
let distRoot = null;
if (argv.includes("--dist") && !distRaw) {
  console.error("用法错误：--dist 需要输出目录路径");
  process.exit(2);
}
if (distRaw) {
  distRoot = path.resolve(distRaw);
  let st;
  try { st = fs.statSync(distRoot); } catch { st = null; }
  if (!st?.isDirectory()) {
    console.error(`--dist 不是目录：${distRoot}`);
    process.exit(2);
  }
}

// --expect-json：预期值是响应的「子集」，对象按字段递归比较（不看键顺序），
// 数组按长度与下标比较，标量严格相等。任何不匹配都返回字段路径与原因。
function parseExpectedJson(raw) {
  try { return { ok: true, value: JSON.parse(raw) }; }
  catch (e) { return { ok: false, error: `--expect-json 不是合法 JSON：${e.message}` }; }
}
function compareJson(expected, actual, at = "$") {
  if (expected === null || typeof expected !== "object") {
    return expected === actual
      ? { match: true, reason: `${at} 匹配` }
      : { match: false, reason: `${at} 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}` };
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return { match: false, reason: `${at} 期望数组，实际 ${actual === null ? "null" : Array.isArray(actual) ? "数组" : typeof actual}` };
    if (expected.length !== actual.length) return { match: false, reason: `${at} 数组长度期望 ${expected.length}，实际 ${actual.length}` };
    for (let i = 0; i < expected.length; i++) {
      const r = compareJson(expected[i], actual[i], `${at}[${i}]`);
      if (!r.match) return r;
    }
    return { match: true, reason: `${at} 数组匹配` };
  }
  if (actual === null || typeof actual !== "object" || Array.isArray(actual)) {
    return { match: false, reason: `${at} 期望对象，实际 ${actual === null ? "null" : Array.isArray(actual) ? "数组" : typeof actual}` };
  }
  for (const key of Object.keys(expected)) {
    if (!Object.prototype.hasOwnProperty.call(actual, key)) return { match: false, reason: `字段 ${at}.${key} 缺失` };
    const r = compareJson(expected[key], actual[key], `${at}.${key}`);
    if (!r.match) return r;
  }
  return { match: true, reason: `${at} 的 ${Object.keys(expected).length} 个字段全部匹配` };
}

// CORS 头是逗号分隔的 token 列表。请求头名大小写不敏感；HTTP 方法大小写敏感
// （Fetch 规范只把 DELETE/GET/HEAD/OPTIONS/POST/PUT 规范化成大写）。
const splitTokens = (v) => String(v || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const methodTokens = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);
const CORS_SAFELISTED_METHODS = ["GET", "HEAD", "POST"];
const NORMALIZED_METHODS = ["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"];
// Fetch 规范：只有 Authorization 是 CORS non-wildcard request-header name，
// 即使是无凭据请求，`Access-Control-Allow-Headers: *` 也不覆盖它（Range 可以被 * 覆盖）。
const NON_WILDCARD_HEADERS = ["authorization"];
const normalizeMethod = (m) => {
  const raw = String(m || "").trim();
  const upper = raw.toUpperCase();
  return NORMALIZED_METHODS.includes(upper) ? upper : raw;
};

/** Allow-Methods 判定：`*` 只在无凭据请求里是通配符；GET/HEAD/POST 永远允许。 */
function allowMethodCheck(headerValue, wanted, credentials) {
  const tokens = methodTokens(headerValue);
  const method = normalizeMethod(wanted);
  if (tokens.includes(method)) return { ok: true };
  if (!credentials && tokens.includes("*")) return { ok: true };
  if (CORS_SAFELISTED_METHODS.includes(method)) return { ok: true };
  return {
    ok: false,
    reason: `Access-Control-Allow-Methods=${headerValue || "无"} 不含实际请求方法 ${method}`
      + (credentials && tokens.includes("*") ? "（带凭据时 * 是字面方法名，不是通配符）" : tokens.includes("*") ? "（* 不是有效方法名）" : ""),
  };
}

/** Allow-Headers 判定：`*` 只在无凭据时通配，且永不覆盖 Authorization。 */
function allowHeaderCheck(headerValue, wanted, credentials) {
  const tokens = splitTokens(headerValue);
  const header = String(wanted).trim().toLowerCase();
  if (tokens.includes(header)) return { ok: true };
  if (!credentials && tokens.includes("*") && !NON_WILDCARD_HEADERS.includes(header)) return { ok: true };
  return {
    ok: false,
    reason: `Access-Control-Allow-Headers=${headerValue || "无"} 不含实际请求头 ${wanted}`
      + (NON_WILDCARD_HEADERS.includes(header) && tokens.includes("*") ? "（Authorization 是 CORS non-wildcard request-header，* 不覆盖）" : credentials && tokens.includes("*") ? "（带凭据时 * 不作通配符）" : ""),
  };
}

if (!base) {
  console.error("用法：node scripts/verify-deployment.mjs --url https://site.example.com [--mode static|spa|ssg|ssr|api] [--dist <构建输出目录>] [--backup ...] [--origin ...] [--cors-method POST] [--cors-headers 'content-type,authorization'] [--cors-credentials] [--api /api/health --expect-json '{\"ok\":true}'] [--retries 1] [--json]");
  process.exit(2);
}
if (!MODES.includes(mode)) {
  console.error(`未知模式：${mode}；只支持 ${MODES.join(" / ")}`);
  process.exit(2);
}
try {
  new URL(base);
} catch {
  console.error(`--url 不是合法 URL：${base}`);
  process.exit(2);
}
const corsArg = getArg("--cors-url");
const corsPath = corsArg ?? (apiOnly ? apiPaths[0] : "");
if (corsArg) {
  try { new URL(corsArg, base); } catch { console.error(`--cors-url 不是合法 URL：${corsArg}`); process.exit(2); }
}
// CORS 参数离开 --origin 没有意义：给了却没生效会被误认为「验过 CORS」。
if (!origin && (corsArg || corsMethod || corsHeadersArg || corsCredentials)) {
  console.error("--cors-url / --cors-method / --cors-headers / --cors-credentials 需要同时提供 --origin；否则不会执行 CORS 检查");
  process.exit(2);
}
if (origin && origin !== "null" && !/^https?:\/\/[^\s]+$/i.test(origin)) {
  console.error(`--origin 必须是 http(s) origin 或 "null"：${origin}`);
  process.exit(2);
}
// 数值参数和 URL 参数在这里先校验：否则运行到一半才抛 TypeError 时，
// 用户拿不到 JSON 结果，也无法区分是参数写错还是站点有问题。
if (!Number.isFinite(timeout) || timeout <= 0) {
  console.error(`--timeout 必须是正数（毫秒）：${timeoutRaw}`);
  process.exit(2);
}
if (!Number.isInteger(assetsLimit) || assetsLimit < 1) {
  console.error(`--assets-limit 必须是正整数：${assetsLimitRaw}`);
  process.exit(2);
}
if (retries === null) {
  console.error(`--retries 必须是 0..3 的整数（默认 ${DEFAULT_RETRIES}）：${retriesRaw || "缺少值"}`);
  process.exit(2);
}
if (backup) {
  try { new URL(backup); } catch { console.error(`--backup 不是合法 URL：${backup}`); process.exit(2); }
}
for (const [flag, value] of [["--expect-404", notFoundPath], ...apiPaths.map((p) => ["--api", p])]) {
  try { new URL(value, base); } catch { console.error(`${flag} 的 URL 无法解析：${value}`); process.exit(2); }
}

const UA = "deploy-advisor-verify/2";
// 主站链与资源探针共用的跳数上限：最多跟随 5 次同源重定向，并额外请求一次
// 第 5 次重定向指向的最终地址；该地址仍返回 3xx（第 6 次重定向）即判超限。
const MAX_REDIRECTS = 5;
const checks = [];
// 附加字段不能覆盖 id/status/detail 本身。
const add = (id, status, detail, extra = {}) => checks.push({ ...extra, id, status, detail });
// 站点可能挂在子路径下（GitHub Pages project site、多站点同域）。
// 相对路径按站点根解析；以 / 开头的仍按域名根解析。
const siteRootOf = (url) => {
  const u = new URL(url);
  u.hash = "";
  u.search = "";
  if (!u.pathname.endsWith("/")) u.pathname = `${u.pathname}/`;
  return u.toString();
};
// 主站有同源重定向时，404 / API / CORS / `/index.html` / 资源都用最终站点根，
// 而不是最初 --url 的路径（初始值在拿到最终响应后再更新）。
let siteBase = siteRootOf(base);
const resolve = (u) => new URL(u, siteBase).toString();

/**
 * 从首页 HTML 的真实元素属性里收集「可探测的同源 http(s) 资源」。
 *
 * 输入来自 html-scan 的元素列表（注释 / RAWTEXT / template 内的伪标签已剔除），
 * 资源属性规则由 html-scan 的 resourceReferences() 统一提供，与 check-build 共用，
 * 避免两个脚本对「什么算资源」给出相反结论（导航链接、canonical href 不算资源）。
 *
 * 这里只做 URL 归一与安全检查：跨源、非 HTTP(S)、畸形地址只记录，绝不请求。
 * 解析基准：有 <base href> 时按 HTML 语义用它，否则沿用「站点根」约定。
 */
function collectAssetRefs(elements, assetBase, siteOrigin) {
  const entries = [];
  const ignored = [];
  for (const ref of resourceReferences(elements)) {
    const raw = ref.value;
    if (!raw || raw.startsWith("#")) continue;
    const bare = raw.split(/[?#]/)[0];
    if (!bare) continue;
    let abs = null;
    try { abs = new URL(raw, assetBase); } catch { ignored.push({ url: raw, reason: "URL 无法解析" }); continue; }
    // data:/javascript:/blob: 等内联或非资源协议：不是网络请求，静默跳过。
    if (abs.protocol !== "http:" && abs.protocol !== "https:") continue;
    if (abs.origin !== siteOrigin) {
      ignored.push({ url: raw, reason: `跨源地址 ${abs.origin}，按策略不请求` });
      continue;
    }
    const isAbsolute = /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("//");
    entries.push({ url: isAbsolute ? abs.href : bare, abs: abs.href });
  }
  // 同一目标用不同写法时按解析后的 URL 去重。
  return { unique: [...new Map(entries.map((e) => [e.abs, e])).values()], ignored };
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/**
 * 把线上资源 URL 映射到本地 --dist 中的文件。
 * 支持站点挂在 /repo/ 子路径、根路径绝对引用、<base href> 解析后的 URL；
 * 只接受 dist 内的普通文件，拒绝 .. 逃逸。
 */
function localFileForAsset(absUrl) {
  let u;
  try { u = new URL(absUrl); } catch { return null; }
  let decodedPath;
  try { decodedPath = decodeURIComponent(u.pathname); } catch { return null; }
  const sitePath = new URL(siteBase).pathname;
  const candidates = [];
  if (sitePath !== "/" && decodedPath.startsWith(sitePath)) candidates.push(decodedPath.slice(sitePath.length));
  candidates.push(decodedPath.replace(/^\/+/, ""));
  for (const rel of [...new Set(candidates)]) {
    if (!rel || rel.includes("\0")) continue;
    const abs = path.resolve(distRoot, rel);
    if (abs !== distRoot && !abs.startsWith(distRoot + path.sep)) continue;
    try {
      if (fs.statSync(abs).isFile()) return { abs, rel: path.relative(distRoot, abs).replace(/\\/g, "/") };
    } catch { /* 继续尝试下一个映射 */ }
  }
  return null;
}

/**
 * 产物同一性检查：只比较首页实际引用的同源资源，要求线上字节的 SHA-256
 * 与本地 --dist 中对应文件一致。它证明“至少这些被引用的产物是本轮的”，
 * 不能证明线上没有任何未引用文件；映射不到/请求失败会如实标 warn/fail。
 */
async function checkArtifactIdentity(refs) {
  const compared = [];
  const mismatched = [];
  const missingLocal = [];
  const unfetched = [];
  for (const ref of refs) {
    const local = localFileForAsset(ref.abs);
    if (!local) {
      missingLocal.push({ url: ref.url, reason: "在 --dist 中找不到对应文件（可能是路径/base/子路径映射问题）" });
      continue;
    }
    const r = await req(ref.abs, { method: "GET", headers: { "user-agent": UA } });
    if (!r.res) {
      unfetched.push({ url: ref.url, reason: `请求失败：${r.error}` });
      continue;
    }
    if (r.res.status !== 200) {
      if (r.res.body) { try { await r.res.body.cancel(); } catch { /* 已关闭 */ } }
      unfetched.push({ url: ref.url, reason: `线上返回 ${r.res.status}，无法取字节比较` });
      continue;
    }
    let remote;
    try { remote = Buffer.from(await r.res.arrayBuffer()); }
    catch { unfetched.push({ url: ref.url, reason: "读取线上响应体失败" }); continue; }
    let localBytes;
    try { localBytes = fs.readFileSync(local.abs); }
    catch (e) { missingLocal.push({ url: ref.url, reason: `读取本地文件失败：${e.message}` }); continue; }
    const localSha = sha256(localBytes);
    const remoteSha = sha256(remote);
    const item = {
      url: ref.url, local: local.rel, localBytes: localBytes.length,
      remoteBytes: remote.length, localSha256: localSha, remoteSha256: remoteSha,
    };
    compared.push(item);
    if (localSha !== remoteSha || localBytes.length !== remote.length) mismatched.push(item);
  }
  const total = refs.length;
  const complete = total > 0 && compared.length === total && !missingLocal.length && !unfetched.length;
  const status = mismatched.length ? "fail" : complete ? "pass" : "warn";
  const details = mismatched.length
    ? `产物同一性失败：${mismatched.length}/${compared.length} 个已比对资源与本地 --dist 不一致；${mismatched.slice(0, 3).map((m) => `${m.local}（本地 ${m.localBytes}B/${m.localSha256.slice(0, 12)}…，线上 ${m.remoteBytes}B/${m.remoteSha256.slice(0, 12)}…）`).join("；")}`
    : complete
      ? `产物同一性通过：${compared.length} 个首页同源资源与 --dist 的 SHA-256 一致（共 ${total} 个引用；未映射 ${missingLocal.length}、取不到 ${unfetched.length}）`
      : `产物同一性未完整验证：已比对 ${compared.length}/${total} 个首页同源资源（未映射 ${missingLocal.length}、取不到 ${unfetched.length}）`;
  add("artifact", status, details, {
    dist: distRoot, total, compared: compared.length, mismatched: mismatched.length,
    missingLocal, unfetched, matched: compared.filter((c) => !mismatched.includes(c)),
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 单次 HTTP 请求。连接类瞬时错误会在同一次调用内重试（默认 1 次），
 * 但 HTTP 响应、脚本超时、证书/DNS/URL 错误绝不重试，避免掩盖真实断言。
 * `errorKind`：timeout（本次尝试超时）| network（连接类错误）| null（拿到响应）。
 */
async function req(url, opts = {}) {
  let attempts = 0;
  let last = { res: null, ms: 0, error: "请求未执行", attempts: 0, retried: false, errorKind: "network" };
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    attempts = attempt;
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeout);
    const started = Date.now();
    try {
      const res = await fetch(url, { redirect: "manual", ...opts, signal: ctrl.signal });
      return { res, ms: Date.now() - started, error: null, attempts, retried: attempt > 1, errorKind: null };
    } catch (e) {
      const errorKind = timedOut || e?.name === "AbortError" ? "timeout" : "network";
      const error = errorKind === "timeout"
        ? `请求超时（${timeout}ms）`
        : String(e?.cause?.code || e?.message || e);
      last = { res: null, ms: Date.now() - started, error, attempts, retried: attempt > 1, errorKind };
      // 只有「没有拿到 HTTP 响应 + 连接类瞬时错误」才重试；单次超时不重试。
      if (attempt <= retries && isTransientNetworkError(e, timedOut)) {
        await sleep(RETRY_BACKOFF_MS * attempt);
        continue;
      }
      return last;
    } finally {
      clearTimeout(timer);
    }
  }
  return last;
}

/**
 * 主站重定向链。只自动跟随同源（协议 + 主机 + 端口）重定向；其他情况立即停止，
 * 把 Location、状态码和已发生的 hops 记进结果，绝不请求目标地址。
 * 跳数语义与 probeAsset 一致（共用 MAX_REDIRECTS）：最多跟随 max 次重定向，
 * 并额外请求一次第 max 次重定向指向的最终地址，所以最多 max+1 次请求。
 * 最后一次请求若仍是同源 3xx，就是第 max+1 次重定向，判 loop-or-limit 且不请求
 * 它的目标；这跳不计入「已跟随链」，证据放在 limitHop / stopReason。
 * stopped 用于报告分类：cross-origin / unsupported-protocol / invalid-location / loop-or-limit。
 */
async function chain(url, max = MAX_REDIRECTS) {
  const hops = [];
  let current = url;
  let startOrigin = null;
  let retried = false;
  try { startOrigin = new URL(url).origin; } catch { /* --url / --backup 已在入口校验 */ }
  const done = (extra = {}) => ({
    error: null, hops, final: current, status: null, res: null,
    stopped: null, stopReason: null, redirectTarget: null,
    attempts: null, errorKind: null, retried, ...extra,
  });
  // redirects 表示「本跳之前已跟随的重定向次数」；0..max 共 max+1 次请求。
  for (let redirects = 0; redirects <= max; redirects++) {
    const r = await req(current, { method: "GET", headers: { "user-agent": UA } });
    if (r.attempts > 1) retried = true;
    if (!r.res) return done({ error: r.error, attempts: r.attempts, errorKind: r.errorKind });
    const loc = r.res.headers.get("location");
    const status = r.res.status;
    const statusClass = classifyStatus(status);
    // 3xx 里只有 304 之外的常见重定向才需要看 Location；304 直接结束，
    // 不能因为缺少 Location 被报成 invalid-location。
    if (statusClass !== "redirect") {
      hops.push({ url: current, status, location: loc, ms: r.ms, statusClass, attempts: r.attempts });
      if (statusClass === "not-modified") {
        return done({
          status, res: r.res, attempts: r.attempts, stopped: "not-modified",
          stopReason: "304 Not Modified 是缓存协商结果，不是重定向；本次请求没有发送条件请求头，也没有可验证的响应体",
        });
      }
      if (statusClass === "unexpected-3xx") {
        return done({
          status, res: r.res, attempts: r.attempts, stopped: "unexpected-3xx",
          stopReason: `${status} 属于 3xx，但不在需要跟随的重定向状态（301/302/303/307/308）里，也没有可验证的 2xx 响应`,
        });
      }
      return done({ status, res: r.res, attempts: r.attempts });
    }
    const c = classifyRedirect(current, loc, startOrigin);
    const hop = {
      url: current, status, location: loc, ms: r.ms, statusClass,
      redirect: c.kind, next: c.next, protocolChanged: c.protocolChanged, attempts: r.attempts,
    };
    if (r.res.body) { try { await r.res.body.cancel(); } catch { /* 已关闭 */ } }
    // 安全策略优先：跨源 / 非 http(s) / 无效 Location 一律不请求目标。
    if (c.kind !== "same-origin") {
      hops.push(hop);
      return done({ status, res: r.res, attempts: r.attempts, stopped: c.kind, stopReason: c.reason, redirectTarget: c.next });
    }
    // 第 max+1 次同源重定向 = 超限；不跟随，也不为「完成最终验证」请求目标。
    if (redirects === max) {
      return done({
        status, res: r.res, attempts: r.attempts, stopped: "loop-or-limit",
        stopReason: `重定向超过 ${max} 跳，可能循环（第 ${max + 1} 次重定向指向 ${c.next || loc || "未知地址"}，未请求目标）`,
        limitHop: { ...hop, followed: false },
      });
    }
    hops.push(hop);
    current = c.next;
  }
  return done({ stopped: "loop-or-limit", stopReason: `重定向超过 ${max} 跳，可能循环`, status: hops.at(-1)?.status ?? null });
}

// HEAD 优先；405/501 或网络错误时用 GET 复核，避免把「支持 GET 不支持 HEAD」误判为失败。
async function probe(url, headers = {}) {
  const h = await req(url, { method: "HEAD", headers: { "user-agent": UA, ...headers } });
  if (h.res && ![405, 501].includes(h.res.status)) return { res: h.res, method: "HEAD", error: null, note: null };
  const g = await req(url, { method: "GET", headers: { "user-agent": UA, ...headers } });
  if (g.res?.body) { try { await g.res.body.cancel(); } catch { /* 已关闭 */ } }
  return {
    res: g.res,
    method: "GET",
    error: g.error,
    attempts: g.attempts,
    errorKind: g.errorKind,
    note: h.res ? `HEAD ${h.res.status}，已用 GET 复核` : `HEAD 失败（${h.error}），已用 GET 复核`,
  };
}

const sameHost = (a, b) => {
  try { return new URL(a, base).host === new URL(b, base).host; } catch { return false; }
};

/**
 * 资源专用探针。req() 用 redirect: "manual"，3xx 不会自动跟随；旧逻辑把
 * `status >= 400` 当作唯一失败条件，于是 301/302/307/308 被默默算成资源正常。
 * 这里与主站链共用 redirect-policy：只跟随同源重定向并验证最终 2xx；
 * 跨源 / 非 http(s) 协议只记录目标、不跟随；跳数有上限，防止循环。
 * redirected 由「是否收到带有效 Location 的 3xx」决定，不看链长度——
 * 跨源会提前返回，链只有 1 跳，但它确实发生过重定向。
 */
async function probeAsset(url) {
  const chainHops = [];
  let current = url;
  let pendingTarget = null;
  let method = null;
  let fallback = false;
  let sawRedirect = false;
  let startOrigin = null;
  try { startOrigin = new URL(url).origin; } catch { /* resolve() 保证是绝对 URL */ }
  // finalUrl 只表示「最后真正请求过的地址」；未跟随的重定向目标放 redirectTarget。
  const out = (extra) => ({
    url, current, method, fallback, chainHops,
    redirected: sawRedirect,
    finalUrl: chainHops.at(-1)?.url ?? current,
    finalStatus: null, crossHost: false, redirectTarget: null, limitReached: false,
    ...extra,
  });
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const r = await probe(current);
    method = r.method;
    if (r.note) fallback = true;
    if (!r.res) return out({ ok: false, level: "fail", reason: `请求失败：${r.error}` });
    const status = r.res.status;
    const loc = r.res.headers.get("location");
    const statusClass = classifyStatus(status);
    const entry = { url: current, status, location: loc, statusClass };
    chainHops.push(entry);
    if (r.res.body) { try { await r.res.body.cancel(); } catch { /* 已关闭 */ } }
    if (statusClass === "redirect") {
      const c = classifyRedirect(current, loc, startOrigin);
      entry.redirect = c.kind;
      entry.next = c.next;
      entry.protocolChanged = c.protocolChanged;
      if (c.kind === "invalid-location") {
        return out({
          ok: false, level: "fail",
          reason: loc
            ? `${status} 重定向的 Location 无法解析：${loc}，无法确认最终资源`
            : `${status} 重定向缺少 Location，无法确认最终资源`,
          finalStatus: status,
        });
      }
      // 3xx + 可解析的 Location = 发生过重定向，无论后面是否跟随成功。
      sawRedirect = true;
      if (c.kind === "unsupported-protocol") {
        return out({
          ok: false, level: "fail", reason: `${status} ${c.reason}；已拒绝且不请求目标`,
          finalStatus: status, crossHost: true, redirectTarget: c.next,
        });
      }
      if (c.kind === "cross-origin") {
        return out({
          ok: true, level: "warn",
          reason: `${status} ${c.reason}（按策略不跟随，最终资源未验证）`,
          finalStatus: status, crossHost: true, redirectTarget: c.next,
        });
      }
      pendingTarget = c.next;
      current = c.next;
      continue;
    }
    if (statusClass === "success") return out({ ok: true, level: "pass", reason: null, finalStatus: status });
    if (statusClass === "not-modified") {
      // 304 不是重定向，也不代表资源可用：脚本没发送条件请求，拿不到内容也拿不到 2xx。
      return out({
        ok: false, level: "fail",
        reason: "304 Not Modified 不是重定向，也没有返回资源内容（脚本未发送条件请求）；不能判定资源正常",
        finalStatus: status,
      });
    }
    if (statusClass === "unexpected-3xx") {
      return out({
        ok: false, level: "warn",
        reason: `${status} 属于 3xx，但不在需要跟随的重定向状态（301/302/303/307/308）里；资源未通过验证，需人工确认`,
        finalStatus: status,
      });
    }
    return out({ ok: false, level: "fail", reason: `最终状态 ${status} 不是 2xx`, finalStatus: status });
  }
  // 最后一跳仍是同源重定向：超过跟随上限；pendingTarget 指向未请求的地址。
  return out({
    ok: false, level: "fail", reason: `重定向超过 ${MAX_REDIRECTS} 跳，可能循环`,
    finalStatus: chainHops.at(-1)?.status ?? null, redirectTarget: pendingTarget, limitReached: true,
  });
}

const root = apiOnly ? null : await chain(base);
let html = "";
if (!apiOnly) {
  // 跨源时 final 仍是最后一跳的原地址，真正的目标在 redirectTarget 里。
  const rootCrossTarget = root.redirectTarget || root.final;
  const crossedHost = Boolean(root.redirectTarget) && !sameHost(rootCrossTarget, base);
  const rootExtra = {
    hops: root.hops, finalUrl: root.final, redirectTarget: root.redirectTarget,
    crossedHost, httpStatus: root.status, statusClass: root.status == null ? null : classifyStatus(root.status),
    limitHop: root.limitHop || null, attempts: root.attempts || null, errorKind: root.errorKind || null,
    retried: Boolean(root.retried),
  };
  if (root.error) {
    const retryNote = root.attempts > 1 ? `（已重试 ${root.attempts - 1} 次，共 ${root.attempts} 次尝试）` : "";
    add("root", "fail", `请求失败：${root.error}${retryNote}`, { ...rootExtra, redirectOutcome: "network-error", verified: false });
  } else if (root.stopped === "cross-origin") {
    // 关键：不请求跨源目标，也就不会拿到「别的网站返回 200」来给原站点判 pass。
    add("root", "warn",
      `主站跨源重定向，目标未验证：${root.stopReason}；按策略不请求目标地址，只记录 Location、状态码和重定向链`,
      { ...rootExtra, redirectOutcome: "cross-origin-unverified", verified: false });
  } else if (root.stopped === "unsupported-protocol") {
    add("root", "fail", `主站重定向到非 HTTP/HTTPS 协议，已拒绝且不请求目标：${root.stopReason}`,
      { ...rootExtra, redirectOutcome: "unsupported-protocol", verified: false });
  } else if (root.stopped === "invalid-location") {
    add("root", "fail", `主站重定向的 Location 缺失或无法解析：${root.stopReason}`,
      { ...rootExtra, redirectOutcome: "invalid-location", verified: false });
  } else if (root.stopped === "not-modified") {
    // 304 不是重定向：既不能说「重定向成功」，也不能说「缺少 Location」。
    add("root", "fail", `主站返回 304 Not Modified，不是重定向，也没有可验证的首页内容：${root.stopReason}`,
      { ...rootExtra, redirectOutcome: "not-modified", verified: false });
  } else if (root.stopped === "unexpected-3xx") {
    // 300 / 305 等少见 3xx：不跟随、不判通过，交给人工确认。
    add("root", "warn", `主站返回 ${root.status}（3xx 但不是需要跟随的重定向）：${root.stopReason}；按策略不跟随，也不能当作通过`,
      { ...rootExtra, redirectOutcome: "unexpected-3xx", verified: false });
  } else if (root.stopped === "loop-or-limit") {
    add("root", "fail", `主站重定向循环或超过跳数：${root.stopReason}；未取得最终响应`,
      { ...rootExtra, redirectOutcome: "loop-or-limit", verified: false });
  } else {
    const last = root.hops.at(-1);
    const sameOriginHops = root.hops.length - 1;
    const ok = root.status === 200;
    add(
      "root",
      ok ? "pass" : "fail",
      `GET / -> ${root.status}，${last?.ms ?? "?"}ms`
        + (sameOriginHops > 0 ? `；同源重定向 ${sameOriginHops} 跳后${ok ? "最终验证成功" : "最终状态未通过"}` : "")
        + (root.retried ? "；连接重试后成功" : ""),
      {
        ...rootExtra, redirectTarget: null, crossedHost: false, verified: ok,
        redirectOutcome: sameOriginHops > 0
          ? (ok ? "same-origin-verified" : "same-origin-final-failed")
          : "no-redirect",
      }
    );
    // 只有最终 200 的首页才做内容检查；4xx/5xx 错误页的 title/canonical/资源
    // 不能当作站点证据（响应头检查同样只在 200 时进行）。
    if (ok) {
      const ct = root.res?.headers?.get("content-type") || "";
      add("content-type", /text\/html/i.test(ct) ? "pass" : "warn", ct || "缺少 content-type");
      try { html = await root.res.text(); } catch { html = ""; }
    }
  }
}

// 根路径可能经过同源重定向：后续 404 / API / CORS / `/index.html` / 资源都基于
// 最终站点根，页面内相对地址也基于最终页面 URL，而不是最初的 --url。
const pageUrl = root?.status === 200 ? (root.final || base) : base;
siteBase = siteRootOf(pageUrl);

if (!apiOnly) {
  // ---------------------------------------------------------------- 404 / SPA 回退
  const missingUrl = resolve(notFoundPath);
  const missing = await req(missingUrl, { method: "GET", headers: { "user-agent": UA } });

  if (!missing.res) {
    const retryNote = missing.attempts > 1 ? `（已重试 ${missing.attempts - 1} 次）` : "";
    add("404", "warn", `无法检查 404：${missing.error}${retryNote}`, { mode, attempts: missing.attempts, errorKind: missing.errorKind });
  } else {
    const status = missing.res.status;
    const ct = missing.res.headers.get("content-type") || "";
    const isHtml = /text\/html/i.test(ct);

    if (mode === "spa") {
      if (status === 200 && isHtml) {
        const body = await missing.res.text().catch(() => "");
        // 从首页真实元素提取 app shell 证据：root/app/__next 容器或 module 入口脚本。
        const home = html ? parseHtml(html) : { elements: [] };
        const homeIds = home.elements
          .map((el) => getAttribute(el, "id"))
          .filter((attr) => attr.present)
          .map((attr) => String(attr.value).trim().toLowerCase());
        const shellIds = ["root", "app", "__next"].filter((id) => homeIds.includes(id));
        const moduleEntry = home.elements
          .map((el) => ({ el, type: getAttribute(el, "type"), src: getAttribute(el, "src") }))
          .find(({ el, type, src }) => el.name === "script" && src.present
            && String(type.value || "").trim().toLowerCase() === "module");
        const entry = moduleEntry ? String(moduleEntry.src.value).trim() : null;
        const bodyShell = /\bid\s*=\s*["']?(?:root|app|__next)\b/i.test(body);
        const bodyEntry = Boolean(entry) && body.includes(entry);
        const shellOk = bodyShell || bodyEntry;
        const homeTokens = shellIds.length + (entry ? 1 : 0);
        add(
          "spa-fallback",
          shellOk ? "pass" : "warn",
          shellOk
            ? `GET ${notFoundPath} -> 200，返回的 HTML 含有 app shell 标记`
            : homeTokens === 0
              ? `GET ${notFoundPath} -> 200，但首页没有可识别的 app shell 标记（root/app/__next 容器或 module 入口脚本），不能确认回退正确；确认没有把 404 页当 200 返回`
              : `GET ${notFoundPath} -> 200，但返回内容没有匹配首页的 app shell 标记（${[...shellIds, entry].filter(Boolean).slice(0, 3).join("、")}）；确认没有把 404 页当 200 返回`,
          { httpStatus: status, mode, homeTokens, entryFound: bodyEntry, idFound: bodyShell }
        );
      } else if (status === 404) {
        add("spa-fallback", "warn", `GET ${notFoundPath} -> 404：纯客户端路由刷新会断；若使用 hash 路由可接受`, { httpStatus: status, mode });
      } else if (classifyStatus(status) === "redirect") {
        add("spa-fallback", "warn", `GET ${notFoundPath} -> ${status}${missing.res.headers.get("location") ? ` -> ${missing.res.headers.get("location")}` : ""}；重定向式回退会让深链丢失原路径`, { httpStatus: status, mode });
      } else {
        add("spa-fallback", "fail", `GET ${notFoundPath} -> ${status}；SPA 期望 200 + HTML`, { httpStatus: status, mode });
      }
    } else if (mode === "ssr") {
      // SSR 框架通常对未知路由返回 404；返回 200 可能是 catch-all 或自定义 404，先提示不判死。
      if (status === 404) {
        add("404", "pass", `GET ${notFoundPath} -> 404（ssr 模式）`, { httpStatus: status, mode });
      } else if (status >= 200 && status < 300) {
        add("404", "warn", `GET ${notFoundPath} -> ${status}；SSR 返回 200，确认这是自定义 404 而不是把所有未知路径都渲染成首页`, { httpStatus: status, mode });
      } else {
        add("404", "warn", `GET ${notFoundPath} -> ${status}；ssr 模式通常期望 404`, { httpStatus: status, mode });
      }
    } else if (status === 404) {
      add("404", "pass", `GET ${notFoundPath} -> 404（${mode} 模式）`, { httpStatus: status, mode });
    } else if (status === 200) {
      const body = await missing.res.text().catch(() => "");
      const looksLikeRoot = html.length > 0 && body.length > 0 && (body === html || (body.includes("<title") && body.length > html.length * 0.5));
      add(
        "404",
        "fail",
        `GET ${notFoundPath} -> 200；${mode} 模式期望 404${looksLikeRoot ? "。返回内容与首页接近：SPA 回退把未知路径吞掉了" : "。可能是 rewrite 或自定义 404 用了 200"}`,
        { httpStatus: status, mode, looksLikeRoot }
      );
    } else {
      add("404", "fail", `GET ${notFoundPath} -> ${status}；${mode} 模式期望 404`, { httpStatus: status, mode });
    }
  }

  // ---------------------------------------------------------------- HTML 内容
  if (html) {
    // 用同一个 HTML tokenizer 提取真实元素和文本：注释、RAWTEXT（script/style/
    // xmp/iframe/noembed/noframes）与 template 内容里的伪标签都不会被当成真实元素。
    const parsed = parseHtml(html);
    // 相对 URL 的解析基准：有 <base href> 按 HTML 语义用它，否则就是最终页面 URL
    // （不再无条件补 "/"——`/sub` 页面里的 `app.js` 在浏览器里解析为 `/app.js`）。
    const documentBase = effectiveBaseUrl(parsed.elements, pageUrl);

    const titleEl = parsed.elements.find((el) => el.name === "title");
    const title = titleEl?.content?.trim().replace(/\s+/g, " ").slice(0, 120) || null;
    add("title", title ? "pass" : "warn", title || "没有 <title>");

    // 只统计 DOM 中真实存在、且 rel token 含 canonical 的 <link> 元素。
    const canonElements = parsed.elements.filter((el) => el.name === "link" && relTokens(el).includes("canonical"));
    const canonTags = canonElements.map((el) => el.raw);
    if (canonTags.length === 0) {
      add("canonical", "skip", "没有 canonical 标签");
    } else if (canonTags.length > 1) {
      add("canonical", "fail", `发现 ${canonTags.length} 个 canonical 标签；浏览器和爬虫只认第一个，通常意味着模板重复输出`, { count: canonTags.length, tags: canonTags.slice(0, 3) });
    } else {
      const canonEl = canonElements[0];
      const tag = canonTags[0];
      const snippet = tag.length > 160 ? `${tag.slice(0, 157)}…` : tag;
      const attr = getAttribute(canonEl, "href");
      if (!attr.present) {
        // 缺 href 不是「空 URL」，更不能拿 base 顶替：它是无效的 canonical 声明。
        add("canonical", "fail", `canonical 标签缺少 href 属性：${snippet}；没有 href 不算指向自身，也没有可解析目标`,
          { href: null, hrefState: "missing", tag: snippet });
      } else if (!attr.value.trim()) {
        add("canonical", "fail", `canonical href 为空字符串：${snippet}；空值不会被解析成当前站点，也不算指向自身`,
          { href: attr.value, hrefState: "empty", tag: snippet });
      } else {
        const href = attr.value;
        let parsed = null;
        try { parsed = new URL(href, documentBase); } catch { parsed = null; }
        const norm = (p) => (p.replace(/\/index\.html$/i, "/").replace(/\/+$/, "") || "/");
        if (!parsed) {
          // 明确报告无法解析，绝不回退到 base 再判 self-canonical。
          add("canonical", "fail", `canonical href 无法解析：${href}；不回退到当前站点，也不判指向自身`,
            { href, hrefState: "invalid", tag: snippet });
        } else {
          const baseUrl = new URL(pageUrl);
          // 指向自身必须协议、主机、规范化路径三者都一致；只比 host + pathname 会把
          // https 站点上的 http canonical 误判成 self-canonical。
          const protocolOk = parsed.protocol === baseUrl.protocol;
          const hostOk = parsed.host === baseUrl.host;
          const pathOk = norm(parsed.pathname) === norm(baseUrl.pathname);
          const self = protocolOk && hostOk && pathOk;
          const protoNote = protocolOk ? "" : `协议不一致（canonical 为 ${parsed.protocol}，当前站点为 ${baseUrl.protocol}）；`;
          add(
            "canonical",
            self ? "pass" : "warn",
            self
              ? `canonical 指向自身（${parsed.pathname}）`
              : !hostOk
                ? protoNote + `canonical 指向其他主机：${parsed.origin}${parsed.pathname}；如果这是备用站且策略是「canonical 指主站」属预期，否则权重被指向外部`
                : !pathOk
                  ? protoNote + `canonical 指向另一个路径：${parsed.pathname}；确认这是有意为之（分页/聚合页）`
                  : `${protoNote}canonical 协议与当前站点不一致：${parsed.href}；主机和路径相同但协议不同，不算指向自身（当前站点 ${baseUrl.href}）`,
            { href, hrefState: "valid", sameProtocol: protocolOk, sameHost: hostOk, samePath: pathOk }
          );
        }
      }
    }

    // meta[name=robots] 也要来自真实元素：注释 / RAWTEXT 里的假 meta 不算。
    const robotsEl = parsed.elements.find((el) => {
      if (el.name !== "meta") return false;
      const nameAttr = getAttribute(el, "name");
      return nameAttr.present && String(nameAttr.value).trim().toLowerCase() === "robots";
    });
    const robots = robotsEl ? robotsEl.raw : null;
    add("meta-robots", robots ? "pass" : "skip", robots ? robots.slice(0, 160) : "没有 meta robots");

    // SSR 的关键差异：HTML 里应当已经有服务端渲染的内容，而不是空壳 + 客户端补。
    if (mode === "ssr") {
      // 可见文本来自 tokenizer：注释、script/style 等 RAWTEXT 内容已剔除。
      const text = parsed.text.replace(/\s+/g, " ").trim();
      add(
        "ssr-html",
        text.length >= 200 ? "pass" : "warn",
        `服务端输出的可见文本 ${text.length} 字符${text.length < 200 ? "；可能只是空壳，真实内容主要靠客户端渲染" : ""}`,
        { textLength: text.length }
      );
      // 用最终响应测 TTFB；同源重定向时第一跳只是 3xx，不代表首页耗时。
      const ms = root.hops.at(-1)?.ms;
      if (typeof ms === "number") {
        add("ttfb", ms < 2000 ? "pass" : "warn", `首页 TTFB ${ms}ms（单次采样，可能含冷启动；不是性能结论）`, { ms });
      }
    }

    // ---------------------------------------------------------------- 同源资源
    // 与浏览器语义一致：相对地址按文档 URL（或 <base href>）解析，而不是强制站点根。
    const assetBase = documentBase;
    const { unique: allUnique, ignored } = collectAssetRefs(parsed.elements, assetBase, new URL(pageUrl).origin);
    const unique = allUnique.slice(0, assetsLimit);
    const broken = [];
    const warnings = [];
    const probed = [];
    for (const ref of unique) {
      const a = await probeAsset(ref.abs);
      // 报告保留原始地址、完整重定向链和最终状态，便于事后核对。
      probed.push({
        url: ref.url, method: a.method, status: a.finalStatus, fallback: a.fallback,
        redirected: a.redirected, finalUrl: a.finalUrl, finalStatus: a.finalStatus,
        crossHost: a.crossHost, redirectTarget: a.redirectTarget, limitReached: a.limitReached,
        chain: a.chainHops, level: a.level, reason: a.reason,
      });
      // probed / broken / warnings / redirects 用同一组字段，跨源重定向不会在汇总里丢掉。
      const entry = {
        url: ref.url, reason: a.reason, finalUrl: a.finalUrl, finalStatus: a.finalStatus,
        redirected: a.redirected, crossHost: a.crossHost, level: a.level,
        redirectTarget: a.redirectTarget, limitReached: a.limitReached, chain: a.chainHops,
      };
      if (a.level === "fail") broken.push({ ...entry, status: a.finalStatus ?? a.reason, method: a.method });
      else if (a.level === "warn") warnings.push(entry);
    }
    const fallbackCount = probed.filter((p) => p.fallback).length;
    const redirects = probed.filter((p) => p.redirected).map((p) => ({
      url: p.url, finalUrl: p.finalUrl, finalStatus: p.finalStatus,
      crossHost: p.crossHost, level: p.level, reason: p.reason,
      redirectTarget: p.redirectTarget, limitReached: p.limitReached, chain: p.chain,
    }));
    const suffix = allUnique.length > unique.length ? `（只检查前 ${unique.length} 个，共 ${allUnique.length} 个；不是全站爬取）` : `（共 ${allUnique.length} 个，覆盖首页引用）`;
    const headNote = fallbackCount ? `；其中 ${fallbackCount} 个 HEAD 不可用，改用 GET` : "";
    const ignoredNote = ignored.length ? `；另有 ${ignored.length} 个跨源/畸形引用按策略未请求` : "";
    const crossRedirects = redirects.filter((r) => r.crossHost).length;
    const redirectNote = redirects.length
      ? `；${redirects.length} 个发生重定向${crossRedirects ? `（其中 ${crossRedirects} 个跨主机／跨源，目标未验证）` : ""}；见 chain / finalUrl / finalStatus`
      : "";
    add(
      "assets",
      broken.length ? "fail" : warnings.length ? "warn" : "pass",
      broken.length
        ? `${broken.length}/${unique.length} 个资源失败${suffix}：${broken.slice(0, 5).map((b) => `${b.url}（${b.reason}）`).join("、")}${redirectNote}${ignoredNote}`
        : warnings.length
          ? `${warnings.length}/${unique.length} 个资源需人工确认${suffix}：${warnings.slice(0, 5).map((w) => `${w.url}（${w.reason}）`).join("、")}${redirectNote}${ignoredNote}`
          : `${unique.length} 个同源资源正常${suffix}${headNote}${redirectNote}${ignoredNote}`,
      { broken, warnings, redirects, ignored, checked: unique.length, total: allUnique.length, limited: allUnique.length > unique.length, probed }
    );
    if (distRoot) await checkArtifactIdentity(allUnique);
  } else {
    add("html", "warn", "没有拿到首页 HTML；跳过标题、canonical、资源检查");
    if (distRoot) add("artifact", "warn", "没有首页 HTML，无法进行产物同一性比对", { dist: distRoot, total: 0, compared: 0, mismatched: 0, missingLocal: [], unfetched: [], matched: [] });
  }
}

// ---------------------------------------------------------------- API（可选）
const expected = expectJson ? parseExpectedJson(expectJson) : null;
if (apiPaths.length) {
  for (const p of apiPaths) {
    const u = resolve(p);
    const started = Date.now();
    const r = await req(u, { method: "GET", headers: { "user-agent": UA } });
    if (!r.res) {
      const retryNote = r.attempts > 1 ? `（已重试 ${r.attempts - 1} 次）` : "";
      add("api", "fail", `GET ${p} 请求失败：${r.error}${retryNote}`, { path: p, expectedFound: expected ? false : null, attempts: r.attempts, errorKind: r.errorKind });
      continue;
    }
    const status = r.res.status;
    const ct = r.res.headers.get("content-type") || "";
    const mediaType = ct.split(";", 1)[0].trim();
    const isJson = /^application\/(?:[\w.+-]+\+)?json$/i.test(mediaType);
    const reasons = [];
    if (!(status >= 200 && status < 300)) reasons.push(`状态码 ${status} 不是 2xx`);
    if (!isJson) reasons.push(`Content-Type 不是 JSON（${ct || "无"}）`);

    let comparison = null;
    let expectedFound = expected ? false : null;
    let expectedJsonError = null;
    if (expected && !expected.ok) {
      expectedJsonError = expected.error;
      reasons.push(expected.error);
    }
    if (isJson) {
      // 即使没有业务断言，也必须验证正文。避免把响应内容拼入解析错误。
      let actual;
      try {
        actual = JSON.parse(await r.res.text());
      } catch {
        reasons.push("响应体不是合法 JSON（读取失败、空正文或格式错误）");
      }
      if (actual !== undefined && expected?.ok) {
        comparison = compareJson(expected.value, actual);
        expectedFound = comparison.match;
        if (!comparison.match) reasons.push(`期望 JSON 不匹配：${comparison.reason}`);
      }
    } else {
      await r.res.body?.cancel().catch(() => {});
    }
    add(
      "api",
      reasons.length ? "fail" : "pass",
      `GET ${p} -> ${status}${isJson ? " JSON" : ` ${ct || "(无 content-type)"}`}`
        + (comparison?.match ? "，期望 JSON 子集匹配" : "")
        + (reasons.length ? `；${reasons.join("；")}` : "")
        + `（${Date.now() - started}ms）`,
      { path: p, httpStatus: status, isJson, expectedFound, expectedJsonError, jsonComparison: comparison }
    );
  }
} else if (expectJson) {
  add("api", "warn", "--expect-json 需要配合 --api 使用", { expectedFound: null });
}

// ---------------------------------------------------------------- 响应头
// 只有拿到最终 2xx 的首页响应时才检查响应头：3xx/304 的响应头不能代表页面。
const headers = root?.status === 200 ? root.res?.headers : null;
if (headers) {
  const server = headers.get("server");
  add("server", server ? "pass" : "skip", server || "没有 Server 头");
  add("x-robots-tag", headers.get("x-robots-tag") ? "pass" : "skip", headers.get("x-robots-tag") || "无");
  add("cache-control", headers.get("cache-control") ? "pass" : "warn", headers.get("cache-control") || "缺失");
  const security = ["strict-transport-security", "x-content-type-options", "referrer-policy", "x-frame-options", "content-security-policy"]
    .filter((h) => headers.get(h));
  add("security-headers", security.length >= 2 ? "pass" : "warn", security.length ? security.join("、") : "没有常见安全头（HSTS/XCTO/Referrer-Policy/XFO/CSP）");
}

// /index.html 是否收敛到 /
if (!apiOnly) {
  const target = resolve("index.html");
  const r = await probe(target);
  if (r.res) {
    const status = r.res.status;
    const statusClass = classifyStatus(status);
    const loc = r.res.headers.get("location");
    const locNote = loc ? ` -> ${loc}` : "";
    // 只有「常见重定向状态 + 可解析 Location」才算发生了有效重定向；
    // 304 与少见 3xx 既不跟随，也不能判 pass。
    if (statusClass === "redirect") {
      const c = classifyRedirect(target, loc, new URL(pageUrl).origin);
      // HTTP 状态码放 httpStatus：add() 的 status 是检查结论（pass/warn/fail），
      // 同名的附加字段会被覆盖，root / backup 也用 httpStatus。
      const baseExtra = { httpStatus: status, statusClass, location: loc, redirect: false, redirectKind: c.kind, next: c.next || null };
      if (c.kind === "invalid-location") {
        add("index-redirect", "warn",
          `${r.method} /index.html -> ${status}${locNote}，但 Location 缺失或无法解析：${c.reason}；不能确认收敛到 /`,
          { ...baseExtra, convergesToRoot: false });
      } else if (c.kind !== "same-origin") {
        // 跨源 / 非 HTTP(S) 目标按策略不请求，也不能把「有重定向」当成收敛到 /。
        add("index-redirect", "warn",
          `${r.method} /index.html -> ${status}${locNote}；目标不是同源 HTTP(S)（${c.kind}），按策略不请求，也不能证明收敛到 /：${c.reason}`,
          { ...baseExtra, convergesToRoot: false });
      } else {
        // 只有同源且重定向目标就是站点根时才算收敛；指向别处的 3xx 不能判 pass。
        const normPath = (p) => (p.replace(/\/index\.html$/i, "/").replace(/\/+$/, "") || "/");
        const rootPath = normPath(new URL(siteBase).pathname);
        const targetPath = normPath(new URL(c.next).pathname);
        const convergesToRoot = targetPath === rootPath;
        const rootLabel = rootPath === "/" ? "/" : `${rootPath}/`;
        add("index-redirect", convergesToRoot ? "pass" : "warn",
          convergesToRoot
            ? `${r.method} /index.html -> ${status}${locNote}（同源，收敛到站点根 ${rootLabel}）`
            : `${r.method} /index.html -> ${status}${locNote}；重定向目标不是站点根 ${rootLabel}，确认这是有意为之`,
          { ...baseExtra, redirect: convergesToRoot, targetPath, convergesToRoot });
      }
    } else if (statusClass === "not-modified") {
      add("index-redirect", "warn",
        `${r.method} /index.html -> 304 Not Modified，不是重定向；脚本未发送条件请求，不能确认收敛到 /`,
        { httpStatus: status, statusClass, location: loc, redirect: false });
    } else if (statusClass === "unexpected-3xx") {
      add("index-redirect", "warn",
        `${r.method} /index.html -> ${status}（3xx 但不是可跟随的重定向），不能确认收敛到 /`,
        { httpStatus: status, statusClass, location: loc, redirect: false });
    } else {
      // 非 3xx：4xx 只告警（可能是 403/404 的有意行为），5xx 是服务器故障，判失败。
      add("index-redirect", status >= 500 ? "fail" : "warn",
        `${r.method} /index.html -> ${status}${locNote}${status >= 500 ? "；服务器错误，不能确认收敛到 /" : "；没有重定向到 /（确认这是有意为之）"}`,
        { httpStatus: status, statusClass, location: loc, redirect: false });
    }
  } else {
    // 网络失败不能静默跳过：否则 JSON 里没有 index-redirect，看起来像没这项检查。
    const retryNote = r.attempts > 1 ? `（已重试 ${r.attempts - 1} 次）` : "";
    add("index-redirect", "warn", `检查 /index.html 失败：${r.error}${retryNote}；无法确认收敛到 /`, { httpStatus: null, statusClass: null, redirect: false, attempts: r.attempts, errorKind: r.errorKind });
  }
}

// ---------------------------------------------------------------- CORS（可选）
if (origin) {
  // 纯 API 默认查首个接口，网页模式默认查首页；API 在别的子域时用 --cors-url 指到真正的接口。
  // 默认目标必须基于最终站点根（resolve("")），否则根 301→/en/ 后会去测旧路径。
  const corsUrl = resolve(corsPath);
  const r = await req(corsUrl, { method: "GET", headers: { "user-agent": UA, origin } });
  if (!r.res) {
    const retryNote = r.attempts > 1 ? `（已重试 ${r.attempts - 1} 次）` : "";
    add("cors", "warn", `CORS 检查失败：${r.error}${retryNote}`, { url: corsUrl, attempts: r.attempts, errorKind: r.errorKind });
  } else {
    const acao = r.res.headers.get("access-control-allow-origin");
    const acac = r.res.headers.get("access-control-allow-credentials");
    const vary = r.res.headers.get("vary") || "";
    const multiple = Boolean(acao && acao.includes(","));
    // 凭据模式只由 --cors-credentials 声明（脚本本身不发 Cookie / Authorization）。
    // 响应里的 ACAC: true 是服务器声明，不能反推「请求带凭据」，因此
    // 无凭据 + ACAO=* + ACAC=true 仍然允许；反过来，声明带凭据时
    // 既要求 ACAO 精确匹配 Origin，也要求 ACAC: true。
    const wildcardRejected = acao === "*" && corsCredentials;
    const matches = acao === origin || (acao === "*" && !corsCredentials);
    const credentialsHeaderOk = !corsCredentials || String(acac || "").trim().toLowerCase() === "true";
    const httpStatus = r.res.status;
    const statusClass = classifyStatus(httpStatus);
    const issues = [];
    if (!(httpStatus >= 200 && httpStatus < 300)) {
      issues.push(statusClass === "redirect"
        ? `CORS URL 返回 ${httpStatus} 重定向，未跟随；浏览器会跟随，最终响应未被验证`
        : `CORS URL 返回 ${httpStatus}，不是 2xx；错误响应不能作为 CORS 通过证据`);
    }
    if (multiple) issues.push(`多个 Access-Control-Allow-Origin 值：${acao}`);
    if (wildcardRejected) issues.push("ACAO=* 不能用于带凭据请求（--cors-credentials 声明的预期模式），必须精确匹配 Origin");
    else if (acao && !matches) issues.push(`ACAO=${acao} 与请求的 Origin（${origin}）不匹配，浏览器会拒绝`);
    if (acao && !credentialsHeaderOk) issues.push(`带凭据请求需要 Access-Control-Allow-Credentials: true，实际 ${acac || "无"}`);
    const okDetail = `GET ${new URL(corsUrl).pathname} → ${httpStatus}，ACAO=${acao || "无"}${acac ? `，ACAC=${acac}` : ""}${vary.includes("Origin") ? "，Vary: Origin" : ""}`
      + (corsCredentials ? "；按 --cors-credentials 声明的带凭据模式判定" : "；按无凭据模式判定（ACAC 响应头不改变请求模式）");
    add(
      "cors",
      issues.length ? "fail" : acao ? "pass" : "warn",
      issues.length ? issues.join("；") : acao ? okDetail : "缺少 Access-Control-Allow-Origin；CORS 未验证",
      {
        url: corsUrl, httpStatus, statusClass, acao, acac, vary, origin, credentials: corsCredentials,
        credentialsMode: corsCredentials ? "declared-with-credentials" : "declared-no-credentials",
        credentialsDeclaredByUser: true,
      }
    );
    if (acao && !vary.toLowerCase().includes("origin")) {
      add("cors-vary", "warn", "缺少 Vary: Origin；CDN 可能把给 A 站的响应缓存给 B 站");
    }
    // 未显式提供实际方法/请求头时，不发送 Access-Control-Request-Method/Headers：
    // 浏览器预检一定带这两个头，凭空用默认值探针会把服务器对其它请求的反应当成结论。
    const asserted = Boolean(corsMethod || corsHeadersArg || corsCredentials);
    const statusAsserted = Boolean(corsMethod || corsHeadersArg);
    const preHeaders = { "user-agent": UA, origin };
    if (corsMethod) preHeaders["access-control-request-method"] = corsMethod;
    if (corsHeadersArg) preHeaders["access-control-request-headers"] = corsHeadersArg;
    const pre = await req(corsUrl, { method: "OPTIONS", headers: preHeaders });
    const notChecked = [];
    if (!corsMethod) notChecked.push("Allow-Methods（未提供 --cors-method，未发送 Access-Control-Request-Method，不推断）");
    if (!corsHeadersArg) notChecked.push("Allow-Headers（未提供 --cors-headers，未发送 Access-Control-Request-Headers，不推断）");
    if (!corsCredentials) notChecked.push("Allow-Credentials（未提供 --cors-credentials，未假设使用 Cookie/凭据）");

    if (!pre.res) {
      add("cors-preflight", "warn", `预检请求失败：${pre.error}`, {
        url: corsUrl, origin, requestMethod: corsMethod, requestHeaders: corsHeadersArg,
        credentials: corsCredentials, probeMethod: corsMethod, probeHeaders: corsHeadersArg, notChecked, issues: [pre.error],
      });
    } else {
      const preAcao = pre.res.headers.get("access-control-allow-origin");
      const allowMethods = pre.res.headers.get("access-control-allow-methods") || "";
      const allowHeaders = pre.res.headers.get("access-control-allow-headers") || "";
      const allowCred = pre.res.headers.get("access-control-allow-credentials");
      const issues = [];
      const checked = ["ACAO"];

      // ACAO：始终检查，不依赖额外输入。
      if (!preAcao) issues.push("缺少 Access-Control-Allow-Origin");
      else if (preAcao.includes(",")) issues.push(`ACAO 有多个值：${preAcao}`);
      else if (preAcao !== "*" && preAcao !== origin) issues.push(`ACAO=${preAcao} 与请求 Origin（${origin}）不匹配`);

      // 2xx 是必要条件，不是充分条件；只有提供了实际方法/请求头时才把状态当断言。
      const statusOk = pre.res.status >= 200 && pre.res.status < 300;
      if (statusOk) {
        if (statusAsserted) checked.push("HTTP 状态");
      } else if (statusAsserted) {
        issues.push(`OPTIONS 返回 ${pre.res.status}，不是 2xx`);
      }

      if (corsMethod) {
        checked.push("Allow-Methods");
        const r = allowMethodCheck(allowMethods, corsMethod, corsCredentials);
        if (!r.ok) {
          // 缺头本身不必然失败：GET/HEAD/POST 是 CORS-safelisted，无需列在 Allow-Methods。
          if (!allowMethods) issues.push("缺少 Access-Control-Allow-Methods");
          issues.push(r.reason);
        }
      }
      if (corsHeadersArg) {
        checked.push("Allow-Headers");
        for (const h of splitTokens(corsHeadersArg)) {
          const r = allowHeaderCheck(allowHeaders, h, corsCredentials);
          if (!r.ok) {
            if (!allowHeaders) { issues.push("缺少 Access-Control-Allow-Headers"); break; }
            issues.push(r.reason);
          }
        }
      }
      if (corsCredentials) {
        checked.push("Allow-Credentials");
        if (preAcao === "*") issues.push("带凭据时 ACAO 不能是 *，必须精确匹配 Origin");
        if (String(allowCred || "").toLowerCase() !== "true") issues.push(`带凭据需要 Access-Control-Allow-Credentials: true，实际 ${allowCred || "无"}`);
      }

      // 没有显式方法/请求头断言时绝不给 pass：只检查 ACAO/ACAC 不足以判定浏览器预检。
      const preStatus = issues.length ? "fail" : (statusAsserted && statusOk ? "pass" : "warn");
      let detail = `OPTIONS -> ${pre.res.status}；ACAO=${preAcao || "无"}；Allow-Methods=${allowMethods || "无"}；Allow-Headers=${allowHeaders || "无"}${allowCred ? `；ACAC=${allowCred}` : ""}`;
      if (issues.length) detail += `；失败：${issues.join("；")}`;
      else if (asserted && statusOk) detail += `；已提供的断言全部通过（${checked.join("、")}）`;
      else if (!statusOk) detail += `；OPTIONS 未返回 2xx，且未提供实际方法/请求头，不能据此判断浏览器预检`;
      else detail += `；ACAO 通过，但未提供实际方法/请求头/凭据，不能判定预检通过`;
      if (notChecked.length) detail += `；未执行：${notChecked.join("；")}`;
      add("cors-preflight", preStatus, detail, {
        url: corsUrl, origin, asserted,
        httpStatus: pre.res.status, acao: preAcao, methods: allowMethods, headers: allowHeaders,
        allowCredentials: allowCred, requestMethod: corsMethod, requestHeaders: corsHeadersArg,
        credentials: corsCredentials, probeMethod: corsMethod, probeHeaders: corsHeadersArg,
        checked, notChecked, issues,
      });
    }
  }
}

// ---------------------------------------------------------------- 备用站独立性（GitHub Pages）
if (backup) {
  const b = await chain(backup);
  // 只解析 hops 里的 Location 判断是否指向主站，不需要请求主站；
  // 跨源目标按策略一律不跟随，避免为「识别」而访问不受信任的地址。
  const mainHost = new URL(pageUrl).host;
  const mainOrigin = new URL(pageUrl).origin;
  let backupOrigin = null;
  try { backupOrigin = new URL(backup).origin; } catch { /* CLI 已校验 */ }
  const sameOriginBackup = backupOrigin === mainOrigin;
  const redirectedToMain = b.hops.some((h) => h.location && (() => {
    try { return new URL(h.location, h.url).host === mainHost; } catch { return false; }
  })());
  const bExtra = {
    hops: b.hops, redirectOutcome: b.stopped, redirectTarget: b.redirectTarget,
    httpStatus: b.status, statusClass: b.status == null ? null : classifyStatus(b.status),
    attempts: b.attempts || null, errorKind: b.errorKind || null,
  };
  if (sameOriginBackup) {
    // 备用站和主站同源，主站挂掉时它也会挂，不构成独立备用入口。
    add("backup", "fail", `备用站与主站同源（${backupOrigin}），不是独立备用入口`, bExtra);
  } else if (b.error) {
    const retryNote = b.attempts > 1 ? `（已重试 ${b.attempts - 1} 次）` : "";
    add("backup", "fail", `备用站请求失败：${b.error}${retryNote}`, bExtra);
  }
  else if (redirectedToMain) add("backup", "fail", "备用站跳转到主站，不是独立备用入口（只解析 Location 判断，未请求主站）", bExtra);
  else if (b.stopped === "not-modified" || b.stopped === "unexpected-3xx") {
    // 与主站共用状态分类：这两种 3xx 不是重定向，不能写成「重定向未完成验证」。
    add("backup", "fail", `备用站返回 ${b.status}，不是可验证的响应：${b.stopReason}`, bExtra);
  } else if (b.stopped) add("backup", "fail", `备用站重定向未完成验证：${b.stopReason}（目标未请求）`, bExtra);
  else {
    const server = b.res.headers.get("server") || "";
    if (b.status !== 200) add("backup", "fail", `备用站 -> ${b.status}${b.hops.at(-1)?.location ? `（${b.hops.at(-1).location}）` : ""}`, bExtra);
    else if (/cloudflare/i.test(server)) add("backup", "warn", `备用站由 Cloudflare 提供（${server}），可能扛不住 Cloudflare 故障`, bExtra);
    else add("backup", "pass", `备用站 200，Server: ${server || "未知"}`, bExtra);
  }
}

// ---------------------------------------------------------------- SEO 决策提示
// canonical / meta robots / X-Robots-Tag 三者都没有时，不把它们说成“检查通过”，
// 但公开站点（尤其同时保留 GitHub Pages 备用站）需要知道存在重复内容/索引策略空白。
if (html) {
  const canonicalCheck = checks.find((c) => c.id === "canonical");
  const metaRobotsCheck = checks.find((c) => c.id === "meta-robots");
  const xRobotsCheck = checks.find((c) => c.id === "x-robots-tag");
  if (canonicalCheck?.status === "skip" && metaRobotsCheck?.status === "skip" && xRobotsCheck?.status === "skip") {
    add(
      "seo",
      "warn",
      "首页没有 canonical、meta robots 或 X-Robots-Tag；索引策略未声明"
        + (backup ? "，且同时提供了 --backup 备用站：两个公开地址内容重复时，建议明确 self-canonical 或给备用站 noindex" : "；对外站点建议明确 self-canonical 或 noindex，内网/测试站可忽略"),
      { backupProvided: Boolean(backup), note: "不影响退出码；这是策略提醒，不是 HTTP 错误" }
    );
  }
}

const summary = {
  pass: checks.filter((c) => c.status === "pass").length,
  warn: checks.filter((c) => c.status === "warn").length,
  fail: checks.filter((c) => c.status === "fail").length,
  skip: checks.filter((c) => c.status === "skip").length,
};
const result = {
  schemaVersion: 2, url: base, mode, backup, origin,
  corsUrl: origin ? resolve(corsPath) : null,
  corsOptions: origin ? { method: corsMethod, headers: corsHeadersArg, credentials: corsCredentials } : null,
  api: apiPaths.length ? apiPaths : null,
  dist: distRoot,
  expectJson,
  expectJsonMode: expectJson ? "json-subset" : null,
  retry: { maxRetries: retries, mode: "transient-network-only", backoffMs: RETRY_BACKOFF_MS },
  checkedAt: new Date().toISOString(), summary, checks,
};

if (json) console.log(JSON.stringify(result, null, 2));
else {
  for (const c of checks) {
    const mark = { pass: "通过", warn: "警告", fail: "失败", skip: "跳过" }[c.status] || c.status;
    console.log(`[${mark}] ${c.id}: ${c.detail}`);
  }
  console.log(`\n模式=${mode}，通过=${summary.pass} 警告=${summary.warn} 失败=${summary.fail} 跳过=${summary.skip}`);
}
process.exitCode = summary.fail ? 1 : 0;
