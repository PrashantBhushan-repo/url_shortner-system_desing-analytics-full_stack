// A7 (docs/assistant/IMPROVEMENT_PLAN.md): ASSISTANT_TOOL_NARRATION=auto narrates only questions that need
// interpretation; plain fact lookups are answered by the deterministic template with no LLM call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { needsNarration, synthesizeToolResult, toolResultMessage } from '../src/assistant/responses/toolResult.js';

const analytics = { link: { shortCode: 'abc' }, range: 'last 7 days', metrics: { overview: { totalClicks: 1234, uniqueClicks: 89, qrScans: 3 } } };
const counting = () => { const p = { calls: 0, async synthesizeToolResult() { p.calls++; return 'Clicks rose this week, mostly from QR scans.'; } }; return p; };
const ctx = { requestId: '00000000-0000-4000-8000-000000000000', actorHash: 'a'.repeat(64) };

test('fact lookups do not need narration', () => {
  for (const q of ['How many clicks did abc get?', 'What plan am I on?', 'List my links', 'show analytics for abc last 7 days', 'top links'])
    assert.equal(needsNarration(q), false, q);
});

test('interpretation, comparison and advice do', () => {
  for (const q of ['Why did my clicks drop?', 'Compare abc vs xyz', 'Which plan is better for me?', 'Explain these analytics', 'How can I improve my click rate?', 'Summarize my top links', 'what does this mean'])
    assert.equal(needsNarration(q), true, q);
});

test('auto mode: a fact lookup returns the template and never calls the provider', async () => {
  const p = counting();
  const message = await synthesizeToolResult('getLinkAnalytics', analytics, 'How many clicks did abc get?', p, ctx, { mode: 'auto' });
  assert.equal(message, toolResultMessage('getLinkAnalytics', analytics));
  assert.equal(p.calls, 0);
});

test('auto mode: an interpretive question is narrated', async () => {
  const p = counting();
  const message = await synthesizeToolResult('getLinkAnalytics', analytics, 'Why did abc get more clicks this week?', p, ctx, { mode: 'auto' });
  assert.equal(p.calls, 1);
  assert.match(message, /QR scans/);
});

test('default mode keeps the old behaviour (narrate every read tool); writes are never narrated', async () => {
  const p = counting();
  await synthesizeToolResult('getLinkAnalytics', analytics, 'How many clicks did abc get?', p, ctx);
  assert.equal(p.calls, 1);
  await synthesizeToolResult('createShortLink', { status: 'completed', link: { shortCode: 'abc' } }, 'Why not create a link', p, ctx, { mode: 'auto' });
  assert.equal(p.calls, 1);
});
