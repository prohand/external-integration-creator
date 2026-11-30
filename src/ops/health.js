// -----------------------------------------------------------------------------
// Health of the app, for Docker (/healthz) and a monitoring tool (/metrics, in
// the Prometheus text format): background loops, GitHub calls and quotas,
// alerts, backups. Nothing secret: a token is only ever shown as its fingerprint.
// -----------------------------------------------------------------------------

export class Health {
  constructor() {
    this.startedAt = Date.now();
    this.loops = new Map(); // name -> { runs, errors, lastAt (ms), lastError }
  }

  loop(name) {
    if (!this.loops.has(name)) this.loops.set(name, { runs: 0, errors: 0, lastAt: null, lastError: null });
    return this.loops.get(name);
  }

  /** Runs one pass of a background loop and notes how it went. */
  async track(name, fn) {
    const loop = this.loop(name);
    try {
      const result = await fn();
      loop.lastError = null;
      return result;
    } catch (err) {
      loop.errors += 1;
      loop.lastError = err.message;
      throw err;
    } finally {
      loop.runs += 1;
      loop.lastAt = Date.now();
    }
  }

  /** Every later call of obj[method]() is tracked as one pass of `name`. */
  wrap(name, obj, method) {
    const original = obj[method].bind(obj);
    this.loop(name);
    obj[method] = (...args) => this.track(name, () => original(...args));
  }
}

const escapeLabel = (value) => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');

/**
 * Prometheus text of `metrics`: [{ name, help, type, values: [{ labels?, value }] }].
 * Values that are not numbers are left out.
 */
export function prometheusText(metrics) {
  const lines = [];
  for (const { name, help, type = 'gauge', values } of metrics) {
    const kept = values.filter((v) => Number.isFinite(v.value));
    if (!kept.length) continue;
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const { labels = {}, value } of kept) {
      const text = Object.entries(labels)
        .map(([k, v]) => `${k}="${escapeLabel(v)}"`)
        .join(',');
      lines.push(`${name}${text ? `{${text}}` : ''} ${value}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
