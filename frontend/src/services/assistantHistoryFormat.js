// Date labels for the assistant conversation history panel.
export const DAY = 86_400_000;

/** Group label by last activity, like professional chat apps. */
export function historyGroup(updatedAt, now = Date.now()) {
  const time = Date.parse(updatedAt);
  if (!Number.isFinite(time)) return 'Older';
  const startOfToday = new Date(now); startOfToday.setHours(0, 0, 0, 0);
  if (time >= startOfToday.getTime()) return 'Today';
  if (time >= startOfToday.getTime() - DAY) return 'Yesterday';
  if (time >= startOfToday.getTime() - 7 * DAY) return 'Previous 7 days';
  if (time >= startOfToday.getTime() - 30 * DAY) return 'Previous 30 days';
  return 'Older';
}

/** "Expires in 3 days" — whole days, never negative. */
export function expiryLabel(expiresAt, now = Date.now()) {
  const left = Date.parse(expiresAt) - now;
  if (!Number.isFinite(left)) return '';
  if (left < DAY) return 'Expires today';
  const days = Math.ceil(left / DAY);
  return `Expires in ${days} day${days === 1 ? '' : 's'}`;
}

export const relativeTime = (value, now = Date.now()) => {
  const minutes = Math.round((now - Date.parse(value)) / 60000);
  if (!Number.isFinite(minutes)) return '';
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)} h ago`;
  return new Date(value).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
};
