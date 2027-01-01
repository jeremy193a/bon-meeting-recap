import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { analyzeRecording, createLimiter, type LongAudioDeps } from '../src/services/long-audio.js';
import type { MeetingRecapData } from '../src/types.js';
import { formatTimestamp, parseTimestamp } from '../src/utils/timestamp.js';

let root = '';
before(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'recap-long-')); });
after(() => fs.rm(root, { recursive: true, force: true }));

const recap = (patch: Partial<MeetingRecapData> = {}): MeetingRecapData => ({
  title: 'Họp', language: 'vi', executiveSummary: 'Tóm tắt', decisions: [], actionItems: [], topics: [], transcript: [], ...patch,
});
const item = (task: string) => ({ task, assignee: null, dueDate: null, priority: 'medium' as const });
const line = (timestamp: string) => ({ timestamp, text: `câu ${timestamp}` });

/** AI giả: đếm lượt nghe từng đoạn, trả lời theo hàm `hear`. */
function setup(duration: number | null, hear: (index: number, listen: number) => MeetingRecapData | Error) {
  const workDir = path.join(root, String(Math.random()));
  const listens: number[] = [];
  const cuts: Array<[number, number]> = [];
  let merges = 0;
  let mergeResult: MeetingRecapData | Error = recap({ title: 'Cả cuộc họp' });
  const deps: LongAudioDeps = {
    probe: async () => duration,
    cut: async (_in, _out, start, length) => { cuts.push([start, length]); },
    analyze: async ({ segment }) => {
      const index = segment?.index ?? 0;
      listens[index] = (listens[index] ?? 0) + 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      const result = hear(index, listens[index]);
      if (result instanceof Error) throw result;
      return result;
    },
    merge: async () => {
      merges += 1;
      if (mergeResult instanceof Error) throw mergeResult;
      return mergeResult;
    },
  };
  return {
    workDir, listens, cuts, merges: () => merges, setMerge: (value: MeetingRecapData | Error) => { mergeResult = value; },
    run: () => analyzeRecording({ filePath: 'hop.mp3', mimeType: 'audio/mp3', workDir }, deps),
  };
}

test('họp ngắn hoặc không đo được độ dài: nghe một lần như trước', async () => {
  for (const duration of [1200, null]) {
    const s = setup(duration, () => recap({ title: 'Ngắn' }));
    assert.equal((await s.run()).title, 'Ngắn');
    assert.deepEqual([s.listens, s.cuts.length, s.merges()], [[1], 0, 0]);
    await assert.rejects(fs.stat(s.workDir));
  }
});

test('họp dài: cắt phủ kín cả file, lời thoại mang mốc giờ của cả cuộc họp', async () => {
  const s = setup(4500, (index) => recap({ actionItems: [item(`việc ${index}`)], transcript: [line('00:05'), line('18:00'), { text: 'không mốc' }] }));
  s.setMerge(recap({ title: 'Cả cuộc họp', actionItems: [0, 1, 2, 3].map((i) => item(`việc ${i}`)) }));
  const result = await s.run();
  assert.deepEqual(s.cuts, [[0, 1135], [1125, 1135], [2250, 1135], [3375, 1125]]);
  assert.equal(result.title, 'Cả cuộc họp');
  assert.equal(result.durationEstimate, '75 phút');
  assert.equal(result.actionItems.length, 4);
  assert.deepEqual(
    result.transcript!.map((l) => l.timestamp),
    ['00:05', '18:00', undefined, '18:50', '36:45', undefined, '37:35', '55:30', undefined, '56:20', '1:14:15', undefined],
  );
});

test('đoạn nghe dở thì nghe lại, vẫn dở thì giữ lần tốt nhất', async () => {
  const s = setup(2400, (index, listen) =>
    recap({ transcript: [line(index === 0 ? (listen === 1 ? '03:00' : '19:00') : ['02:00', '09:00', '04:00'][listen - 1]!)] }));
  const result = await s.run();
  assert.deepEqual(s.listens, [2, 3]);
  assert.deepEqual(result.transcript!.map((l) => l.timestamp), ['19:00', '29:00']);
});

test('đã nghe được mà lần nghe lại bị lỗi thì vẫn dùng lần trước', async () => {
  const s = setup(2400, (_index, listen) => (listen === 1 ? recap({ transcript: [line('03:00')] }) : new Error('hết lượt')));
  assert.equal((await s.run()).transcript!.length, 2);
});

test('một đoạn hỏng: báo lỗi, không mở thêm lượt AI; thử lại chỉ làm phần còn thiếu', async () => {
  let broken = true;
  const s = setup(7200, (index) => (index === 1 && broken ? new Error('AI hỏng') : recap({ transcript: [line('19:30')] })));
  await assert.rejects(s.run(), /AI hỏng/);
  assert.deepEqual(s.listens, [1, 1, 1]);
  assert.equal(s.merges(), 0);

  broken = false;
  s.setMerge(new Error('gộp hỏng'));
  await assert.rejects(s.run(), /gộp hỏng/);
  s.setMerge(recap({ title: 'Xong' }));
  assert.equal((await s.run()).title, 'Xong');
  assert.deepEqual(s.listens, [1, 2, 1, 1, 1, 1]);
});

test('AI gộp còn dưới 70% số việc thì giữ nguyên danh sách các phần', async () => {
  const s = setup(2400, (index) => recap({
    actionItems: [item(`a${index}`), item(`b${index}`)], decisions: [`q${index}`, `r${index}`], topics: [{ title: 't', summary: '', keyPoints: [] }],
    transcript: [line('19:00')],
  }));
  s.setMerge(recap({ actionItems: [item('còn một'), item('còn hai')], decisions: ['q0', 'r0', 'gộp trùng'] }));
  const result = await s.run();
  assert.deepEqual(result.actionItems.map((a) => a.task), ['a0', 'b0', 'a1', 'b1']);
  assert.deepEqual(result.decisions, ['q0', 'r0', 'gộp trùng']);
  assert.equal(result.topics.length, 2);
});

test('giới hạn số lượt chạy cùng lúc, lượt lỗi vẫn trả chỗ', async () => {
  const limit = createLimiter(2);
  let now = 0;
  let peak = 0;
  const results = await Promise.allSettled(Array.from({ length: 9 }, (_, i) => limit(async () => {
    peak = Math.max(peak, ++now);
    await new Promise((resolve) => setTimeout(resolve, 2));
    now -= 1;
    if (i % 2) throw new Error('x');
  })));
  assert.equal(peak, 2);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 5);
});

test('đọc và ghi mốc thời gian', () => {
  assert.deepEqual(['01:20', '75:03', '1:02:03', '01:20 - 01:45', '[00:07]', 'đầu buổi', undefined].map(parseTimestamp), [80, 4503, 3723, 80, 7, null, null]);
  assert.deepEqual([7, 4503, 3600].map(formatTimestamp), ['00:07', '1:15:03', '1:00:00']);
});
