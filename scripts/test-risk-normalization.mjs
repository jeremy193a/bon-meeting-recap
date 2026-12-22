import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { normalizeRisks, normalizeRecapData } from '../dist/utils/normalize-recap.js';
import { getMeeting } from '../dist/services/storage.js';
import { formatMeetingToMarkdown } from '../dist/utils/formatters.js';

assert.deepEqual(normalizeRisks(undefined), []);
assert.deepEqual(normalizeRisks(['Original risk', null, 0]), ['Original risk', '0']);
assert.deepEqual(normalizeRisks({ risk: 'Delay', impact: 'high', mitigation: 'Pilot' }),
  ['risk: Delay\nimpact: high\nmitigation: Pilot']);
assert.deepEqual(normalizeRisks([{ title: 'Cost', description: 'Retrofit', mitigation: 'Plan', extra: { a: 1 } }]),
  ['title: Cost\ndescription: Retrofit\nmitigation: Plan\nextra: {"a":1}']);
const original = { risks: [{ risk: 'Delay' }] };
assert.deepEqual(normalizeRecapData(original).risks, ['risk: Delay']);
assert.equal(typeof original.risks[0], 'object');

const app = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const escapeHtml = vm.runInNewContext(`(${app.match(/function escapeHtml\(str\) \{[\s\S]*?\n\}/)[0]})`);
assert.equal(escapeHtml(null), '');
assert.equal(escapeHtml(0), '0');
assert.equal(escapeHtml('<script>"&\''), '&lt;script&gt;&quot;&amp;&#039;');
assert.equal(escapeHtml({ risk: '<img>' }), '{&quot;risk&quot;:&quot;&lt;img&gt;&quot;}');

// Regression against the affected local meeting, if present. Read-only.
const id = 'd36d79e2-45f5-45a3-8033-bac32010ec31';
const meeting = await getMeeting(id, 290);
if (meeting) {
  assert.equal(meeting.title, 'MKT x BD x CS');
  assert.equal(meeting.recap.risks.length, 3);
  for (const risk of meeting.recap.risks) {
    assert.equal(typeof risk, 'string');
    assert.ok(risk.includes('mitigation:'));
    assert.doesNotThrow(() => escapeHtml(risk));
  }
  assert.ok(!formatMeetingToMarkdown(meeting).includes('[object Object]'));
  console.log('Affected meeting: all 3 structured risks render and export correctly.');
}
console.log('Risk normalization and HTML escaping regression tests passed.');
