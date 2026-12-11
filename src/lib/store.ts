import { promises as fs } from "fs";
import path from "path";
import { randomBytes } from "crypto";
import { Redis } from "@upstash/redis";
import { isWeekend } from "@/lib/date";
import {
  UserError,
  generateOwnerToken,
  hashOwnerToken,
  normalizeNewName,
  safeEqual,
} from "@/lib/security";

// 나감(in) / 안나감(out). 미응답(unknown)은 저장하지 않고 조회 시점에 계산한다.
export type CheckinStatus = "in" | "out";
export type DisplayStatus = CheckinStatus | "unknown";

export interface CheckinState {
  date: string;
  members: string[];
  statuses: Record<string, DisplayStatus>;
  isWeekend: boolean;
}

// 회원 등록 상한. 무분별한 대량 등록으로 저장소가 커지는 것을 막는다.
export const MAX_MEMBERS = 200;

// ⚠️ 기존 데이터 형식. 운영 중인 데이터와 호환되어야 하므로 바꾸지 않는다.
interface StoreData {
  members: string[];
  // key: `${date}:${name}` (예: "2026-07-16:철수")
  checkins: Record<string, CheckinStatus>;
}

// 회원 이름 -> 본인 확인 토큰의 해시. 기존 데이터와 별도 키/파일에 저장한다.
type OwnerMap = Record<string, string>;

// 저장 위치(로컬 파일 / Redis)만 다르고 나머지 로직은 공유한다.
interface Backend {
  readData(): Promise<StoreData>;
  writeData(data: StoreData): Promise<void>;
  readOwners(): Promise<OwnerMap>;
  writeOwners(owners: OwnerMap): Promise<void>;
  // 동시에 들어온 수정 요청이 서로 덮어쓰지 않도록 직렬화한다.
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  // 고정 시간창 요청 카운터. 현재 창에서의 누적 횟수를 반환한다.
  hit(key: string, windowSec: number): Promise<number>;
}

function sanitizeData(parsed: unknown): StoreData {
  const obj = (parsed ?? {}) as Partial<StoreData>;
  return {
    members: Array.isArray(obj.members) ? obj.members : [],
    checkins:
      obj.checkins && typeof obj.checkins === "object" ? obj.checkins : {},
  };
}

function sanitizeOwners(parsed: unknown): OwnerMap {
  const owners: OwnerMap = Object.create(null);
  if (parsed && typeof parsed === "object") {
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") owners[k] = v;
    }
  }
  return owners;
}

// "YYYY-MM-DD:이름" 키에서 이름을 정확히 분리한다. 이름에 ":"가 들어 있어도
// 날짜는 항상 10자이므로 안전하다. (endsWith 비교는 "김:철수"의 기록까지
// "철수"의 것으로 오인하는 버그가 있었다.)
const CHECKIN_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}:/;

function splitCheckinKey(key: string): { date: string; name: string } | null {
  if (!CHECKIN_KEY_PATTERN.test(key)) return null;
  return { date: key.slice(0, 10), name: key.slice(11) };
}

function buildState(date: string, data: StoreData): CheckinState {
  const statuses: Record<string, DisplayStatus> = Object.create(null);
  for (const name of data.members) {
    statuses[name] = data.checkins[`${date}:${name}`] ?? "unknown";
  }
  return { date, members: data.members, statuses, isWeekend: isWeekend(date) };
}

function hasMember(data: StoreData, name: string): boolean {
  return data.members.includes(name);
}

function ownerMatches(owners: OwnerMap, name: string, token: unknown): boolean {
  const stored = owners[name];
  if (!stored || typeof token !== "string" || !token) return false;
  return safeEqual(stored, hashOwnerToken(token));
}

export interface ToggleResult {
  state: CheckinState;
  // 아직 주인이 정해지지 않은(보안 패치 이전에 등록된) 이름을 처음 체크하면
  // 그 브라우저에 토큰을 발급한다.
  token?: string;
}

class CheckinService {
  constructor(private backend: Backend) {}

  async getState(date: string): Promise<CheckinState> {
    return buildState(date, await this.backend.readData());
  }

  hit(key: string, windowSec: number): Promise<number> {
    return this.backend.hit(key, windowSec);
  }

  async addMember(
    date: string,
    rawName: string
  ): Promise<{ state: CheckinState; token: string }> {
    const name = normalizeNewName(rawName);
    return this.backend.withLock(async () => {
      const data = await this.backend.readData();
      if (data.members.some((m) => m.toLowerCase() === name.toLowerCase())) {
        throw new UserError("이미 등록된 이름입니다.");
      }
      if (data.members.length >= MAX_MEMBERS) {
        throw new UserError("등록 가능한 인원을 초과했습니다. 점장님께 문의해주세요.");
      }

      const owners = await this.backend.readOwners();
      const token = generateOwnerToken();
      owners[name] = hashOwnerToken(token);

      data.members.push(name);
      // 토큰을 먼저 저장해 둬야 명단에 이름이 보이는 순간부터 보호된다.
      await this.backend.writeOwners(owners);
      await this.backend.writeData(data);
      return { state: buildState(date, data), token };
    });
  }

