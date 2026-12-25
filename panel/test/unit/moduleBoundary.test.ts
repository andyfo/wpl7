import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The line between the core and its modules (src/modules). A module sits on top of the core:
 * it reaches the core through `src/modules/api.ts` (and the tables in `src/modules/tables.ts`),
 * and the core reaches a module only where modules are registered. That is what lets a module
 * be switched off, or left out, without the core noticing.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Every module, by the folders its code is in. */
const MODULES = [{ id: 'marketing', server: 'src/modules/marketing', shared: 'shared/marketing', web: 'web/src/modules/marketing' }];

/** Where the core takes in what modules bring: their list, their API catalog, job types and UI. */
const REGISTRATION = new Set([
  'src/modules/installed.ts',
  'shared/apiDocs.ts',
  'shared/schemas.ts',
  'shared/jobTypes.ts',
  'web/src/modules/index.ts',
]);

/** What a module's server code may import from the core. */
const CORE_API = new Set(['src/modules/api.ts', 'src/modules/tables.ts']);

function filesIn(dir: string): string[] {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.(ts|tsx)$/.test(e.name) && !e.name.endsWith('.d.ts'))
    .map((e) => path.relative(ROOT, path.join(e.parentPath, e.name)));
}

/** The relative imports of a file, resolved to paths from the panel's root (without extension tricks). */
function importsOf(file: string): string[] {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const specs = [
    ...text.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g),
    ...text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
    ...text.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm),
  ].map((m) => m[1]!);
  return specs
    .filter((spec) => spec.startsWith('.'))
    .map((spec) => {
      const resolved = path.relative(ROOT, path.resolve(path.dirname(path.join(ROOT, file)), spec)).replace(/\.js$/, '');
      // The server imports `./x.js`, the web app `./x`: either is a .ts, a .tsx, or a folder's index.
      const found = ['.ts', '.tsx', '/index.ts', '/index.tsx'].map((ext) => resolved + ext).find((p) => fs.existsSync(path.join(ROOT, p)));
      return found ?? resolved;
    });
}

/** The imports that load a file when this one loads: `import type` and `export type` are gone by then. */
function loadsOf(file: string): string[] {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const specs = [
    ...text.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+['"]([^'"]+)['"]/gms),
    ...text.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm),
  ].map((m) => m[1]!);
  const all = importsOf(file);
  const kept = new Set(
    specs.filter((spec) => spec.startsWith('.')).map((spec) => path.relative(ROOT, path.resolve(path.dirname(path.join(ROOT, file)), spec)).replace(/\.js$/, '')),
  );
  return all.filter((target) => kept.has(target.replace(/(\/index)?\.tsx?$/, '')));
}

const within = (file: string, dir: string) => file === dir || file.startsWith(`${dir}/`) || file.startsWith(`${dir}.`);

const CORE_FILES = [...filesIn('src'), ...filesIn('shared'), ...filesIn('web/src')].filter(
  (f) => !MODULES.some((m) => within(f, m.server) || within(f, m.shared) || within(f, m.web)),
);

describe('modules and the core', () => {
  it('the core reaches a module only where modules are registered', () => {
    const reaching = CORE_FILES.flatMap((file) =>
      importsOf(file)
        .filter((target) => MODULES.some((m) => within(target, m.server) || within(target, m.shared) || within(target, m.web)))
        .filter(() => !REGISTRATION.has(file))
        .map((target) => `${file} -> ${target}`),
    );
    expect(reaching).toEqual([]);
  });

  it('what a module imports of the core loads no module in turn', () => {
    // Loaded from a module's file, api.ts would load that module's other files before it is done
    // itself: one of them extending AppError from it would find nothing there yet.
    const reached: string[] = [];
    const seen = new Set<string>();
    const queue = [...CORE_API];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const target of loadsOf(file)) {
        if (target === 'src/modules/installed.ts' || MODULES.some((m) => within(target, m.server))) reached.push(`${file} -> ${target}`);
        else if (/^(src|shared)\/.*\.ts$/.test(target)) queue.push(target);
      }
    }
    expect(seen.size).toBeGreaterThan(5);
    expect(reached).toEqual([]);
  });

  for (const m of MODULES) {
    it(`${m.id}: its server code reaches the core only through src/modules/api.ts`, () => {
      const files = filesIn(m.server);
      expect(files.length).toBeGreaterThan(0);
      const stray = files.flatMap((file) =>
        importsOf(file)
          .filter((target) => target.startsWith('src/') && !within(target, m.server) && !CORE_API.has(target))
          .map((target) => `${file} -> ${target}`),
      );
      expect(stray).toEqual([]);
    });

    it(`${m.id}: its shared code needs nothing of the server or the panel's pages`, () => {
      const stray = filesIn(m.shared).flatMap((file) =>
        importsOf(file)
          .filter((target) => !target.startsWith('shared/'))
          .map((target) => `${file} -> ${target}`),
      );
      expect(stray).toEqual([]);
    });

    it(`${m.id}: its pages use the panel's parts, never another page or the server`, () => {
      const stray = filesIn(m.web).flatMap((file) =>
        importsOf(file)
          .filter(
            (target) =>
              !within(target, m.web) &&
              !target.startsWith('shared/') &&
              !target.startsWith('web/src/components/') &&
              !target.startsWith('web/src/api/client') &&
              !target.startsWith('web/src/api/hooks') &&
              !target.startsWith('web/src/lib/') &&
              target !== 'web/src/modules/index.ts',
          )
          .map((target) => `${file} -> ${target}`),
      );
      expect(stray).toEqual([]);
    });
  }
});
