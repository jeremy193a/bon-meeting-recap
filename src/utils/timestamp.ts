/** Đọc mốc "mm:ss" hoặc "h:mm:ss" (kể cả "01:20 - 01:45", lấy mốc đầu) thành giây. */
export function parseTimestamp(value: string | undefined): number | null {
  const match = /(\d+):(\d{1,2})(?::(\d{1,2}))?/.exec(value ?? '');
  if (!match) return null;
  const [, a, b, c] = match;
  return c === undefined ? Number(a) * 60 + Number(b) : Number(a) * 3600 + Number(b) * 60 + Number(c);
}

export function formatTimestamp(totalSeconds: number): string {
  const total = Math.max(0, Math.round(totalSeconds));
  const hours = Math.floor(total / 3600);
  const minutes = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const seconds = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${minutes}:${seconds}` : `${minutes}:${seconds}`;
}