  async toggleCheckin(
    date: string,
    name: string,
    auth: { admin: boolean; token?: unknown }
  ): Promise<ToggleResult> {
    return this.backend.withLock(async () => {
      const data = await this.backend.readData();
      if (!hasMember(data, name)) {
        throw new UserError("등록되지 않은 회원입니다.");
      }

      const owners = await this.backend.readOwners();
      let issuedToken: string | undefined;
      if (!auth.admin) {
        if (owners[name]) {
          if (!ownerMatches(owners, name, auth.token)) {
            throw new UserError("본인이 등록한 이름만 체크할 수 있어요.", 403);
          }
        } else {
          // 보안 패치 이전에 등록된 이름: 처음 체크한 브라우저를 주인으로 등록한다.
          issuedToken = generateOwnerToken();
          owners[name] = hashOwnerToken(issuedToken);
          await this.backend.writeOwners(owners);
        }
      }

      const key = `${date}:${name}`;
      data.checkins[key] = data.checkins[key] === "in" ? "out" : "in";
      await this.backend.writeData(data);
      return { state: buildState(date, data), token: issuedToken };
    });
  }

  async selfDelete(
    date: string,
    name: string,
    token: unknown
  ): Promise<CheckinState> {
    return this.backend.withLock(async () => {
      const owners = await this.backend.readOwners();
      if (!ownerMatches(owners, name, token)) {
        throw new UserError(
          "본인 확인이 되지 않아 삭제할 수 없어요. 점장님께 요청해주세요.",
          403
        );
      }
      return this.deleteLocked(date, name, owners);
    });
  }

  async adminDelete(date: string, name: string): Promise<CheckinState> {
    return this.backend.withLock(async () =>
      this.deleteLocked(date, name, await this.backend.readOwners())
    );
  }

  private async deleteLocked(
    date: string,
    name: string,
    owners: OwnerMap
  ): Promise<CheckinState> {
    const data = await this.backend.readData();
    if (!hasMember(data, name)) {
      throw new UserError("등록되지 않은 회원입니다.");
    }

    data.members = data.members.filter((m) => m !== name);
    for (const key of Object.keys(data.checkins)) {
      if (splitCheckinKey(key)?.name === name) {
        delete data.checkins[key];
      }
    }
    await this.backend.writeData(data);

    if (owners[name]) {
      delete owners[name];
      await this.backend.writeOwners(owners);
    }
    return buildState(date, data);
  }

  async adminRename(
    date: string,
    oldName: string,
    rawNewName: string
  ): Promise<CheckinState> {
    const newName = normalizeNewName(rawNewName);
    return this.backend.withLock(async () => {
      const data = await this.backend.readData();
      if (!hasMember(data, oldName)) {
        throw new UserError("등록되지 않은 회원입니다.");
      }
      if (
        data.members.some(
          (m) => m !== oldName && m.toLowerCase() === newName.toLowerCase()
        )
      ) {
        throw new UserError("이미 등록된 이름입니다.");
      }

      data.members = data.members.map((m) => (m === oldName ? newName : m));
      const renamed: Record<string, CheckinStatus> = {};
      for (const [key, value] of Object.entries(data.checkins)) {
        const parts = splitCheckinKey(key);
        if (parts && parts.name === oldName) {
          renamed[`${parts.date}:${newName}`] = value;
        } else {
          renamed[key] = value;
        }
      }
      data.checkins = renamed;
      await this.backend.writeData(data);

      // 본인 확인 토큰도 새 이름으로 옮긴다.
      const owners = await this.backend.readOwners();
      if (owners[oldName]) {
        owners[newName] = owners[oldName];
        delete owners[oldName];
        await this.backend.writeOwners(owners);
      }
      return buildState(date, data);
    });
  }

  // 폰 교체·브라우저 초기화 등으로 토큰을 잃어버린 회원을 위해 주인 정보를
  // 초기화한다. 이후 처음 체크한 브라우저가 새 주인이 된다.
  async adminResetOwner(date: string, name: string): Promise<CheckinState> {
    return this.backend.withLock(async () => {
      const data = await this.backend.readData();
      if (!hasMember(data, name)) {
        throw new UserError("등록되지 않은 회원입니다.");
      }
      const owners = await this.backend.readOwners();
      if (owners[name]) {
        delete owners[name];
        await this.backend.writeOwners(owners);
      }
      return buildState(date, data);
    });
  }

  // 브라우저가 가진 토큰들로 현재 본인 이름을 확인한다(관리자가 이름을
  // 바꿨거나 삭제한 경우 브라우저 쪽 기록을 맞추기 위함).
  async resolveOwnedNames(
    tokens: unknown
  ): Promise<Record<string, string>> {
    if (!Array.isArray(tokens)) return {};
    const hashes = new Map<string, string>();
    for (const t of tokens.slice(0, 50)) {
      if (typeof t === "string" && t.length <= 100) {
        hashes.set(hashOwnerToken(t), t);
      }
    }
    const owners = await this.backend.readOwners();
    const result: Record<string, string> = {};
    for (const [name, hash] of Object.entries(owners)) {
      const token = hashes.get(hash);
      if (token) result[name] = token;
    }
    return result;
  }
}

