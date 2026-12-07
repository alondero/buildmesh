export interface CharSizeService {
  measure(): void;
}

export function charSizeServiceOf(term: unknown): CharSizeService | null {
  const service = read(read(term, '_core'), '_charSizeService');
  return typeof read(service, 'measure') === 'function' ? (service as CharSizeService) : null;
}

export function measureGlyphs(term: unknown): boolean {
  const service = charSizeServiceOf(term);
  if (!service) return false;
  service.measure();
  return true;
}

function read(target: unknown, key: string): unknown {
  if (typeof target !== 'object' || target === null) return undefined;
  return (target as Record<string, unknown>)[key];
}
