import fsp from 'node:fs/promises';
import { vi } from 'vitest';

/**
 * The next read of a file whose path ends in `suffix` fails as a disk that does not answer fails
 * it (EIO); every other read goes through. Through `fs/promises`' readFile, as the panel's record
 * of a copy reads its files (services/copyRecord.ts). Restore it with `mockRestore()`.
 */
export function failNextRead(suffix: string) {
  const real = fsp.readFile.bind(fsp) as (...args: unknown[]) => Promise<unknown>;
  let armed = true;
  return vi.spyOn(fsp, 'readFile').mockImplementation(((file: unknown, ...rest: unknown[]) => {
    if (armed && String(file).endsWith(suffix)) {
      armed = false;
      return Promise.reject(Object.assign(new Error(`EIO: i/o error, read '${String(file)}'`), { code: 'EIO', errno: -5, syscall: 'read' }));
    }
    return real(file, ...rest);
  }) as never);
}
