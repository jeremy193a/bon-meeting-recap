import type { MeetingRecapData, MeetingTranscriptSegment, OpenQuestion } from '../types.js';

type LooseRecord = Record<string, unknown>;

// Field names the AI has been seen using (or is likely to use) instead of the schema's.
const TEXT_KEYS = ['text', 'content', 'statement', 'quote', 'utterance', 'message', 'summary'];
const TIMESTAMP_KEYS = ['timestamp', 'time', 'startTime', 'start'];
const SPEAKER_KEYS = ['speaker', 'speakerName', 'name'];
const QUESTION_KEYS = ['question', 'text', 'content', 'title', 'description'];
const OWNER_KEYS = ['owner', 'assignee'];

function toEntries(value: unknown): unknown[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function isRecord(value: unknown): value is LooseRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  return typeof value === 'number' ? String(value) : '';
}

function pick(entry: LooseRecord, keys: string[]): string {
  for (const key of keys) {
    const text = toText(entry[key]);
    if (text) return text;
  }
  return '';
}

/** Longest string under a key we do not recognise, so a new AI field name never hides content. */
function longestUnknownText(entry: LooseRecord, knownKeys: string[]): string {
  return Object.entries(entry)
    .filter(([key, value]) => !knownKeys.includes(key) && typeof value === 'string')
    .map(([, value]) => toText(value))
    .reduce((longest, text) => (text.length > longest.length ? text : longest), '');
}

/** AI may return structured risks even though the recap schema requires strings. */
export function normalizeRisks(value: unknown): string[] {
  return toEntries(value).map((entry): string => {
    if (entry == null) return '';
    if (typeof entry !== 'object') return String(entry);
    // Keep every field (including unfamiliar AI-generated fields), not [object Object].
    return Object.entries(entry)
      .filter(([, content]) => content != null && content !== '')
      .map(([key, content]) => `${key}: ${typeof content === 'object' ? JSON.stringify(content) : String(content)}`)
      .join('\n');
  }).filter(Boolean);
}

/** AI names the spoken text inconsistently (content, quote, statement...); expose it as `text`. */
export function normalizeTranscript(value: unknown): MeetingTranscriptSegment[] {
  return toEntries(value).flatMap((entry): MeetingTranscriptSegment[] => {
    if (!isRecord(entry)) {
      const text = toText(entry);
      return text ? [{ text }] : [];
    }
    const text = pick(entry, TEXT_KEYS)
      || longestUnknownText(entry, [...TIMESTAMP_KEYS, ...SPEAKER_KEYS]);
    if (!text) return [];
    const timestamp = pick(entry, TIMESTAMP_KEYS);
    const speaker = pick(entry, SPEAKER_KEYS);
    // Original fields are kept: saving a legacy record must not lose data.
    return [{
      ...entry,
      ...(timestamp ? { timestamp } : {}),
      ...(speaker ? { speaker } : {}),
      text,
    }];
  });
}

/** AI often returns open questions as plain strings instead of { question, owner }. */
export function normalizeOpenQuestions(value: unknown): OpenQuestion[] {
  return toEntries(value).flatMap((entry): OpenQuestion[] => {
    if (!isRecord(entry)) {
      const question = toText(entry);
      return question ? [{ question, owner: null }] : [];
    }
    const question = pick(entry, QUESTION_KEYS) || longestUnknownText(entry, OWNER_KEYS);
    if (!question) return [];
    return [{ ...entry, question, owner: pick(entry, OWNER_KEYS) || null }];
  });
}

/** AI may return attendees as { name, role, organization } instead of strings. */
export function normalizeAttendees(value: unknown): string[] {
  return toEntries(value).map((entry): string => {
    if (!isRecord(entry)) return toText(entry);
    const name = pick(entry, ['name', 'fullName', 'speaker']);
    const details = Object.entries(entry)
      .map(([, content]) => toText(content))
      .filter((text) => text && text !== name)
      .join(', ');
    if (!name) return details;
    return details ? `${name} (${details})` : name;
  }).filter(Boolean);
}

/** Also applied on read so legacy records work without rewriting user files. */
export function normalizeRecapData(recap: MeetingRecapData): MeetingRecapData {
  return {
    ...recap,
    attendees: normalizeAttendees(recap.attendees),
    openQuestions: normalizeOpenQuestions(recap.openQuestions),
    risks: normalizeRisks(recap.risks),
    transcript: normalizeTranscript(recap.transcript),
  };
}
