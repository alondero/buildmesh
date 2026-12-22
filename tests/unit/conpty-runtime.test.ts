import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { packageFiles, restorePackageTimes, stageRuntime, verifyPackage } from '../../scripts/prepare-conpty.mjs';

const scratch: string[] = [];
afterEach(async () => {
  await Promise.all(scratch.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe('Windows ConPTY distribution', () => {
  it('rejects an unverified archive and unsupported architecture', () => {
    expect(() => verifyPackage(Buffer.from('corrupt download'))).toThrow('checksum mismatch');
    expect(() => packageFiles('riscv64')).toThrow('Unsupported Windows ConPTY architecture');
  });

  it.each([
    ['x86_64', 'x64'], ['aarch64', 'arm64'], ['x86', 'x86'],
  ])('stages the %s DLL and native hosts for bundles and Cargo test binaries', async (rustArch, dllArch) => {
    const dir = await mkdtemp(join(tmpdir(), 'buildmesh-conpty-'));
    scratch.push(dir);
    const extracted = join(dir, 'package');
    const packaged = new Date('2024-01-02T03:04:06Z');
    for (const arch of ['x86', 'x64', 'arm64']) {
      const native = join(extracted, `runtimes/win-${arch}/native`);
      const host = join(extracted, `build/native/runtimes/${arch}`);
      await mkdir(native, { recursive: true });
      await mkdir(host, { recursive: true });
      await writeFile(join(native, 'conpty.dll'), `dll-${arch}`);
      await writeFile(join(host, 'OpenConsole.exe'), `host-${arch}`);
      for (const file of [join(native, 'conpty.dll'), join(host, 'OpenConsole.exe')]) await utimes(file, packaged, packaged);
    }
    const bundle = join(dir, 'bundle');
    const profile = join(dir, 'debug');
    const destinations = [bundle, profile, join(profile, 'deps')];
    await stageRuntime(extracted, rustArch, destinations);
    for (const destination of destinations) {
      expect(await readFile(join(destination, 'conpty.dll'), 'utf8')).toBe(`dll-${dllArch}`);
      for (const arch of ['x86', 'x64', 'arm64']) {
        expect(await readFile(join(destination, arch, 'OpenConsole.exe'), 'utf8')).toBe(`host-${arch}`);
      }
      expect(await readFile(join(destination, 'conpty-LICENSE.txt'), 'utf8')).toContain('MIT License');
    }
    const dll = join(profile, 'conpty.dll');
    const before = (await stat(dll)).mtimeMs;
    expect(before, 'a file newer than the build makes Cargo recompile the crate').toBe(packaged.getTime());
    await stageRuntime(extracted, rustArch, destinations);
    expect((await stat(dll)).mtimeMs).toBe(before);
    await rm(join(extracted, 'build/native/runtimes/arm64/OpenConsole.exe'));
    await writeFile(join(extracted, `runtimes/win-${dllArch}/native/conpty.dll`), 'incomplete update');
    await expect(stageRuntime(extracted, rustArch, destinations)).rejects.toThrow();
    expect(await readFile(dll, 'utf8')).toBe(`dll-${dllArch}`);
  });

  it('leaves nothing in the bundle folder newer than the package, so Cargo does not recompile the crate', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'buildmesh-conpty-'));
    scratch.push(dir);
    const packaged = new Date('2024-01-02T03:04:06Z');
    for (const arch of ['x86', 'x64', 'arm64']) await mkdir(join(dir, arch));
    for (const file of ['conpty.dll', 'x64/OpenConsole.exe']) {
      await writeFile(join(dir, file), file);
      await utimes(join(dir, file), packaged, packaged);
    }
    await restorePackageTimes(dir);
    for (const path of ['', ...await readdir(dir, { recursive: true })]) {
      expect((await stat(join(dir, path))).mtimeMs, path || 'the folder itself').toBe(packaged.getTime());
    }
  });

  it('packages the runtime beside the executable on Windows only', async () => {
    const windows = JSON.parse(await readFile('src-tauri/tauri.windows.conf.json', 'utf8'));
    const common = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8'));
    expect(windows.bundle.resources).toEqual({ 'conpty/runtime/': './' });
    expect(common.bundle.resources).toBeUndefined();
  });
});
