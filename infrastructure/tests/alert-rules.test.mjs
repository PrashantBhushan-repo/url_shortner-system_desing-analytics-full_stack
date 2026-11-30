import assert from 'node:assert/strict';
import { test } from 'node:test';
import { alertChecks, alertThresholds } from '../observability/alert-rules.mjs';

test('threshold overrides are bounded, typed and validated before provisioning', () => {
  assert.equal(alertThresholds().redirectP95Seconds, 0.25);
  assert.equal(alertThresholds('{"redirectP95Seconds":0.5}').redirectP95Seconds, 0.5);
  for (const value of ['[]', 'null', '{"unknown":1}', '{"httpMinRequests":"100"}', '{"windowMinutes":0}', '{"windowMinutes":61}', '{"failedJobs":0.5}', '{"redirectP95Seconds":-1}', '{"httpErrorRatio":1}', '{"httpMinErrors":101}']) {
    assert.throws(() => alertThresholds(value), undefined, value);
  }
  assert.throws(() => alertChecks('production"} or vector(1)'));
});

test('tuned rules preserve resource identities and separate retries from failed-state jobs', () => {
  const rules = alertChecks('production');
  assert.equal(rules.length, 21);
  assert.equal(new Set(rules.map(rule => rule[0])).size, 21);
  const failures = rules.find(rule => rule[0] === 'queue-errors');
  assert.match(failures[2], /state="failed"/);
  assert.doesNotMatch(failures[2], /pburls_queue_jobs_total/);
  assert.match(failures[2], /pburls_queue_poll_success/);
  assert.equal(failures[4], '5m');
  const errors = rules.find(rule => rule[0] === 'server-errors');
  assert.match(errors[2], /clamp_min/);
  assert.match(errors[2], />= 100/);
  assert.match(errors[2], />= 5/);
  const latency = rules.find(rule => rule[0] === 'redirect-slow');
  assert.match(latency[2], /_count/);
  const backlog = rules.find(rule => rule[0] === 'queue-backlog');
  assert.match(backlog[2], /time\(\) - /);
  assert.match(backlog[2], /timestamp_seconds/);
  assert.match(backlog[2], /and on\(queue\)/);
  assert.equal(backlog[4], '2m');
});

test('assistant rules use bounded metrics, minimum samples and honest wording', () => {
  const rules = new Map(alertChecks('production').map(rule => [rule[0], rule]));
  const errors = rules.get('assistant-errors');
  assert.match(errors[2], /stage="total",outcome="error"/);
  assert.match(errors[2], /clamp_min/);
  assert.match(errors[2], />= 20/);
  assert.equal(errors[3], '$A > 0.1');
  assert.match(rules.get('assistant-slow')[2], /histogram_quantile\(0\.95/);
  assert.equal(rules.get('assistant-slow')[3], '$A > 10');
  assert.match(rules.get('assistant-unknown')[2], /status="unknown"/);
  const spend = rules.get('assistant-spend');
  assert.match(spend[2], /estimated_cost_micros_total/);
  assert.match(spend[5], /not a provider invoice/);
  const feedback = rules.get('assistant-feedback');
  assert.match(feedback[2], /rating="down"/);
  assert.match(feedback[5], /not proof/);
  for (const [, , expr] of rules.values()) assert.doesNotMatch(expr, /user|conversation|question/i, 'no high-cardinality identifiers in queries');
});

test('assistant thresholds are validated and tunable', () => {
  assert.equal(alertThresholds('{"assistantP95Seconds":20}').assistantP95Seconds, 20);
  for (const value of ['{"assistantErrorRatio":1}', '{"assistantNegativeFeedbackRatio":1.5}', '{"assistantMinRequests":0.5}', '{"assistantCostMicrosPerHour":-1}', '{"assistantMinFeedback":"10"}']) {
    assert.throws(() => alertThresholds(value), undefined, value);
  }
});

test('every provisioned rule UID fits Grafana\'s 40-character limit in every environment', () => {
  for (const environment of ['development', 'production', 'test']) {
    for (const [name] of alertChecks(environment)) assert.ok(`pburls-${name}-${environment}`.length <= 40, `${name} (${environment}) UID is too long`);
  }
});
