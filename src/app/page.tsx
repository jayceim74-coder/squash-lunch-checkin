"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import styles from "./page.module.css";
import type { CheckinState } from "@/lib/store";

const POLL_INTERVAL_MS = 5000;
// 예전 버전은 관리자 암호를 브라우저에 평문 저장했다. 이제는 httpOnly 쿠키를
// 쓰므로, 남아 있는 예전 값은 지운다.
const LEGACY_ADMIN_PASSCODE_STORAGE_KEY = "squash-admin-passcode";
// 예전 버전에서 "이 브라우저가 등록한 이름" 목록. 토큰이 없는 이름을 처음
// 체크할 때 서버가 토큰을 발급해 주므로, 그 전까지 화면 표시용으로만 쓴다.
const OWNED_NAMES_STORAGE_KEY = "squash-owned-names";
// 이름 -> 본인 확인 토큰. 서버는 토큰의 해시만 갖고 있다.
const OWNER_TOKENS_STORAGE_KEY = "squash-owner-tokens";

// 가제 문구 — 확정되면 이 두 값만 바꾸면 배너에 반영된다.
const PROGRAM_TITLE = "점심 한게임?";
const BRANCH_NAME = "여의도점";

const NOTICE_ITEMS = [
  "개인정보 저장 No, 출석체크 용도",
  "이름은 최초 1회 본인이 등록 필요",
  "본인 이름 누르는 횟수에 따라 출석/미출석 변경 (1회 = 출석, 2회 = 미출석)",
  "이름 수정 필요 시 점장님께 삭제 요청 후 재등록 필요",
];

type ApiState = CheckinState & { isAdmin?: boolean; token?: string };
type TokenMap = Record<string, string>;

function formatDate(dateKey: string): string {
  const [year, month, day] = dateKey.split("-");
  return `${year}.${month}.${day}`;
}

