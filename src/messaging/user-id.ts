// treats malinformed id as plain no 

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A user id in the one form used everywhere in chat code (lower case), or null when the value
 * is not a UUID. Chat answers "no" to such values instead of letting the database fail on them.
 */
export function normalizeUserId(value: unknown): string | null {
  if (typeof value !== 'string' || !UUID.test(value)) return null;
  return value.toLowerCase();
}