// ---------------------------------------------------------------------------
// 로컬 파일 저장소 (개발용)
// ---------------------------------------------------------------------------

const DATA_DIR = path.join(process.cwd(), "data");
const DATA_FILE = path.join(DATA_DIR, "store.json");
const OWNERS_FILE = path.join(DATA_DIR, "owners.json");

async function readJsonFile(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(file, "utf-8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

async function writeJsonFile(file: string, value: unknown): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2), "utf-8");
}

class FileBackend implements Backend {
  private queue: Promise<unknown> = Promise.resolve();
  private counters = new Map<string, { count: number; resetAt: number }>();

  async readData() {
    return sanitizeData(await readJsonFile(DATA_FILE));
  }
  writeData(data: StoreData) {
    return writeJsonFile(DATA_FILE, data);
  }
  async readOwners() {
    return sanitizeOwners(await readJsonFile(OWNERS_FILE));
  }
  writeOwners(owners: OwnerMap) {
    return writeJsonFile(OWNERS_FILE, owners);
  }

  withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async hit(key: string, windowSec: number) {
    const now = Date.now();
    const entry = this.counters.get(key);
    if (!entry || entry.resetAt <= now) {
      this.counters.set(key, { count: 1, resetAt: now + windowSec * 1000 });
      return 1;
    }
    entry.count += 1;
    return entry.count;
  }
}

// ---------------------------------------------------------------------------
// Redis 저장소 (Vercel 배포용)
// ---------------------------------------------------------------------------

// Vercel에서 Upstash Redis(Marketplace 연동)를 붙이면 자동으로 주입되는 환경변수.
// 표준 이름(UPSTASH_REDIS_REST_*)을 우선 사용하고, Vercel KV 연동이 붙여주는
// 이름(KV_REST_API_*)도 fallback으로 지원한다.
const REDIS_URL =
  process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
const REDIS_TOKEN =
  process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;

// ⚠️ 기존 운영 데이터 키. 이름과 형식을 바꾸지 않는다.
const REDIS_STORE_KEY = "squash-checkin-store";
// 보안 패치로 새로 추가된 키들(기존 데이터와 분리).
const REDIS_OWNERS_KEY = "squash-checkin-owners";
const REDIS_LOCK_KEY = "squash-checkin-lock";
const REDIS_RATE_PREFIX = "squash-checkin-rate:";

const LOCK_TTL_MS = 5000;
const LOCK_RETRY_MS = 100;
const LOCK_MAX_WAIT_MS = 4000;

const RELEASE_LOCK_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class RedisBackend implements Backend {
  private redis: Redis;

  constructor(url: string, token: string) {
    this.redis = new Redis({ url, token });
  }

  // @upstash/redis는 저장된 값이 JSON으로 파싱 가능하면 자동으로 객체를
  // 반환하기도 하므로, 문자열/객체 둘 다 방어적으로 처리한다.
  private async readJson(key: string): Promise<unknown> {
    const raw = await this.redis.get<unknown>(key);
    if (!raw) return null;
    return typeof raw === "string" ? JSON.parse(raw) : raw;
  }

  async readData() {
    return sanitizeData(await this.readJson(REDIS_STORE_KEY));
  }
  async writeData(data: StoreData) {
    await this.redis.set(REDIS_STORE_KEY, JSON.stringify(data));
  }
  async readOwners() {
    return sanitizeOwners(await this.readJson(REDIS_OWNERS_KEY));
  }
  async writeOwners(owners: OwnerMap) {
    await this.redis.set(REDIS_OWNERS_KEY, JSON.stringify(owners));
  }

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const lockId = randomBytes(16).toString("hex");
    const deadline = Date.now() + LOCK_MAX_WAIT_MS;
    for (;;) {
      const acquired = await this.redis.set(REDIS_LOCK_KEY, lockId, {
        nx: true,
        px: LOCK_TTL_MS,
      });
      if (acquired) break;
      if (Date.now() > deadline) {
        throw new UserError("요청이 몰리고 있어요. 잠시 후 다시 시도해주세요.", 503);
      }
      await sleep(LOCK_RETRY_MS + Math.floor(Math.random() * 50));
    }
    try {
      return await fn();
    } finally {
      await this.redis
        .eval(RELEASE_LOCK_SCRIPT, [REDIS_LOCK_KEY], [lockId])
        .catch(() => undefined);
    }
  }

  async hit(key: string, windowSec: number) {
    const redisKey = REDIS_RATE_PREFIX + key;
    const count = await this.redis.incr(redisKey);
    if (count === 1) await this.redis.expire(redisKey, windowSec);
    return count;
  }
}

// 앱 전체에서 공유하는 store 인스턴스.
// Upstash Redis 연동 환경변수가 있으면 Redis를, 없으면(로컬 개발 등) 파일을 쓴다.
export const store = new CheckinService(
  REDIS_URL && REDIS_TOKEN
    ? new RedisBackend(REDIS_URL, REDIS_TOKEN)
    : new FileBackend()
);
