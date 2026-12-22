import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeAttendees,
  normalizeOpenQuestions,
  normalizeRecapData,
  normalizeTranscript,
} from '../src/utils/normalize-recap.js';
import { formatMeetingToMarkdown } from '../src/utils/formatters.js';
import type { MeetingRecapData } from '../src/types.js';

test('transcript: mọi tên trường AI từng trả về đều thành text', () => {
  for (const key of ['text', 'content', 'quote', 'statement', 'loi_thoai']) {
    const [segment] = normalizeTranscript([{ timestamp: '00:53', speaker: 'Dũng', [key]: 'Xin chào' }]);
    assert.equal(segment?.text, 'Xin chào', key);
    assert.equal(segment?.speaker, 'Dũng');
    assert.equal(segment?.timestamp, '00:53');
  }
});

test('transcript: text rỗng thì lấy trường khác, time thành timestamp', () => {
  const [segment] = normalizeTranscript([{ time: '01:00', speaker: 'A', text: '', content: 'Nội dung' }]);
  assert.equal(segment?.text, 'Nội dung');
  assert.equal(segment?.timestamp, '01:00');
});

test('transcript: chuỗi được giữ, dòng không có lời thoại bị bỏ', () => {
  assert.deepEqual(normalizeTranscript(['Một câu', null, { timestamp: '00:01', speaker: 'A' }]), [{ text: 'Một câu' }]);
  assert.deepEqual(normalizeTranscript(undefined), []);
});

test('câu hỏi mở: chuỗi thành object, giữ trường phụ', () => {
  assert.deepEqual(normalizeOpenQuestions(['Khi nào chốt?']), [{ question: 'Khi nào chốt?', owner: null }]);
  assert.deepEqual(normalizeOpenQuestions([{ question: 'Q', owner: 'Lan', context: 'C' }]), [
    { question: 'Q', owner: 'Lan', context: 'C' },
  ]);
});

test('người tham dự: object thành chuỗi đọc được', () => {
  assert.deepEqual(normalizeAttendees(['An', { name: 'Lộc', role: 'Trưởng phòng' }]), ['An', 'Lộc (Trưởng phòng)']);
});

test('chuẩn hoá lặp lại không đổi kết quả và Markdown không còn undefined', () => {
  const raw = {
    title: 'Họp', language: 'vi', executiveSummary: 'Tóm tắt', decisions: [], actionItems: [], topics: [],
    attendees: [{ name: 'Lộc', role: 'HR' }],
    openQuestions: ['Câu hỏi A'],
    transcript: [{ timestamp: '00:53', speaker: 'Dũng', content: 'Lời thoại B' }],
  } as unknown as MeetingRecapData;
  const once = normalizeRecapData(raw);
  assert.deepEqual(normalizeRecapData(once), once);
  const markdown = formatMeetingToMarkdown({ id: 'x', title: 'Họp', createdAt: '2026-12-22T03:00:00Z', recap: once });
  assert.match(markdown, /Câu hỏi A/);
  assert.match(markdown, /Lời thoại B/);
  assert.doesNotMatch(markdown, /undefined|\[object Object\]/);
});
