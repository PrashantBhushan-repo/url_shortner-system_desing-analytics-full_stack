import { DETERMINISTIC_EVALUATOR } from './deterministic.js';

const n = value => Number(value ?? 0);
const DAY = 86_400_000;

/**
 * Aggregate quality report for a recent window. Counts and rates only:
 * no question/answer text, no user identifiers, so it is safe to paste into a ticket.
 *
 * Read it as a triage list, not a verdict: deterministic checks measure rule
 * compliance, and thumbs-down is a signal, not proof that an answer was wrong.
 */
export async function evaluationReport(db, { days = 7, evaluator = DETERMINISTIC_EVALUATOR, now = new Date() } = {}) {
  const since = new Date(now.getTime() - Math.min(Math.max(days, 1), 90) * DAY);
  const [status, tags, routes, votes] = await Promise.all([
    db.$queryRaw`SELECT status, count(*)::int AS total, avg(score)::float AS avg_score FROM "AssistantEvaluation"
      WHERE evaluator = ${evaluator} AND created_at > ${since} GROUP BY status`,
    db.$queryRaw`SELECT tag, count(*)::int AS total FROM "AssistantEvaluation", unnest(tags) AS tag
      WHERE evaluator = ${evaluator} AND created_at > ${since} GROUP BY tag ORDER BY total DESC, tag`,
    db.$queryRaw`SELECT coalesce(answer_code, '-') AS code, coalesce(answer_tool, '-') AS tool, count(*)::int AS total,
        count(*) FILTER (WHERE status = 'FAIL')::int AS failed
      FROM "AssistantEvaluation" WHERE evaluator = ${evaluator} AND created_at > ${since}
      GROUP BY 1, 2 HAVING count(*) FILTER (WHERE status = 'FAIL') > 0 ORDER BY failed DESC, total DESC LIMIT 10`,
    db.$queryRaw`SELECT rating, coalesce(reason, 'none') AS reason, count(*)::int AS total FROM "AssistantFeedback"
      WHERE updated_at > ${since} GROUP BY 1, 2 ORDER BY total DESC`,
  ]);
  const by = name => n(status.find(row => row.status === name)?.total);
  const evaluated = by('PASS') + by('FAIL') + by('ERROR');
  const up = votes.filter(row => row.rating === 'up').reduce((sum, row) => sum + n(row.total), 0);
  const down = votes.filter(row => row.rating === 'down').reduce((sum, row) => sum + n(row.total), 0);
  return {
    windowDays: days, evaluator, since: since.toISOString(), evaluated,
    passRate: evaluated ? by('PASS') / evaluated : null, failed: by('FAIL'), errors: by('ERROR'),
    tags: tags.map(row => ({ tag: row.tag, total: n(row.total) })),
    worstRoutes: routes.map(row => ({ code: row.code, tool: row.tool, failed: n(row.failed), total: n(row.total) })),
    feedback: { up, down, downRate: up + down ? down / (up + down) : null, reasons: votes.filter(row => row.rating === 'down').map(row => ({ reason: row.reason, total: n(row.total) })) },
    note: 'Deterministic checks measure rule compliance, not factual correctness. Thumbs-down is a signal, not proof an answer was wrong.',
  };
}

export function formatReport(report) {
  const pct = value => (value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`);
  const lines = [
    `Assistant quality report — last ${report.windowDays} days (${report.evaluator})`,
    `Evaluated: ${report.evaluated}   Pass rate: ${pct(report.passRate)}   Failed: ${report.failed}   Errors: ${report.errors}`,
    `Feedback: ${report.feedback.up} up / ${report.feedback.down} down (down rate ${pct(report.feedback.downRate)})`,
    '', 'Signals (tags):', ...(report.tags.length ? report.tags.map(item => `  ${item.tag.padEnd(18)} ${item.total}`) : ['  none']),
    '', 'Routes with failures:', ...(report.worstRoutes.length ? report.worstRoutes.map(item => `  ${item.code.padEnd(22)} tool=${item.tool.padEnd(16)} ${item.failed}/${item.total} failed`) : ['  none']),
    '', 'Thumbs-down reasons:', ...(report.feedback.reasons.length ? report.feedback.reasons.map(item => `  ${item.reason.padEnd(18)} ${item.total}`) : ['  none']),
    '', report.note,
  ];
  return lines.join('\n');
}
