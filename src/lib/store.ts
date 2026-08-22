import { promises as fs } from "fs";
import path from "path";
import { Redis } from "@upstash/redis";
import { isWeekend } from "@/lib/date";

// 나감(in) / 안나감(out). 미응답(unknown)은 저장하지 않고 조회 시점에 계산한다.
export type CheckinStatus = "in" | "out";
export type DisplayStatus = CheckinStatus | "unknown";

export interface CheckinState {
  date: string;
  members: string[];
  statuses: Record<string, DisplayStatus>;
  isWeekend: boolean;
}

// 데이터 저장 방식을 로컬 파일 <-> 운영 환경(Vercel KV 등)으로 교체할 수 있도록
// 인터페이스로 추상화한다. 지금은 FileCheckinStore만 구현되어 있다.
export interface CheckinStore {
  getState(date: string): Promise<CheckinState>;
  addMember(date: string, name: string): Promise<CheckinState>;
  toggleCheckin(date: string, name: string): Promise<CheckinState>;
  deleteMember(date: string, name: string): Promise<CheckinState>;
  renameMember(
    date: string,
    oldName: string,
    newName: string
  ): Promise<CheckinState>;
}

interface StoreData {
  members: string[];
  // key: `${date}:${name}` (예: "2026-07-16:철수")
  checkins: Record<string, CheckinStatus>;
}

const DATA_DIR = path.join(process.cwd(), "data");
const DATA_FILE = path.join(DATA_DIR, "store.json");

async function readData(): Promise<StoreData> {
  try {
    const raw = await fs.readFile(DATA_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    return {
      members: Array.isArray(parsed.members) ? parsed.members : [],
      checkins:
        parsed.checkins && typeof parsed.checkins === "object"
          ? parsed.checkins
          : {},
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { members: [], checkins: {} };
    }
    throw err;
  }
}

async function writeData(data: StoreData): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(DATA_FILE, JSON.stringify(data, null, 2), "utf-8");
}

function buildState(date: string, data: StoreData): CheckinState {
  const statuses: Record<string, DisplayStatus> = {};
  for (const name of data.members) {
    statuses[name] = data.checkins[`${date}:${name}`] ?? "unknown";
  }
  return { date, members: data.members, statuses, isWeekend: isWeekend(date) };
}

class FileCheckinStore implements CheckinStore {
  async getState(date: string): Promise<CheckinState> {
    const data = await readData();
    return buildState(date, data);
  }

  async addMember(date: string, name: string): Promise<CheckinState> {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error("이름을 입력해주세요.");
    }
    if (trimmed.length > 20) {
      throw new Error("이름은 20자 이하로 입력해주세요.");
    }

    const data = await readData();
    const alreadyExists = data.members.some(
      (m) => m.toLowerCase() === trimmed.toLowerCase()
    );
    if (alreadyExists) {
      throw new Error("이미 등록된 이름입니다.");
    }

    data.members.push(trimmed);
    await writeData(data);
    return buildState(date, data);
  }

  async toggleCheckin(date: string, name: string): Promise<CheckinState> {
    const data = await readData();
    if (!data.members.includes(name)) {
      throw new Error("등록되지 않은 회원입니다.");
    }

    const key = `${date}:${name}`;
    const current = data.checkins[key];
    data.checkins[key] = current === "in" ? "out" : "in";

    await writeData(data);
    return buildState(date, data);
  }

  async deleteMember(date: string, name: string): Promise<CheckinState> {
    const data = await readData();
    if (!data.members.includes(name)) {
      throw new Error("등록되지 않은 회원입니다.");
    }

    data.members = data.members.filter((m) => m !== name);
    const suffix = `:${name}`;
    for (const key of Object.keys(data.checkins)) {
      if (key.endsWith(suffix)) {
        delete data.checkins[key];
      }
    }

    await writeData(data);
    return buildState(date, data);
  }

  async renameMember(
    date: string,
    oldName: string,
    newName: string
  ): Promise<CheckinState> {
    const trimmed = newName.trim();
    if (!trimmed) {
      throw new Error("새 이름을 입력해주세요.");
    }
    if (trimmed.length > 20) {
      throw new Error("이름은 20자 이하로 입력해주세요.");
    }

    const data = await readData();
    if (!data.members.includes(oldName)) {
      throw new Error("등록되지 않은 회원입니다.");
    }
    const alreadyExists = data.members.some(
      (m) => m !== oldName && m.toLowerCase() === trimmed.toLowerCase()
    );
    if (alreadyExists) {
      throw new Error("이미 등록된 이름입니다.");
    }

    data.members = data.members.map((m) => (m === oldName ? trimmed : m));
    const oldSuffix = `:${oldName}`;
    const renamedCheckins: Record<string, CheckinStatus> = {};
    for (const [key, value] of Object.entries(data.checkins)) {
      if (key.endsWith(oldSuffix)) {
        const datePart = key.slice(0, key.length - oldSuffix.length);
        renamedCheckins[`${datePart}:${trimmed}`] = value;
      } else {
        renamedCheckins[key] = value;
      }
    }
    data.checkins = renamedCheckins;

    await writeData(data);
    return buildState(date, data);
  }
}

