// -----------------------------------------------------------------------------
// « Statistiques »: numbers computed from what the app already knows of its
// integrations (state.json). No call to GitHub.
// -----------------------------------------------------------------------------

const HOUR_MS = 3600_000;
const MONTHS = 12;

const monthOf = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;

/** First publication of an integration (ms): noted since 0.35; before, the date of its last version. */
export function publishedAt(integ) {
  const at = Date.parse(integ.publishedAt ?? integ.release?.at ?? '');
  return Number.isFinite(at) ? at : null;
}

function median(sorted) {
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * @param {object[]} integrations - state.integrations
 * @param {Date} now
 */
export function computeStats(integrations, now = new Date()) {
  const real = (integrations ?? []).filter((i) => !i.simulate && i.repoCreated);
  // Launched here: the whole way (launch, Claude, CI, publication) is known. Imported: only what came after.
  const launched = real.filter((i) => !i.imported);
  const published = real.filter((i) => i.release);
  const launchedPublished = launched.filter((i) => i.release && publishedAt(i));

  // The last 12 months, oldest first (months of the server's time zone).
  const months = [];
  for (let n = MONTHS - 1; n >= 0; n -= 1) {
    months.push({ month: monthOf(new Date(now.getFullYear(), now.getMonth() - n, 1)), launched: 0, published: 0 });
  }
  const byMonth = new Map(months.map((m) => [m.month, m]));
  for (const integ of launched) {
    const at = Date.parse(integ.createdAt ?? '');
    const month = Number.isFinite(at) ? byMonth.get(monthOf(new Date(at))) : null;
    if (month) month.launched += 1;
  }
  for (const integ of published) {
    const at = publishedAt(integ);
    if (at && byMonth.has(monthOf(new Date(at)))) byMonth.get(monthOf(new Date(at))).published += 1;
  }

  // From the launch to the first publication, in hours.
  const hours = launchedPublished
    .map((i) => (publishedAt(i) - Date.parse(i.createdAt)) / HOUR_MS)
    .filter((h) => Number.isFinite(h) && h >= 0)
    .sort((a, b) => a - b);
  const round = (h) => (h === null ? null : Math.round(h * 10) / 10);

  // The automatic end of development notes its requests to Claude: CI fixes and restarts.
  const piloted = launchedPublished.filter((i) => i.autopilot);
  const firstTry = piloted.filter((i) => !(i.autopilot.fixAsks > 0)).length;
  const followed = launched.filter((i) => i.autopilot);
  const resumes = followed.reduce((n, i) => n + (i.autopilot.resumes ?? 0), 0);
  const fixAsks = followed.reduce((n, i) => n + (i.autopilot.fixAsks ?? 0), 0);

  const people = new Map();
  for (const integ of launched) {
    const name = integ.launchedBy?.virtual ? null : integ.launchedBy?.username;
    if (!name) continue;
    if (!people.has(name)) people.set(name, { username: name, launched: 0, published: 0 });
    people.get(name).launched += 1;
    if (integ.release) people.get(name).published += 1;
  }

  return {
    totals: {
      integrations: real.length,
      launched: launched.length,
      imported: real.length - launched.length,
      published: published.length,
      developing: launched.filter((i) => !i.release).length,
      stopped: launched.filter((i) => !i.release && i.autopilot?.last?.outcome === 'claude-stopped').length,
      updates: real.filter((i) => i.featuresRequest?.at).length,
    },
    months,
    duration: {
      count: hours.length,
      medianHours: round(median(hours)),
      meanHours: round(hours.length ? hours.reduce((a, b) => a + b, 0) / hours.length : null),
      fastestHours: round(hours[0] ?? null),
      slowestHours: round(hours.at(-1) ?? null),
      // Published before the first publication date was noted: the date of the last version is used.
      approximate: launchedPublished.filter((i) => !i.publishedAt).length,
    },
    ci: { count: piloted.length, firstTry, rate: piloted.length ? Math.round((firstTry / piloted.length) * 100) : null, fixAsks },
    claude: {
      integrations: followed.length,
      resumes,
      perIntegration: followed.length ? Math.round((resumes / followed.length) * 10) / 10 : null,
      resumed: followed.filter((i) => i.autopilot.resumes > 0).length,
    },
    people: [...people.values()].sort((a, b) => b.launched - a.launched || a.username.localeCompare(b.username)),
    at: now.toISOString(),
  };
}
