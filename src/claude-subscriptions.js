// -----------------------------------------------------------------------------
// Where each Claude subscription stands, from what the app already knows: no
// call to Claude or GitHub. A `claude setup-token` token cannot read its usage
// (percent of the 5-hour and weekly limits), so this says what was seen:
// the limit reached (and when it starts again, when Claude said it), the
// integrations where Claude works, the requests waiting in the queue.
// -----------------------------------------------------------------------------

// Whose token is in the repository: the person who sent it (« Jeton Claude », « Brancher
// Claude »), else the launcher; the shared token of Réglages otherwise.
export const subscriptionOf = (integ) => (integ.claudeTokenSource === 'personal' ? `user:${integ.claudeTokenBy?.id ?? integ.launchedBy?.id}` : 'shared');

// A note of the automatic loops older than this no longer says where Claude stands.
const FRESH_MS = 3 * 3600_000;
const WORKING = ['claude-working', 'claude-resumed', 'claude-resume-sent'];

/** Last thing the automatic loops saw for `integ`: { outcome, at, resetAt }, or null. */
function lastSeen(integ) {
  // Not published yet: the end of the first development; else a « Demander à Claude » request.
  const first = !integ.release && !integ.imported;
  const last = first ? integ.autopilot?.last : integ.featuresFinish?.last;
  if (!last?.outcome) return null;
  const resetAt = (first ? integ.autopilot?.limitResetAt : integ.featuresFinish?.limitResetAt) ?? null;
  return { outcome: last.outcome, at: last.at, resetAt };
}

/**
 * The subscriptions used by `integrations`, the limited ones first:
 * [{ key, shared, username, repos, working, queued, limited: { count, names, resetAt } | null }].
 */
export function claudeSubscriptions(integrations, now = Date.now()) {
  const subs = new Map();
  for (const integ of integrations) {
    if (integ.simulate || !integ.repoCreated || !integ.claude || !integ.claudeTokenSource) continue;
    const key = subscriptionOf(integ);
    if (!subs.has(key)) {
      const shared = key === 'shared';
      subs.set(key, { key, shared, username: shared ? null : (integ.claudeTokenBy?.username ?? integ.launchedBy?.username ?? null), repos: 0, working: 0, queued: 0, limited: null });
    }
    const sub = subs.get(key);
    sub.repos += 1;
    if (integ.featuresQueued) sub.queued += 1;
    const seen = lastSeen(integ);
    if (!seen) continue;
    const reset = seen.resetAt ? new Date(seen.resetAt).getTime() : null;
    const fresh = now - new Date(seen.at ?? 0).getTime() < FRESH_MS;
    if (WORKING.includes(seen.outcome) && fresh) sub.working += 1;
    // Limit reached: until the reset Claude gave; without one, as long as the loops still see it.
    if (seen.outcome === 'claude-limit' && (reset ? reset > now : fresh)) {
      sub.limited ??= { count: 0, names: [], resetAt: null };
      sub.limited.count += 1;
      if (sub.limited.names.length < 5) sub.limited.names.push(integ.displayName);
      if (reset && (!sub.limited.resetAt || reset > new Date(sub.limited.resetAt).getTime())) sub.limited.resetAt = new Date(reset).toISOString();
    }
  }
  return [...subs.values()].sort((a, b) => Boolean(b.limited) - Boolean(a.limited) || Number(b.shared) - Number(a.shared) || String(a.username).localeCompare(String(b.username)));
}