// Vercel에서 Upstash Redis(Marketplace 연동)를 붙이면 자동으로 주입되는 환경변수.
// 표준 이름(UPSTASH_REDIS_REST_*)을 우선 사용하고, Vercel KV 연동이 붙여주는
// 이름(KV_REST_API_*)도 fallback으로 지원한다.
const REDIS_URL =
  process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
const REDIS_TOKEN =
  process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;

const REDIS_STORE_KEY = "squash-checkin-store";

class RedisCheckinStore implements CheckinStore {
  private redis: Redis;

  constructor(url: string, token: string) {
    this.redis = new Redis({ url, token });
  }

  private async readData(): Promise<StoreData> {
    const raw = await this.redis.get<string>(REDIS_STORE_KEY);
    if (!raw) {
      return { members: [], checkins: {} };
    }
    // @upstash/redis는 저장된 값이 JSON으로 파싱 가능하면 자동으로 객체를
    // 반환하기도 하므로, 문자열/객체 둘 다 방어적으로 처리한다.
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return {
      members: Array.isArray(parsed.members) ? parsed.members : [],
      checkins:
        parsed.checkins && typeof parsed.checkins === "object"
          ? parsed.checkins
          : {},
    };
  }

  private async writeData(data: StoreData): Promise<void> {
    await this.redis.set(REDIS_STORE_KEY, JSON.stringify(data));
  }

  async getState(date: string): Promise<CheckinState> {
    const data = await this.readData();
    return buildState(date, data);
  }

  async addMember(date: string, name: string): Promise<CheckinState> {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error("이름을 입력해주세요.");
    }
    if (trimmed.length > 20) {
      throw new Error("이름은 20자 이하로 입력해주세요.");
    }

    const data = await this.readData();
    const alreadyExists = data.members.some(
      (m) => m.toLowerCase() === trimmed.toLowerCase()
    );
    if (alreadyExists) {
      throw new Error("이미 등록된 이름입니다.");
    }

    data.members.push(trimmed);
    await this.writeData(data);
    return buildState(date, data);
  }

  async toggleCheckin(date: string, name: string): Promise<CheckinState> {
    const data = await this.readData();
    if (!data.members.includes(name)) {
      throw new Error("등록되지 않은 회원입니다.");
    }

    const key = `${date}:${name}`;
    const current = data.checkins[key];
    data.checkins[key] = current === "in" ? "out" : "in";

    await this.writeData(data);
    return buildState(date, data);
  }

  async deleteMember(date: string, name: string): Promise<CheckinState> {
    const data = await this.readData();
    if (!data.members.includes(name)) {
      throw new Error("등록되지 않은 회원입니다.");
    }

    data.members = data.members.filter((m) => m !== name);
    const suffix = `:${name}`;
    for (const key of Object.keys(data.checkins)) {
      if (key.endsWith(suffix)) {
        delete data.checkins[key];
      }
    }

    await this.writeData(data);
    return buildState(date, data);
  }

  async renameMember(
    date: string,
    oldName: string,
    newName: string
  ): Promise<CheckinState> {
    const trimmed = newName.trim();
    if (!trimmed) {
      throw new Error("새 이름을 입력해주세요.");
    }
    if (trimmed.length > 20) {
      throw new Error("이름은 20자 이하로 입력해주세요.");
    }

    const data = await this.readData();
    if (!data.members.includes(oldName)) {
      throw new Error("등록되지 않은 회원입니다.");
    }
    const alreadyExists = data.members.some(
      (m) => m !== oldName && m.toLowerCase() === trimmed.toLowerCase()
    );
    if (alreadyExists) {
      throw new Error("이미 등록된 이름입니다.");
    }

    data.members = data.members.map((m) => (m === oldName ? trimmed : m));
    const oldSuffix = `:${oldName}`;
    const renamedCheckins: Record<string, CheckinStatus> = {};
    for (const [key, value] of Object.entries(data.checkins)) {
      if (key.endsWith(oldSuffix)) {
        const datePart = key.slice(0, key.length - oldSuffix.length);
        renamedCheckins[`${datePart}:${trimmed}`] = value;
      } else {
        renamedCheckins[key] = value;
      }
    }
    data.checkins = renamedCheckins;

    await this.writeData(data);
    return buildState(date, data);
  }
}

// 앱 전체에서 공유하는 store 인스턴스.
// Vercel에서 Upstash Redis 연동 환경변수가 있으면 RedisCheckinStore를,
// 없으면(로컬 개발 등) 기존 FileCheckinStore를 사용한다.
export const store: CheckinStore =
  REDIS_URL && REDIS_TOKEN
    ? new RedisCheckinStore(REDIS_URL, REDIS_TOKEN)
    : new FileCheckinStore();
