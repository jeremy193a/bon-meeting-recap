import fs from 'node:fs/promises';
import path from 'node:path';
import type { MeetingRecapData } from '../types.js';
import { normalizeRecapData } from '../utils/normalize-recap.js';
import { formatTimestamp, parseTimestamp } from '../utils/timestamp.js';
import { mergeRecapParts, processAudioToRecap, type ProcessAudioOptions, type RecapPart } from './agy.js';
import { cutAudio, probeDuration } from './audio.js';

/**
 * Bản ghi dài được cắt thành đoạn khoảng 20 phút rồi gộp lại: nghe cả file một lần thì AI thường
 * chỉ ghi phần đầu cuộc họp, còn file từ khoảng 3 giờ thì từ chối luôn.
 */
const SEGMENT_SECONDS = 20 * 60;
/** Mỗi đoạn lấn sang đoạn sau một chút để không mất câu nói bị cắt ngang. */
const OVERLAP_SECONDS = 10;
/** Lời thoại phải đi tới ít nhất phần này của đoạn, nếu không thì nghe lại. */
const MIN_COVERAGE = 0.7;
const MAX_LISTENS = 3;

export type AnalyzeRecordingOptions = ProcessAudioOptions & { workDir: string };

export interface LongAudioDeps {
  probe: typeof probeDuration;
  cut: typeof cutAudio;
  analyze: typeof processAudioToRecap;
  merge: typeof mergeRecapParts;
}

type Limiter = <T>(task: () => Promise<T>) => Promise<T>;

export function createLimiter(max: number): Limiter {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (task) => {
    // Người xong nhường thẳng chỗ cho người chờ đầu hàng nên running không đổi khi có người chờ.
    if (running >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else running += 1;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

// AGY chạy chung máy với dịch vụ khác nên cả server chỉ gọi tối đa 4 lượt AI cùng lúc; một cuộc họp
// chiếm tối đa 3 để người gửi bản ghi ngắn không phải chờ bản ghi vài tiếng xong hết.
const aiSlot = createLimiter(4);
const MAX_PARALLEL_SEGMENTS = 3;

const defaultDeps: LongAudioDeps = {
  probe: probeDuration,
  cut: cutAudio,
  analyze: processAudioToRecap,
  merge: mergeRecapParts,
};

function coverage(recap: MeetingRecapData, durationSeconds: number): number {
  const last = Math.max(0, ...(recap.transcript ?? []).map((line) => parseTimestamp(line.timestamp) ?? 0));
  return last / durationSeconds;
}

async function readCached(file: string): Promise<MeetingRecapData | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf-8')) as MeetingRecapData;
  } catch {
    return null;
  }
}

/** Nghe một đoạn. Lời thoại dừng quá sớm thì nghe lại và giữ lần phủ sát độ dài đoạn nhất. */
async function listen(options: ProcessAudioOptions, durationSeconds: number, deps: LongAudioDeps): Promise<MeetingRecapData> {
  let best: { recap: MeetingRecapData; gap: number } | null = null;
  for (let attempt = 1; attempt <= MAX_LISTENS; attempt++) {
    let recap: MeetingRecapData;
    try {
      recap = await aiSlot(() => deps.analyze(options));
    } catch (error) {
      if (best) break;
      throw error;
    }
    const covered = coverage(recap, durationSeconds);
    const gap = Math.abs(1 - covered);
    console.log(`[LongAudio] ${options.displayName}: covered ${Math.round(covered * 100)}% (listen ${attempt})`);
    if (!best || gap < best.gap) best = { recap, gap };
    if (covered >= MIN_COVERAGE && covered <= 1.05) break;
  }
  return best!.recap;
}

/** Các phần hiếm khi trùng việc, nên AI gộp mà còn dưới 70% số mục là đã làm rơi: dùng nguyên danh sách các phần. */
const MIN_KEPT = 0.7;

function keepItems<T>(merged: T[] | undefined, all: T[]): T[] {
  return merged && merged.length >= all.length * MIN_KEPT ? merged : all;
}

function combine(parts: RecapPart[], merged: MeetingRecapData, durationSeconds: number): MeetingRecapData {
  const all = <K extends keyof MeetingRecapData>(key: K) =>
    parts.flatMap(({ recap }) => (recap[key] ?? []) as NonNullable<MeetingRecapData[K]> & unknown[]);
  const actionItems = all('actionItems') as MeetingRecapData['actionItems'];
  const decisions = all('decisions') as string[];
  const topics = all('topics') as MeetingRecapData['topics'];
  console.log(
    `[LongAudio] merged ${parts.length} parts: actions ${actionItems.length} -> ${merged.actionItems.length}, decisions ${decisions.length} -> ${merged.decisions.length}, topics ${topics.length} -> ${merged.topics.length}`,
  );

  return normalizeRecapData({
    ...merged,
    durationEstimate: `${Math.round(durationSeconds / 60)} phút`,
    actionItems: keepItems(merged.actionItems, actionItems),
    decisions: keepItems(merged.decisions, decisions),
    topics: merged.topics.length ? merged.topics : topics,
    transcript: parts.flatMap(({ startSeconds, endSeconds, recap }) =>
      (recap.transcript ?? []).map((line) => {
        const at = parseTimestamp(line.timestamp);
        return at === null ? line : { ...line, timestamp: formatTimestamp(Math.min(startSeconds + at, endSeconds)) };
      })),
  });
}

export async function analyzeRecording(
  { workDir, ...options }: AnalyzeRecordingOptions,
  deps: LongAudioDeps = defaultDeps,
): Promise<MeetingRecapData> {
  const duration = await deps.probe(options.filePath);
  const total = duration ? Math.ceil(duration / SEGMENT_SECONDS) : 1;
  if (!duration || total === 1) return aiSlot(() => deps.analyze(options));

  await fs.mkdir(workDir, { recursive: true });
  const length = duration / total;
  const perMeeting = createLimiter(MAX_PARALLEL_SEGMENTS);
  let failure: unknown;

  const results = await Promise.all(Array.from({ length: total }, (_, index) => perMeeting(async () => {
    // Một đoạn đã hỏng thì cả việc sẽ báo lỗi: không mở thêm lượt AI mới, đoạn đang nghe thì để xong và giữ lại.
    if (failure) return null;
    try {
      const startSeconds = index * length;
      const endSeconds = startSeconds + length;
      const resultFile = path.join(workDir, `${index}-of-${total}.json`);
      const cached = await readCached(resultFile);
      if (cached) return { startSeconds, endSeconds, recap: cached };

      const filePath = path.join(workDir, `${index}-of-${total}.mp3`);
      await deps.cut(options.filePath, filePath, startSeconds, length + (index < total - 1 ? OVERLAP_SECONDS : 0));
      const recap = await listen({
        ...options,
        filePath,
        mimeType: 'audio/mp3',
        displayName: `Phần ${index + 1} trên ${total}`,
        segment: { index, total, durationSeconds: length },
      }, length, deps);
      await fs.writeFile(`${resultFile}.tmp`, JSON.stringify(recap), 'utf-8');
      await fs.rename(`${resultFile}.tmp`, resultFile);
      return { startSeconds, endSeconds, recap };
    } catch (error) {
      failure ??= error;
      return null;
    }
  })));
  if (failure) throw failure;

  const parts = results.filter((part) => part !== null);
  const merged = await aiSlot(() => deps.merge(parts, options, workDir));
  return combine(parts, merged, duration);
}
