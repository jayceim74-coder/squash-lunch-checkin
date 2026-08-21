import { NextRequest, NextResponse } from "next/server";
import { store } from "@/lib/store";
import { getTodayDateKey, isWeekend } from "@/lib/date";

// 매 요청마다 최신 상태를 읽어야 하므로 캐싱하지 않는다.
export const dynamic = "force-dynamic";

export async function GET() {
  const date = getTodayDateKey();
  const state = await store.getState(date);
  return NextResponse.json(state);
}

function isAdminAction(action?: string): boolean {
  return (
    action === "adminVerify" ||
    action === "adminDelete" ||
    action === "adminRename"
  );
}

const MEMBER_ACTIONS = new Set(["register", "toggle", "selfDelete"]);

function checkPasscode(passcode: unknown): boolean {
  const expected = process.env.ADMIN_PASSCODE;
  // 관리자 암호가 설정되어 있지 않으면 관리자 기능은 항상 거부한다.
  if (!expected) return false;
  return typeof passcode === "string" && passcode === expected;
}

export async function POST(request: NextRequest) {
  const date = getTodayDateKey();

  let body: {
    action?: string;
    name?: string;
    newName?: string;
    passcode?: string;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "잘못된 요청입니다." }, { status: 400 });
  }

  const { action, name, newName, passcode } = body;

  if (action && MEMBER_ACTIONS.has(action) && isWeekend(date)) {
    return NextResponse.json(
      { error: "주말에는 운영하지 않습니다." },
      { status: 403 }
    );
  }

  if (isAdminAction(action) && !checkPasscode(passcode)) {
    return NextResponse.json(
      { error: "관리자 암호가 올바르지 않습니다." },
      { status: 401 }
    );
  }

  if (action === "adminVerify") {
    // 암호 검증만 수행한다(위에서 이미 통과했으면 성공).
    return NextResponse.json({ ok: true });
  }

  if (!name || typeof name !== "string") {
    return NextResponse.json({ error: "이름이 필요합니다." }, { status: 400 });
  }

  try {
    if (action === "register") {
      const state = await store.addMember(date, name);
      return NextResponse.json(state);
    }
    if (action === "toggle") {
      const state = await store.toggleCheckin(date, name);
      return NextResponse.json(state);
    }
    if (action === "selfDelete") {
      // 본인 소유 이름 삭제. 소유권은 클라이언트(localStorage)에서만 판단하는
      // UX 장치이며 서버는 별도 인증 없이 삭제를 수행한다(관리자 암호 불필요).
      const state = await store.deleteMember(date, name);
      return NextResponse.json(state);
    }
    if (action === "adminDelete") {
      const state = await store.deleteMember(date, name);
      return NextResponse.json(state);
    }
    if (action === "adminRename") {
      if (!newName || typeof newName !== "string") {
        return NextResponse.json(
          { error: "새 이름이 필요합니다." },
          { status: 400 }
        );
      }
      const state = await store.renameMember(date, name, newName);
      return NextResponse.json(state);
    }
    return NextResponse.json(
      { error: "지원하지 않는 요청입니다." },
      { status: 400 }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "오류가 발생했습니다.";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
