// Redaction applied to every report before it is printed or written (brief §15, T18).

/** Field names that are always redacted, whatever the config says. */
export const DEFAULT_REDACTED_FIELDS = ['authorization', 'token', 'sessiontoken', 'apikey', 'api_key', 'password', 'secret', 'cookie'];
const MARK = '[REDACTED]';

export interface Redaction {
  fields: string[];
  /** Literal secret values (e.g. passed-through env vars) to scrub from any string. */
  secretValues: string[];
}

export function redactReport<T>(report: T, redaction: Redaction): T {
  const fields = new Set([...DEFAULT_REDACTED_FIELDS, ...redaction.fields.map((f) => f.toLowerCase())]);
  // Very short values would scrub unrelated text; they are not treated as secrets.
  const secrets = [...new Set(redaction.secretValues.filter((v) => v.length >= 6))].sort((a, b) => b.length - a.length);

  const scrub = (s: string) => secrets.reduce((acc, secret) => acc.split(secret).join(MARK), s);
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return scrub(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrub(k), fields.has(k.toLowerCase()) ? MARK : walk(v)]));
    }
    return value;
  };
  return walk(report) as T;
}
