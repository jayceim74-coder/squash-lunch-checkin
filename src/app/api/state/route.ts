import { NextRequest, NextResponse } from "next/server";
import { store } from "@/lib/store";
import { getTodayDateKey, isWeekend } from "@/lib/date";
import {
  ADMIN_COOKIE_NAME,
  UserError,
  adminCookieOptions,
  checkAdminPasscode,
  createAdminSessionValue,
  getClientIp,
  isAdminRequest,
  isSameOriginRequest,
} from "@/lib/security";

// 매 요청마다 최신 상태를 읽어야 하므로 캐싱하지 않는다.
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function errorResponse(message: string, status: number) {
  return json({ error: message }, status);
}

export async function GET(request: NextRequest) {
  const date = getTodayDateKey();
  const state = await store.getState(date);
  return json({ ...state, isAdmin: isAdminRequest(request) });
}

const MEMBER_ACTIONS = new Set(["register", "toggle", "selfDelete"]);
const ADMIN_ACTIONS = new Set(["adminDelete", "adminRename", "adminResetOwner"]);

// 요청 횟수 제한: [허용 횟수, 시간창(초)]
// 회사 와이파이처럼 여러 명이 같은 IP를 쓰는 경우를 감안해 넉넉하게 잡는다.
const RATE_LIMITS = {
  any: [120, 60], // IP당 분당 120회 (조회(GET)는 제외)
  register: [20, 60 * 60], // IP당 시간당 20명 등록
  adminLogin: [10, 15 * 60], // IP당 15분에 10회 암호 시도
} as const;

async function rateLimited(
  bucket: keyof typeof RATE_LIMITS,
  ip: string
): Promise<boolean> {
  const [limit, windowSec] = RATE_LIMITS[bucket];
  const count = await store.hit(`${bucket}:${ip}`, windowSec);
  return count > limit;
}

interface PostBody {
  action?: unknown;
  name?: unknown;
  newName?: unknown;
  passcode?: unknown;
  token?: unknown;
  tokens?: unknown;
}

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    return errorResponse("허용되지 않은 요청입니다.", 403);
  }

  let body: PostBody;
  try {
    body = await request.json();
  } catch {
    return errorResponse("잘못된 요청입니다.", 400);
  }
  if (!body || typeof body !== "object") {
    return errorResponse("잘못된 요청입니다.", 400);
  }

  const action = typeof body.action === "string" ? body.action : "";
  const ip = getClientIp(request);
  const date = getTodayDateKey();

  try {
    if (await rateLimited("any", ip)) {
      return errorResponse("요청이 너무 많아요. 잠시 후 다시 시도해주세요.", 429);
    }

    // --- 관리자 로그인/로그아웃 -------------------------------------------
    if (action === "adminLogin") {
      if (await rateLimited("adminLogin", ip)) {
        return errorResponse(
          "암호 시도 횟수를 초과했어요. 15분 후 다시 시도해주세요.",
          429
        );
      }
      const session = checkAdminPasscode(body.passcode)
        ? createAdminSessionValue()
        : null;
      if (!session) {
        return errorResponse("관리자 암호가 올바르지 않습니다.", 401);
      }
      const res = json({ ok: true });
      res.cookies.set(ADMIN_COOKIE_NAME, session, adminCookieOptions);
      return res;
    }

    if (action === "adminLogout") {
      const res = json({ ok: true });
      res.cookies.set(ADMIN_COOKIE_NAME, "", { ...adminCookieOptions, maxAge: 0 });
      return res;
    }

    // --- 브라우저가 가진 토큰으로 본인 이름 확인 ----------------------------
    if (action === "whoami") {
      return json({ owned: await store.resolveOwnedNames(body.tokens) });
    }

    // --- 회원/관리자 동작 ---------------------------------------------------
    const isAdmin = isAdminRequest(request);

    if (ADMIN_ACTIONS.has(action) && !isAdmin) {
      return errorResponse("관리자 인증이 필요합니다. 다시 로그인해주세요.", 401);
    }

    if (MEMBER_ACTIONS.has(action) && isWeekend(date)) {
      return errorResponse("주말에는 운영하지 않습니다.", 403);
    }

    if (typeof body.name !== "string" || !body.name) {
      return errorResponse("이름이 필요합니다.", 400);
    }
    const name = body.name;

    switch (action) {
      case "register": {
        if (await rateLimited("register", ip)) {
          return errorResponse(
            "등록 요청이 너무 많아요. 잠시 후 다시 시도해주세요.",
            429
          );
        }
        const { state, token } = await store.addMember(date, name);
        return json({ ...state, isAdmin, token });
      }
      case "toggle": {
        const { state, token } = await store.toggleCheckin(date, name, {
          admin: isAdmin,
          token: body.token,
        });
        return json({ ...state, isAdmin, token });
      }
      case "selfDelete": {
        const state = await store.selfDelete(date, name, body.token);
        return json({ ...state, isAdmin });
      }
      case "adminDelete": {
        const state = await store.adminDelete(date, name);
        return json({ ...state, isAdmin });
      }
      case "adminRename": {
        if (typeof body.newName !== "string" || !body.newName) {
          return errorResponse("새 이름이 필요합니다.", 400);
        }
        const state = await store.adminRename(date, name, body.newName);
        return json({ ...state, isAdmin });
      }
      case "adminResetOwner": {
        const state = await store.adminResetOwner(date, name);
        return json({ ...state, isAdmin });
      }
      default:
        return errorResponse("지원하지 않는 요청입니다.", 400);
    }
  } catch (err) {
    if (err instanceof UserError) {
      return errorResponse(err.message, err.status);
    }
    // 내부 오류(저장소 장애 등)의 상세 내용은 서버 로그에만 남긴다.
    console.error("[api/state]", err);
    return errorResponse("일시적인 오류가 발생했습니다.", 500);
  }
}
