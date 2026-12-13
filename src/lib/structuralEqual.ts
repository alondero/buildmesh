const MAX_DEPTH = 32;

function equalAtDepth(a: unknown, b: unknown, depth: number): boolean {
  if (Object.is(a, b)) return true;
  if (depth > MAX_DEPTH) return false;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!equalAtDepth(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }

  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map) || !(b instanceof Map) || a.size !== b.size) return false;
    for (const [key, value] of a) {
      if (!b.has(key) || !equalAtDepth(value, b.get(key), depth + 1)) return false;
    }
    return true;
  }

  const aProto = Object.getPrototypeOf(a) as unknown;
  const bProto = Object.getPrototypeOf(b) as unknown;
  const aPlain = aProto === Object.prototype || aProto === null;
  const bPlain = bProto === Object.prototype || bProto === null;
  if (!aPlain || !bPlain) return false;

  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  if (aKeys.length !== Object.keys(bRecord).length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRecord, key) || !equalAtDepth(aRecord[key], bRecord[key], depth + 1)) return false;
  }
  return true;
}

export function structuralEqual(a: unknown, b: unknown): boolean {
  return equalAtDepth(a, b, 0);
}
