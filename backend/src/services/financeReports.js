const monthStart = date => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
const monthOffset = (date, offset) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1));
const monthLabel = date => date.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });

// Signup baseline in M0; later cells measure subscription coverage at month end,
// or at now for the current month. One person counts once despite renewals.
export function subscriptionCohorts(users, now = new Date()) {
  const groups = new Map();
  for (const user of users) {
    const signup = monthStart(new Date(user.createdAt));
    const key = signup.getTime();
    if (!groups.has(key)) groups.set(key, { signup, users: [] });
    groups.get(key).users.push(user);
  }
  return [...groups.values()].sort((a,b) => a.signup - b.signup).slice(-6).map(group => {
    const row = { cohort: monthLabel(group.signup), size: group.users.length, m0: 100 };
    for (let offset = 1; offset <= 3; offset++) {
      const start = monthOffset(group.signup, offset);
      if (start > now) { row[`m${offset}`] = null; continue; }
      const at = new Date(Math.min(monthOffset(start, 1).getTime() - 1, now.getTime()));
      const retained = group.users.filter(user => user.subscriptions.some(sub => {
        if (new Date(sub.started_at) > at) return false;
        const ends = [];
        if (sub.current_period_end) ends.push(new Date(sub.current_period_end).getTime());
        if (sub.canceled_at && !sub.cancel_at_period_end) ends.push(new Date(sub.canceled_at).getTime());
        if (!ends.length) return ['ACTIVE','TRIALING'].includes(sub.status);
        return Math.min(...ends) > at.getTime();
      })).length;
      row[`m${offset}`] = Math.round(retained / group.users.length * 100);
    }
    return row;
  });
}

export function capturedPaymentEntity(payload = {}) {
  return payload?.payload?.payment?.entity || payload?.payment?.entity || payload?.entity || {};
}

// Use confirmed refund records and captured refund notifications, never the
// purchase date. Refund IDs deduplicate retries and ledger/webhook overlap.
export function refundTimeline(records, events, payments, now = new Date()) {
  const months = new Map();
  for (let i = 11; i >= 0; i--) months.set(monthLabel(monthOffset(now, -i)), 0);
  const confirmed = new Map();
  const internalIds = new Map(payments.map(payment => [payment.gateway_payment_id, payment.id]));
  for (const event of events) {
    const entity = event.payload?.payload?.refund?.entity || event.payload?.refund?.entity || event.payload?.entity;
    if (!entity?.id || !Number.isSafeInteger(entity.amount) || entity.amount <= 0) continue;
    const date = new Date(event.received_at);
    if (!Number.isFinite(date.getTime())) continue;
    const prior = confirmed.get(entity.id);
    if (!prior || date < prior.date) confirmed.set(entity.id, { amount: entity.amount, date, paymentId: internalIds.get(entity.payment_id) });
  }
  for (const record of records) {
    if (!record.processed_at || !Number.isSafeInteger(record.amount) || record.amount <= 0) continue;
    const key = record.gateway_refund_id || `local:${record.id}`;
    const date = new Date(record.processed_at);
    const prior = confirmed.get(key);
    confirmed.set(key, { amount: record.amount, date: prior && prior.date < date ? prior.date : date, paymentId: record.payment_id });
  }
  const attributed = new Map();
  for (const value of confirmed.values()) {
    if (value.paymentId) attributed.set(value.paymentId, (attributed.get(value.paymentId) || 0) + value.amount);
    const month = monthLabel(value.date);
    if (months.has(month)) months.set(month, months.get(month) + value.amount);
  }
  return {
    refunds: [...months].map(([month, refunded]) => ({ month, refunded })),
    refundReporting: {
      dateBasis: 'First confirmed refund timestamp (UTC); webhook receipt for provider-dashboard refunds.',
      unattributedAmount: payments.reduce((sum, payment) => sum + Math.max(0, payment.refunded_amount - (attributed.get(payment.id) || 0)), 0),
    },
  };
}
