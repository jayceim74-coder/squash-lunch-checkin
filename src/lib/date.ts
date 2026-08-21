// 한국 시간(Asia/Seoul) 기준 오늘 날짜를 "YYYY-MM-DD" 형태로 반환한다.
// 서버가 어느 시간대에서 돌아가든(Vercel은 UTC) 자정 기준 날짜 전환이
// 한국 기준으로 일어나도록 하기 위함.
export function getTodayDateKey(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());

  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") map[part.type] = part.value;
  }

  return `${map.year}-${map.month}-${map.day}`;
}

// "YYYY-MM-DD" 날짜 키가 토요일/일요일인지 판별한다.
export function isWeekend(dateKey: string): boolean {
  const [year, month, day] = dateKey.split("-").map(Number);
  const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return dayOfWeek === 0 || dayOfWeek === 6;
}
