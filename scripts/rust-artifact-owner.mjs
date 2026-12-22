import path from 'node:path';

export function artifactOwnerToken(manifestDir) {
  const bytes = Buffer.from(path.resolve(manifestDir));
  let hash = 0xcbf29ce484222325n;
  const mask = 0xffffffffffffffffn;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & mask;
  }
  return `buildmesh-artifact-owner-${hash.toString(16).padStart(16, '0')}`;
}
