#!/usr/bin/env node
/**
 * cf-auth.mjs — Cloudflare CLI（`cf`）登录态判定的唯一权威实现。
 *
 * 与 wrangler-auth.mjs 的差别（2026-12-10 在 cf 1.0.0 上实测确认）：
 *   - `cf auth whoami` **默认就输出 JSON**，不需要 `--json`；字段为
 *     `authenticated` / `error` / `authSource` / `tokenValid` / `accounts[]` / `profile{}`。
 *   - **未登录时退出码仍是 0**。所以「退出码 0 = 已登录」在这里一定 fail-open，
 *     必须解析 `authenticated`。
 *   - 设置了无效的 `CLOUDFLARE_API_TOKEN` 时，cf 仍返回 `authenticated: true`，
 *     但 `accounts` 为空、`tokenValid` 为 null。这种情况不能判定为可部署。
 *   - `cf` 的凭据与 Wrangler **互相独立**：wrangler 登录过不代表 cf 能用，反之亦然。
 *
 * 状态语义与 wrangler-auth 保持一致：
 *   logged-in   有正向证据（已认证 + 至少一个可核对账号）
 *   logged-out  明确未登录
 *   error       命令执行失败（启动失败、超时等）
 *   unknown     有输出但不足以证明「能部署」（认证态与账号证据不一致）
 * 只有 logged-in 允许继续。纯函数：不执行命令、不读环境变量、不访问网络。
 */

import { extractAccountId } from "./wrangler-auth.mjs";

const firstLine = (s) => String(s ?? "").split(/\r?\n/).find((l) => l.trim())?.trim().slice(0, 200) || null;

/** 从可能带前缀/后缀的输出里截出第一个 JSON 对象；解析失败返回 null。 */
function pickJson(text) {
  const s = String(text ?? "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}

const accountIdOf = (a) => {
  const raw = String(a?.id ?? a?.account_id ?? "").trim().toLowerCase();
  return /^[0-9a-f]{32}$/.test(raw) ? raw : null;
};

/**
 * @param {{ok?: boolean, stdout?: string, stderr?: string, error?: string|null}} input
 * @returns {{state:"logged-in"|"logged-out"|"error"|"unknown", email:string|null,
 *            accountId:string|null, accountIds:string[], authSource:string|null,
 *            profile:string|null, reason:string}}
 */
export function classifyCfWhoami({ ok = false, stdout = "", stderr = "", error = null } = {}) {
  const text = [stdout, stderr].filter((s) => s && String(s).trim()).join("\n").trim();
  const base = { email: null, accountId: null, accountIds: [], authSource: null, profile: null };

  // 文本兜底也要能认出账号 ID（--json 不是必需，但输出形态变化时仍可用）。
  const textAccountId = extractAccountId(text);
  const textEmail = (text.match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i) || [])[0] || null;

  if (!ok) {
    if (/not logged in|not authenticated|no authentication token|please (?:run|set).*cf auth login/i.test(text)) {
      return { ...base, state: "logged-out", email: textEmail, reason: "cf 明确表示未登录" };
    }
    return {
      ...base,
      state: "error",
      email: textEmail,
      reason: `cf auth whoami 执行失败（${error || firstLine(stderr) || firstLine(stdout) || "未知错误"}）`,
    };
  }

  const parsed = pickJson(stdout) || pickJson(stderr);
  if (parsed && typeof parsed === "object" && typeof parsed.authenticated === "boolean") {
    const accounts = Array.isArray(parsed.accounts) ? parsed.accounts : [];
    const accountIds = [...new Set(accounts.map(accountIdOf).filter(Boolean))];
    const profile = typeof parsed.profile?.name === "string" ? parsed.profile.name : null;
    const authSource = typeof parsed.authSource === "string" && parsed.authSource.trim() ? parsed.authSource.trim() : null;
    const shared = { ...base, email: textEmail, accountIds, authSource, profile };

    if (parsed.authenticated === false) {
      return { ...shared, state: "logged-out", reason: `cf 未登录（${parsed.error || "authenticated=false"}）；执行 cf auth login` };
    }

    // tokenValid=false 优先于「有账号」判定：Token 已失效时，账号列表可能是缓存或残留。
    if (parsed.tokenValid === false) {
      return { ...shared, state: "unknown", reason: "cf 报告已认证，但 Token 校验未通过（tokenValid=false）；当前不能部署" };
    }

    if (accountIds.length === 1) {
      const id = accountIds[0];
      return {
        ...shared,
        state: "logged-in",
        accountId: id || textAccountId,
        reason: `已认证（${authSource || (profile ? `profile ${profile}` : "cf 本地凭据")}，Account ${id.slice(0, 6)}…）`,
      };
    }
    if (accountIds.length > 1) {
      // 多账号：cf 会要求显式选择账号，不能替用户挑一个。
      return {
        ...shared,
        state: "logged-in",
        reason: `已认证，但有 ${accountIds.length} 个账号；部署前需用 CLOUDFLARE_ACCOUNT_ID 或配置里的 accountId 指定，不能由探针替你选`,
      };
    }
    return {
      ...shared,
      state: "unknown",
      reason: "cf 报告 authenticated=true，但账号列表为空、Token 未校验；实测无效 CLOUDFLARE_API_TOKEN 也长这样，不能据此判定可部署",
    };
  }

  // 非 JSON 输出：只认明确的正/负证据，其余一律 unknown。
  if (/not logged in|not authenticated|no authentication token/i.test(text)) {
    return { ...base, state: "logged-out", email: textEmail, reason: "cf 明确表示未登录；执行 cf auth login" };
  }
  if (textAccountId) {
    return { ...base, state: "logged-in", email: textEmail, accountId: textAccountId, reason: `文本输出里找到 Account ${textAccountId.slice(0, 6)}…（未解析到 JSON）` };
  }
  return {
    ...base,
    state: "unknown",
    email: textEmail,
    reason: `cf auth whoami 退出码 0，但输出既不是可解析的 JSON，也没有可验证的账号证据（${firstLine(text) || "空输出"}）`,
  };
}