function loadLegacyOwnedNames(): string[] {
  try {
    const raw = localStorage.getItem(OWNED_NAMES_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string")
      : [];
  } catch {
    return [];
  }
}

function persistLegacyOwnedNames(names: string[]): void {
  localStorage.setItem(OWNED_NAMES_STORAGE_KEY, JSON.stringify(names));
}

function loadTokens(): TokenMap {
  try {
    const raw = localStorage.getItem(OWNER_TOKENS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    const result: TokenMap = {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") result[k] = v;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function persistTokens(tokens: TokenMap): void {
  localStorage.setItem(OWNER_TOKENS_STORAGE_KEY, JSON.stringify(tokens));
}

async function postAction(payload: Record<string, unknown>): Promise<ApiState> {
  const res = await fetch("/api/state", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error ?? "처리에 실패했습니다.");
    (err as Error & { status?: number }).status = res.status;
    throw err;
  }
  return data;
}

function errorStatus(err: unknown): number | undefined {
  return (err as { status?: number } | null)?.status;
}

export default function Home() {
  const [state, setState] = useState<CheckinState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [legacyOwned, setLegacyOwned] = useState<string[]>([]);
  const [tokens, setTokens] = useState<TokenMap>({});
  const [modal, setModal] = useState<
    | { type: "passcode" }
    | { type: "rename"; name: string }
    | { type: "delete"; name: string; mode: "admin" | "self" }
    | { type: "resetOwner"; name: string }
    | null
  >(null);
  const [modalInput, setModalInput] = useState("");
  const pendingRef = useRef<string | null>(null);

  const ownedNames = [
    ...Object.keys(tokens),
    ...legacyOwned.filter((n) => !(n in tokens)),
  ];

  const updateTokens = useCallback((fn: (prev: TokenMap) => TokenMap) => {
    setTokens((prev) => {
      const next = fn(prev);
      persistTokens(next);
      return next;
    });
  }, []);

  const updateLegacyOwned = useCallback(
    (fn: (prev: string[]) => string[]) => {
      setLegacyOwned((prev) => {
        const next = fn(prev);
        persistLegacyOwnedNames(next);
        return next;
      });
    },
    []
  );

  const applyState = useCallback((data: ApiState) => {
    const { isAdmin: admin, token: _token, ...rest } = data;
    void _token;
    setState(rest);
    if (typeof admin === "boolean") setIsAdmin(admin);
  }, []);

  useEffect(() => {
    localStorage.removeItem(LEGACY_ADMIN_PASSCODE_STORAGE_KEY);
    const storedTokens = loadTokens();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLegacyOwned(loadLegacyOwnedNames());
    setTokens(storedTokens);

    // 관리자가 이름을 바꾸거나 삭제했을 수 있으므로 서버 기준으로 맞춘다.
    const list = Object.values(storedTokens);
    if (list.length === 0) return;
    fetch("/api/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "whoami", tokens: list }),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { owned?: TokenMap } | null) => {
        if (!data?.owned) return;
        const owned = data.owned;
        persistTokens(owned);
        setTokens(owned);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setModal(null);
        setModalInput("");
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch("/api/state", { cache: "no-store" });
      if (!res.ok) throw new Error("상태를 불러오지 못했습니다.");
      applyState(await res.json());
      setError(null);
    } catch {
      setError("서버와 통신할 수 없습니다.");
    }
  }, [applyState]);

  useEffect(() => {
    // 외부 API(체크인 상태)를 폴링으로 구독하는 의도된 패턴이라 규칙을 비활성화한다.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchState();
    const id = setInterval(fetchState, POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [fetchState]);

  function handleAuthError(err: unknown) {
    if (errorStatus(err) === 401) setIsAdmin(false);
  }

  async function handleToggle(name: string) {
    if (pendingRef.current) return;
    if (!isAdmin && !ownedNames.includes(name)) {
      setError("본인이 등록한 이름만 체크할 수 있어요.");
      return;
    }
    pendingRef.current = name;
    try {
      const data = await postAction({
        action: "toggle",
        name,
        token: tokens[name],
      });
      applyState(data);
      if (data.token) {
        const issued = data.token;
        updateTokens((prev) => ({ ...prev, [name]: issued }));
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "처리에 실패했습니다.");
    } finally {
      pendingRef.current = null;
    }
  }

  async function handleRegister(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed || busy) return;

    setBusy(true);
    try {
      const data = await postAction({ action: "register", name: trimmed });
      applyState(data);
      // 서버가 이름을 정규화(공백 정리 등)했을 수 있으므로 서버 명단 기준으로 찾는다.
      const registered =
        data.members.find((m) => m.toLowerCase() === trimmed.toLowerCase()) ??
        trimmed;
      if (data.token) {
        const issued = data.token;
        updateTokens((prev) => ({ ...prev, [registered]: issued }));
      }
      setNewName("");
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "등록에 실패했습니다.");
    } finally {
      setBusy(false);
    }
  }

  function closeModal() {
    setModal(null);
    setModalInput("");
  }

  async function handleAdminToggle() {
    if (isAdmin) {
      try {
        await postAction({ action: "adminLogout" });
      } catch {
        // 로그아웃 실패해도 화면은 일반 모드로 돌린다.
      }
      setIsAdmin(false);
      return;
    }
    setModalInput("");
    setModal({ type: "passcode" });
  }

  function handleAdminRename(name: string) {
    if (!isAdmin) return;
    setModalInput(name);
    setModal({ type: "rename", name });
  }

  function handleResetOwnerClick(name: string) {
    if (!isAdmin) return;
    setModal({ type: "resetOwner", name });
  }

  function handleDeleteClick(name: string) {
    if (isAdmin) {
      setModal({ type: "delete", name, mode: "admin" });
      return;
    }
    if (ownedNames.includes(name)) {
      setModal({ type: "delete", name, mode: "self" });
    }
  }

  async function submitAdminVerify(passcode: string) {
    if (!passcode) {
      closeModal();
      return;
    }

    try {
      await postAction({ action: "adminLogin", passcode });
      setIsAdmin(true);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "암호가 올바르지 않습니다.");
    } finally {
      closeModal();
    }
  }

  async function submitAdminRename(name: string, newNameInput: string) {
    const trimmed = newNameInput.trim();
    if (!trimmed || trimmed === name || !isAdmin) {
      closeModal();
      return;
    }

    try {
      applyState(
        await postAction({ action: "adminRename", name, newName: trimmed })
      );
      setError(null);
    } catch (err) {
      handleAuthError(err);
      setError(err instanceof Error ? err.message : "이름 수정에 실패했습니다.");
    } finally {
      closeModal();
    }
  }

  async function submitResetOwner(name: string) {
    try {
      applyState(await postAction({ action: "adminResetOwner", name }));
      setError(null);
    } catch (err) {
      handleAuthError(err);
      setError(err instanceof Error ? err.message : "초기화에 실패했습니다.");
    } finally {
      closeModal();
    }
  }

  async function submitDelete(name: string, mode: "admin" | "self") {
    if (mode === "admin" && !isAdmin) {
      closeModal();
      return;
    }

    try {
      applyState(
        await postAction(
          mode === "admin"
            ? { action: "adminDelete", name }
            : { action: "selfDelete", name, token: tokens[name] }
        )
      );
      if (mode === "self") {
        updateTokens((prev) => {
          const next = { ...prev };
          delete next[name];
          return next;
        });
        updateLegacyOwned((prev) => prev.filter((n) => n !== name));
      }
      setError(null);
    } catch (err) {
      if (mode === "admin") handleAuthError(err);
      setError(err instanceof Error ? err.message : "삭제에 실패했습니다.");
    } finally {
      closeModal();
    }
  }

  const members = state?.members ?? [];
  const goingCount = members.filter(
    (name) => state?.statuses[name] === "in"
  ).length;
  const isWeekend = Boolean(state?.isWeekend);

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div className={styles.banner}>
          <button
            type="button"
            className={`${styles.adminButton} ${isAdmin ? styles.adminButtonActive : ""}`}
            onClick={handleAdminToggle}
          >
            {isAdmin ? "관리자 모드" : "관리자"}
          </button>

          <div className={styles.bannerBrand} aria-hidden="true">
            <div className={styles.logoBadge}>
              <svg
                viewBox="0 0 100 100"
                className={styles.badgeSvg}
                role="img"
                aria-label="Squash logo"
              >
                <path
                  className={styles.badgeTriangle}
                  d="M55.5,16.7 L84.5,73.3 Q90,84 78,84 L22,84 Q10,84 15.5,73.3 L44.5,16.7 Q50,6 55.5,16.7 Z"
                />
                <circle className={styles.badgeBall} cx="50" cy="59" r="15.5" />
                <circle className={styles.badgeDot} cx="45" cy="53" r="2.6" />
                <circle className={styles.badgeDot} cx="53.5" cy="51.5" r="1.9" />
              </svg>
              <span className={styles.badgeRibbon}>SEOUL SQUASH</span>
            </div>
            <div className={styles.wordmark}>
              <span>SEOUL</span>
              <span>SQUASH</span>
            </div>
          </div>

          <div className={styles.bannerBottom}>
            <h1 className={styles.bannerTitle}>{PROGRAM_TITLE}</h1>
            <span className={styles.bannerBranch}>{BRANCH_NAME}</span>
          </div>
        </div>

        {!isWeekend && (
          <ol className={styles.notice}>
            {NOTICE_ITEMS.map((item, i) => (
              <li key={i} className={styles.noticeItem}>
                {item}
              </li>
            ))}
          </ol>
        )}

        {state && isWeekend && (
          <div className={styles.weekendNotice}>
            <span className={styles.weekendDate}>{formatDate(state.date)}</span>
            <p>주말에는 운영하지 않습니다. 평일에 다시 확인해주세요 🙂</p>
          </div>
        )}

        {state && !isWeekend && (
          <div className={styles.summaryCard}>
            <span className={styles.summaryDate}>{formatDate(state.date)}</span>
            <span className={styles.summaryStat}>
              나감 <strong>{goingCount}</strong> / 전체{" "}
              <strong>{members.length}</strong>명
            </span>
          </div>
        )}
      </header>

      {error && <p className={styles.error}>{error}</p>}

      {!isWeekend && (
      <>
      <ul className={styles.list}>
        {members.map((name) => {
          const status = state?.statuses[name] ?? "unknown";
          const owned = ownedNames.includes(name);
          const canDelete = isAdmin || owned;
          return (
            <li key={name} className={styles.card}>
              <button
                type="button"
                className={`${styles.row} ${styles[status]}`}
                onClick={() => handleToggle(name)}
              >
                <span className={styles.name}>{name}</span>
                <span className={styles.badge}>
                  {status === "in"
                    ? "나감"
                    : status === "out"
                      ? "안나감"
                      : "미응답"}
                </span>
              </button>
              {(isAdmin || canDelete) && (
                <div className={styles.tileActions}>
                  {isAdmin && (
                    <button
                      type="button"
                      aria-label="이름수정"
                      className={styles.adminIconButton}
                      onClick={() => handleAdminRename(name)}
                    >
                      ✏️
                    </button>
                  )}
                  {isAdmin && (
                    <button
                      type="button"
                      aria-label="본인확인 초기화"
                      title="본인확인 초기화 (폰 교체 등)"
                      className={styles.adminIconButton}
                      onClick={() => handleResetOwnerClick(name)}
                    >
                      🔑
                    </button>
                  )}
                  {canDelete && (
                    <button
                      type="button"
                      aria-label="삭제"
                      className={styles.adminIconButton}
                      onClick={() => handleDeleteClick(name)}
                    >
                      🗑
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
        {state && members.length === 0 && (
          <li className={styles.empty}>아직 등록된 회원이 없습니다.</li>
        )}
      </ul>

      <form className={styles.registerForm} onSubmit={handleRegister}>
        <input
          type="text"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          placeholder="명단에 없다면 이름 추가"
          maxLength={20}
        />
        <button type="submit" disabled={busy || !newName.trim()}>
          등록
        </button>
      </form>
      </>
      )}

      {modal && (
        <div className={styles.modalOverlay} onClick={closeModal}>
          <div
            className={styles.modalCard}
            onClick={(e) => e.stopPropagation()}
          >
            {modal.type === "passcode" && (
              <>
                <h2 className={styles.modalTitle}>관리자 암호</h2>
                <input
                  type="password"
                  className={styles.modalInput}
                  value={modalInput}
                  onChange={(e) => setModalInput(e.target.value)}
                  placeholder="암호를 입력하세요"
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === "Enter") submitAdminVerify(modalInput);
                  }}
                />
                <div className={styles.modalActions}>
                  <button
                    type="button"
                    className={styles.modalCancelButton}
                    onClick={closeModal}
                  >
                    취소
                  </button>
                  <button
                    type="button"
                    className={styles.modalConfirmButton}
                    onClick={() => submitAdminVerify(modalInput)}
                  >
                    확인
                  </button>
                </div>
              </>
            )}

            {modal.type === "rename" && (
              <>
                <h2 className={styles.modalTitle}>이름 수정</h2>
                <input
                  type="text"
                  className={styles.modalInput}
                  value={modalInput}
                  onChange={(e) => setModalInput(e.target.value)}
                  maxLength={20}
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === "Enter")
                      submitAdminRename(modal.name, modalInput);
                  }}
                />
                <div className={styles.modalActions}>
                  <button
                    type="button"
                    className={styles.modalCancelButton}
                    onClick={closeModal}
                  >
                    취소
                  </button>
                  <button
                    type="button"
                    className={styles.modalConfirmButton}
                    onClick={() => submitAdminRename(modal.name, modalInput)}
                  >
                    확인
                  </button>
                </div>
              </>
            )}

            {modal.type === "delete" && (
              <>
                <h2 className={styles.modalTitle}>삭제 확인</h2>
                <p className={styles.modalMessage}>
                  정말 &quot;{modal.name}&quot;님을 삭제할까요?
                </p>
                <div className={styles.modalActions}>
                  <button
                    type="button"
                    className={styles.modalCancelButton}
                    onClick={closeModal}
                  >
                    취소
                  </button>
                  <button
                    type="button"
                    className={styles.modalDeleteButton}
                    onClick={() => submitDelete(modal.name, modal.mode)}
                  >
                    삭제
                  </button>
                </div>
              </>
            )}

            {modal.type === "resetOwner" && (
              <>
                <h2 className={styles.modalTitle}>본인확인 초기화</h2>
                <p className={styles.modalMessage}>
                  &quot;{modal.name}&quot;님의 본인확인 정보를 초기화할까요?
                  초기화 후 이 이름을 처음 누르는 기기가 새 주인이 됩니다.
                  출석 기록은 그대로 유지돼요.
                </p>
                <div className={styles.modalActions}>
                  <button
                    type="button"
                    className={styles.modalCancelButton}
                    onClick={closeModal}
                  >
                    취소
                  </button>
                  <button
                    type="button"
                    className={styles.modalConfirmButton}
                    onClick={() => submitResetOwner(modal.name)}
                  >
                    초기화
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
