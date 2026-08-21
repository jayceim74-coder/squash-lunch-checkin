"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import styles from "./page.module.css";
import type { CheckinState } from "@/lib/store";

const POLL_INTERVAL_MS = 5000;
const ADMIN_PASSCODE_STORAGE_KEY = "squash-admin-passcode";
const OWNED_NAMES_STORAGE_KEY = "squash-owned-names";

// 가제 문구 — 확정되면 이 두 값만 바꾸면 배너에 반영된다.
const PROGRAM_TITLE = "점심 한게임?";
const BRANCH_NAME = "여의도점";

const NOTICE_ITEMS = [
  "개인정보 저장 No, 출석체크 용도",
  "이름은 최초 1회 본인이 등록 필요",
  "본인 이름 누르는 횟수에 따라 출석/미출석 변경 (1회 = 출석, 2회 = 미출석)",
  "이름 수정 필요 시 점장님께 삭제 요청 후 재등록 필요",
];

function formatDate(dateKey: string): string {
  const [year, month, day] = dateKey.split("-");
  return `${year}.${month}.${day}`;
}

// 로그인 없이 "이 브라우저가 등록한 이름"을 흉내내기 위한 로컬 저장 헬퍼.
// 실제 보안 수단이 아니라 실수 방지용 UX 장치임에 유의.
function loadOwnedNames(): string[] {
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

function persistOwnedNames(names: string[]): void {
  localStorage.setItem(OWNED_NAMES_STORAGE_KEY, JSON.stringify(names));
}

export default function Home() {
  const [state, setState] = useState<CheckinState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [adminPasscode, setAdminPasscode] = useState<string | null>(null);
  const [ownedNames, setOwnedNames] = useState<string[]>([]);
  const [modal, setModal] = useState<
    | { type: "passcode" }
    | { type: "rename"; name: string }
    | { type: "delete"; name: string; mode: "admin" | "self" }
    | null
  >(null);
  const [modalInput, setModalInput] = useState("");
  const pendingRef = useRef<string | null>(null);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAdminPasscode(localStorage.getItem(ADMIN_PASSCODE_STORAGE_KEY));
    setOwnedNames(loadOwnedNames());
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
      const data: CheckinState = await res.json();
      setState(data);
      setError(null);
    } catch {
      setError("서버와 통신할 수 없습니다.");
    }
  }, []);

  useEffect(() => {
    // 외부 API(체크인 상태)를 폴링으로 구독하는 의도된 패턴이라 규칙을 비활성화한다.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchState();
    const id = setInterval(fetchState, POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [fetchState]);

  async function handleToggle(name: string) {
    if (pendingRef.current) return;
    if (!isAdmin && !ownedNames.includes(name)) {
      setError("본인이 등록한 이름만 체크할 수 있어요.");
      return;
    }
    pendingRef.current = name;
    try {
      const res = await fetch("/api/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "toggle", name }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "처리에 실패했습니다.");
      setState(data);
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
      const res = await fetch("/api/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "register", name: trimmed }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "등록에 실패했습니다.");
      setState(data);
      setNewName("");
      setError(null);
      setOwnedNames((prev) => {
        if (prev.includes(trimmed)) return prev;
        const updated = [...prev, trimmed];
        persistOwnedNames(updated);
        return updated;
      });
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

  function handleAdminToggle() {
    if (adminPasscode) {
      localStorage.removeItem(ADMIN_PASSCODE_STORAGE_KEY);
      setAdminPasscode(null);
      return;
    }
    setModalInput("");
    setModal({ type: "passcode" });
  }

  function handleAdminRename(name: string) {
    if (!adminPasscode) return;
    setModalInput(name);
    setModal({ type: "rename", name });
  }

  function handleDeleteClick(name: string) {
    if (adminPasscode) {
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
      const res = await fetch("/api/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "adminVerify", passcode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "암호가 올바르지 않습니다.");
      localStorage.setItem(ADMIN_PASSCODE_STORAGE_KEY, passcode);
      setAdminPasscode(passcode);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "암호가 올바르지 않습니다.");
    } finally {
      closeModal();
    }
  }

  async function submitAdminRename(name: string, newNameInput: string) {
    const trimmed = newNameInput.trim();
    if (!trimmed || trimmed === name || !adminPasscode) {
      closeModal();
      return;
    }

    try {
      const res = await fetch("/api/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "adminRename",
          name,
          newName: trimmed,
          passcode: adminPasscode,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "이름 수정에 실패했습니다.");
      setState(data);
      setError(null);
    } catch (err) {
      if (err instanceof Error && err.message.includes("암호")) {
        localStorage.removeItem(ADMIN_PASSCODE_STORAGE_KEY);
        setAdminPasscode(null);
      }
      setError(err instanceof Error ? err.message : "이름 수정에 실패했습니다.");
    } finally {
      closeModal();
    }
  }

  async function submitDelete(name: string, mode: "admin" | "self") {
    if (mode === "admin" && !adminPasscode) {
      closeModal();
      return;
    }

    try {
      const res = await fetch("/api/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          mode === "admin"
            ? { action: "adminDelete", name, passcode: adminPasscode }
            : { action: "selfDelete", name }
        ),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "삭제에 실패했습니다.");
      setState(data);
      if (mode === "self") {
        setOwnedNames((prev) => {
          const updated = prev.filter((n) => n !== name);
          persistOwnedNames(updated);
          return updated;
        });
      }
      setError(null);
    } catch (err) {
      if (
        mode === "admin" &&
        err instanceof Error &&
        err.message.includes("암호")
      ) {
        localStorage.removeItem(ADMIN_PASSCODE_STORAGE_KEY);
        setAdminPasscode(null);
      }
      setError(err instanceof Error ? err.message : "삭제에 실패했습니다.");
    } finally {
      closeModal();
    }
  }

  const members = state?.members ?? [];
  const goingCount = members.filter(
    (name) => state?.statuses[name] === "in"
  ).length;
  const isAdmin = Boolean(adminPasscode);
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
          </div>
        </div>
      )}
    </div>
  );
}
