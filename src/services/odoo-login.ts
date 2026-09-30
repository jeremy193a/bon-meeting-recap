import crypto from "node:crypto";
import { config } from "../config.js";
import type { OdooUser } from "../types.js";
import { authenticateOdooUser } from "./odoo.js";

/**
 * Odoo web login flow (the same one the Odoo login page uses), so accounts with
 * two-factor authentication can sign in with password + 6-digit code.
 * Plain RPC `common.authenticate` only accepts API keys for 2FA accounts.
 */

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;
const FALLBACK_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";

type CookieJar = Map<string, string>;

interface TotpChallenge {
  login: string;
  jar: CookieJar;
  csrfToken: string;
  userAgent: string;
  attempts: number;
  expiresAt: number;
}

export type OdooLoginResult =
  | { status: "ok"; user: OdooUser; trustedDeviceKey?: string }
  | { status: "mfa"; challengeId: string }
  | { status: "invalid"; message?: string }
  | { status: "expired" }
  | { status: "error"; message: string };

const challenges = new Map<string, TotpChallenge>();

function pruneChallenges() {
  const now = Date.now();
  for (const [id, challenge] of challenges) {
    if (challenge.expiresAt < now) challenges.delete(id);
  }
}

async function odooFetch(
  path: string,
  jar: CookieJar,
  userAgent: string,
  init: { method?: string; json?: unknown; form?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { "User-Agent": userAgent };
  let body: string | undefined;
  if (init.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.json);
  } else if (init.form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(init.form).toString();
  }
  if (jar.size > 0) {
    headers.Cookie = [...jar]
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }

  const res = await fetch(`${config.odooBaseUrl}${path}`, {
    method: init.method ?? (body ? "POST" : "GET"),
    headers,
    body,
    redirect: "manual",
  });

  for (const raw of res.headers.getSetCookie()) {
    const pair = raw.split(";")[0] ?? "";
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (value && !/max-age=0\b/i.test(raw)) jar.set(name, value);
    else jar.delete(name);
  }
  return res;
}

function jsonRpc(params: Record<string, unknown>) {
  return { jsonrpc: "2.0", method: "call", params, id: Date.now() };
}

function extractCsrfToken(html: string): string | null {
  return html.match(/name="csrf_token"\s+value="([^"]+)"/)?.[1] ?? null;
}

interface SessionInfo {
  uid?: number | null;
  name?: string;
  username?: string;
  user_companies?: {
    current_company?: number;
    allowed_companies?: Record<string, { id: number; name: string }>;
  };
}

function toOdooUser(info: SessionInfo, login: string): OdooUser {
  const companyId = info.user_companies?.current_company;
  const companyName = companyId
    ? info.user_companies?.allowed_companies?.[companyId]?.name
    : undefined;
  const userLogin = (info.username || login).trim();
  return {
    id: info.uid as number,
    name: info.name || userLogin,
    login: userLogin,
    email: userLogin,
    companyId,
    companyName,
  };
}

/** Reads the finalized session, then logs it out so no Odoo web session is left open. */
async function finishSession(
  jar: CookieJar,
  userAgent: string,
  login: string,
): Promise<OdooLoginResult> {
  const res = await odooFetch("/web/session/get_session_info", jar, userAgent, {
    json: jsonRpc({}),
  });
  const data = (await res.json()) as { result?: SessionInfo };
  const info = data.result;
  await odooFetch("/web/session/destroy", jar, userAgent, {
    json: jsonRpc({}),
  }).catch(() => undefined);

  if (!info || typeof info.uid !== "number") {
    return {
      status: "error",
      message: "Odoo không trả về thông tin phiên đăng nhập.",
    };
  }
  return {
    status: "ok",
    user: toOdooUser(info, login),
    trustedDeviceKey: jar.get("td_id"),
  };
}

/**
 * Step 1: email + password. Returns `mfa` with a challenge id when Odoo asks for a 2FA code.
 */
