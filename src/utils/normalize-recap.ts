import type { MeetingRecapData } from '../types.js';

/** AI may return structured risks even though the recap schema requires strings. */
export function normalizeRisks(value: unknown): string[] {
  if (value == null) return [];
  const entries = Array.isArray(value) ? value : [value];
  return entries.map((entry): string => {
    if (entry == null) return '';
    if (typeof entry !== 'object') return String(entry);
    // Keep every field (including unfamiliar AI-generated fields), not [object Object].
    return Object.entries(entry)
      .filter(([, content]) => content != null && content !== '')
      .map(([key, content]) => `${key}: ${typeof content === 'object' ? JSON.stringify(content) : String(content)}`)
      .join('\n');
  }).filter(Boolean);
}

/** Also applied on read so legacy records work without rewriting user files. */
export function normalizeRecapData(recap: MeetingRecapData): MeetingRecapData {
  return { ...recap, risks: normalizeRisks(recap.risks) };
}
