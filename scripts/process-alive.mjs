import { readFileSync } from 'node:fs';

function signalable(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function kernelState(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).charAt(0);
}

export function processAlive(pid) {
  if (!signalable(pid)) return false;
  if (process.platform !== 'linux') return true;
  try { return !['Z', 'X', 'x'].includes(kernelState(pid)); }
  catch { return signalable(pid); }
}