export async function startOdooLogin(
  login: string,
  password: string,
  userAgent = FALLBACK_USER_AGENT,
  trustedDeviceKey?: string,
): Promise<OdooLoginResult> {
  pruneChallenges();
  const jar: CookieJar = new Map();
  if (trustedDeviceKey) jar.set("td_id", trustedDeviceKey);

  try {
    const res = await odooFetch("/web/session/authenticate", jar, userAgent, {
      json: jsonRpc({
        db: config.odooDb,
        login: login.trim(),
        password: password.trim(),
      }),
    });
    if (!res.ok) {
      console.warn(
        `[OdooLogin] /web/session/authenticate HTTP ${res.status} for ${login.trim()}`,
      );
      return {
        status: "error",
        message: `Odoo đang tạm từ chối kết nối (HTTP ${res.status}). Vui lòng thử lại sau ít phút.`,
      };
    }

    const data = (await res.json()) as {
      result?: SessionInfo;
      error?: { data?: { name?: string; message?: string } };
    };

    if (data.error) {
      const name = data.error.data?.name ?? "";
      const message = data.error.data?.message ?? "";
      if (!name.endsWith("AccessDenied")) {
        console.warn(
          "[OdooLogin] Odoo returned error:",
          JSON.stringify(data.error).slice(0, 300),
        );
        return {
          status: "error",
          message: "Odoo báo lỗi khi xác thực. Vui lòng thử lại sau.",
        };
      }
      // Not a valid password; it may still be an API key, which only RPC accepts.
      const apiKeyUser = await authenticateOdooUser(login, password);
      if (apiKeyUser) return { status: "ok", user: apiKeyUser };
      const isGeneric = !message || message === "Access Denied";
      return { status: "invalid", message: isGeneric ? undefined : message };
    }

    const info = data.result;
    if (info && typeof info.uid === "number") {
      await odooFetch("/web/session/destroy", jar, userAgent, {
        json: jsonRpc({}),
      }).catch(() => undefined);
      return { status: "ok", user: toOdooUser(info, login) };
    }

    // Password accepted, Odoo now waits for the second factor.
    const totpRes = await odooFetch("/web/login/totp", jar, userAgent);
    if (totpRes.status >= 300 && totpRes.status < 400) {
      // Trusted device cookie accepted: Odoo finalized the session without a code.
      return finishSession(jar, userAgent, login);
    }

    const html = await totpRes.text();
    const csrfToken = extractCsrfToken(html);
    if (!csrfToken || !html.includes("totp_token")) {
      console.warn(
        `[OdooLogin] Unexpected 2FA page for ${login.trim()} (HTTP ${totpRes.status})`,
      );
      return {
        status: "error",
        message: "Không mở được bước xác thực 2 lớp của Odoo.",
      };
    }

    const challengeId = crypto.randomUUID();
    challenges.set(challengeId, {
      login: login.trim(),
      jar,
      csrfToken,
      userAgent,
      attempts: 0,
      expiresAt: Date.now() + CHALLENGE_TTL_MS,
    });
    console.log(`[OdooLogin] 2FA code required for ${login.trim()}`);
    return { status: "mfa", challengeId };
  } catch (err) {
    console.error("[OdooLogin] Connection error:", err);
    return {
      status: "error",
      message: "Không thể kết nối đến máy chủ Odoo để xác thực.",
    };
  }
}

/**
 * Step 2: 6-digit code from the authenticator app (or the code Odoo emailed).
 */
export async function completeOdooTotp(
  challengeId: string,
  code: string,
  rememberDevice: boolean,
): Promise<OdooLoginResult> {
  pruneChallenges();
  const challenge = challenges.get(challengeId);
  if (!challenge) return { status: "expired" };

  try {
    const res = await odooFetch(
      "/web/login/totp",
      challenge.jar,
      challenge.userAgent,
      {
        form: {
          csrf_token: challenge.csrfToken,
          totp_token: code.replace(/\s/g, ""),
          redirect: "",
          ...(rememberDevice ? { remember: "1" } : {}),
        },
      },
    );

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location") ?? "";
      challenges.delete(challengeId);
      if (/\/web\/login(\?|$)/.test(location)) return { status: "expired" };
      console.log(`[OdooLogin] 2FA verified for ${challenge.login}`);
      return finishSession(challenge.jar, challenge.userAgent, challenge.login);
    }

    const html = await res.text();
    challenge.csrfToken = extractCsrfToken(html) ?? challenge.csrfToken;
    challenge.attempts += 1;
    if (challenge.attempts >= MAX_CODE_ATTEMPTS) {
      challenges.delete(challengeId);
      return { status: "expired" };
    }
    return {
      status: "invalid",
      message: `Mã xác thực không đúng. Còn ${MAX_CODE_ATTEMPTS - challenge.attempts} lần thử.`,
    };
  } catch (err) {
    console.error("[OdooLogin] 2FA connection error:", err);
    return {
      status: "error",
      message: "Không thể kết nối đến máy chủ Odoo để xác thực.",
    };
  }
}

// Trusted-device key is a 2FA bypass for that login, so it is kept encrypted in the browser cookie.
const deviceCipherKey = crypto
  .createHash("sha256")
  .update(`${config.sessionSecret}:odoo-trusted-device`)
  .digest();

export function sealTrustedDevice(login: string, key: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deviceCipherKey, iv);
  const payload = Buffer.concat([
    cipher.update(JSON.stringify({ login, key }), "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), payload]).toString(
    "base64url",
  );
}

export function openTrustedDevice(
  sealed: string | undefined,
  login: string,
): string | undefined {
  if (!sealed) return undefined;
  try {
    const raw = Buffer.from(sealed, "base64url");
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      deviceCipherKey,
      raw.subarray(0, 12),
    );
    decipher.setAuthTag(raw.subarray(12, 28));
    const plain = Buffer.concat([
      decipher.update(raw.subarray(28)),
      decipher.final(),
    ]).toString("utf8");
    const data = JSON.parse(plain) as { login: string; key: string };
    return data.login.toLowerCase() === login.trim().toLowerCase()
      ? data.key
      : undefined;
  } catch {
    return undefined;
  }
}
