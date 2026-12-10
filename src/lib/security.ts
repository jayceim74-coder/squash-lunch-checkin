import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "crypto";
import type { NextRequest } from "next/server";

// 사용자에게 그대로 보여줘도 되는 오류. 그 외 예외는 내부 오류로 취급해
// 상세 메시지를 노출하지 않는다.
export class UserError extends Error {
  constructor(
    message: string,
    public status: number = 400
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// 문자열 비교 / 토큰
// ---------------------------------------------------------------------------

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

// 길이와 내용에 따른 응답 시간 차이로 값을 추측하지 못하도록, 고정 길이
// 해시끼리 상수 시간 비교한다.
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

// 회원 본인 확인용 토큰. 원문은 브라우저에만 저장되고 서버는 해시만 보관한다.
export function generateOwnerToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashOwnerToken(token: string): string {
  return sha256(token).toString("hex");
}

// ---------------------------------------------------------------------------
// 관리자 세션 쿠키
// ---------------------------------------------------------------------------

export const ADMIN_COOKIE_NAME = "squash-admin";
export const ADMIN_SESSION_MAX_AGE_SEC = 60 * 60 * 24 * 7; // 7일

// 서명 키. 별도 비밀값이 없으면 관리자 암호에서 파생한다. 이 경우 암호를
// 바꾸면 기존 관리자 세션이 모두 무효화된다.
function sessionSecret(): string | null {
  const secret =
    process.env.ADMIN_SESSION_SECRET ?? process.env.ADMIN_PASSCODE ?? "";
  return secret ? `squash-admin-session:${secret}` : null;
}

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function checkAdminPasscode(passcode: unknown): boolean {
  const expected = process.env.ADMIN_PASSCODE;
  // 관리자 암호가 설정되어 있지 않으면 관리자 기능은 항상 거부한다.
  if (!expected) return false;
  return typeof passcode === "string" && safeEqual(passcode, expected);
}

export function createAdminSessionValue(): string | null {
  const secret = sessionSecret();
  if (!secret) return null;
  const exp = Math.floor(Date.now() / 1000) + ADMIN_SESSION_MAX_AGE_SEC;
  const payload = `admin.${exp}`;
  return `${payload}.${sign(payload, secret)}`;
}

export function isAdminRequest(request: NextRequest): boolean {
  const secret = sessionSecret();
  if (!secret || !process.env.ADMIN_PASSCODE) return false;
  const value = request.cookies.get(ADMIN_COOKIE_NAME)?.value;
  if (!value) return false;

  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "admin") return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < Date.now() / 1000) return false;

  const payload = `${parts[0]}.${parts[1]}`;
  return safeEqual(parts[2], sign(payload, secret));
}

export const adminCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "strict" as const,
  path: "/",
  maxAge: ADMIN_SESSION_MAX_AGE_SEC,
};

// ---------------------------------------------------------------------------
// 요청 출처 / 클라이언트 식별
// ---------------------------------------------------------------------------

// 다른 사이트에서 이 API로 요청을 보내게 만드는 공격(CSRF)을 막는다.
// 브라우저가 붙이는 Origin / Sec-Fetch-Site 헤더를 확인한다.
export function isSameOriginRequest(request: NextRequest): boolean {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }
  const origin = request.headers.get("origin");
  if (origin) {
    const host =
      request.headers.get("x-forwarded-host") ?? request.headers.get("host");
    try {
      if (!host || new URL(origin).host !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// Vercel은 x-real-ip / x-forwarded-for를 플랫폼이 직접 채운다.
export function getClientIp(request: NextRequest): string {
  const realIp = request.headers.get("x-real-ip");
  if (realIp) return realIp.trim();
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  return "unknown";
}

// ---------------------------------------------------------------------------
// 이름 검증
// ---------------------------------------------------------------------------

export const MAX_NAME_LENGTH = 20;
// 한글/영문 등 문자, 숫자, 공백과 일부 기호만 허용한다. ":"는 저장 키의
// 구분자라 금지하고, 제어문자·보이지 않는 문자도 막는다.
const NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._()\-]*$/u;

export function normalizeNewName(raw: string): string {
  const trimmed = raw.normalize("NFC").trim().replace(/\s+/g, " ");
  if (!trimmed) throw new UserError("이름을 입력해주세요.");
  if (trimmed.length > MAX_NAME_LENGTH) {
    throw new UserError(`이름은 ${MAX_NAME_LENGTH}자 이하로 입력해주세요.`);
  }
  if (!NAME_PATTERN.test(trimmed)) {
    throw new UserError(
      "이름에는 한글/영문/숫자와 공백, . _ ( ) - 만 사용할 수 있어요."
    );
  }
  return trimmed;
}
