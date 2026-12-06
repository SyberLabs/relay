// Shared type guards for validating untrusted request bodies once, at the boundary.

const RECORD_ID = /^[\w.:-]{1,128}$/;

export const isRecordId = (value: unknown): value is string =>
  typeof value === 'string' && RECORD_ID.test(value);

export const isVersion = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 1;

/** A string of 1..max characters (0..max when `empty` is allowed). */
export const isText = (
  value: unknown,
  max: number,
  empty = false,
): value is string =>
  typeof value === 'string' &&
  value.length <= max &&
  (empty || value.length > 0);

export const isNullableText = (
  value: unknown,
  max = Infinity,
): value is string | null =>
  value === null || (typeof value === 'string' && value.length <= max);

export const hasOnlyKeys = (
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean => Object.keys(value).every((key) => keys.includes(key));
