// A country can have many city rows and the table is paginated. Prefer the API's
// complete country aggregation. Summing rows is a backward-compatible fallback.
export function mapCountryStats(report) {
  const counts = new Map();
  for (const row of report?.countries ?? report?.rows ?? []) {
    const country = String(row.country || '').trim().toUpperCase();
    const clicks = Number(row.clicks);
    if (!/^[A-Z]{2}$/.test(country) || !Number.isFinite(clicks) || clicks < 0) continue;
    counts.set(country, (counts.get(country) || 0) + clicks);
  }
  const total = Number(report?.totalClicks) || 0;
  return Object.fromEntries([...counts].map(([country, clicks]) => [country, { clicks, pct: total ? (clicks / total * 100).toFixed(1) : '0.0' }]));
}

export function activityPeak(series = []) {
  return series.reduce((peak, bucket) => Number(bucket.clicks) > Number(peak?.clicks || 0) ? bucket : peak, null);
}
