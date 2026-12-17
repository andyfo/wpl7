// @docs sites/settings, help/troubleshooting
import { SITE_LIMIT_RANGES } from '../../shared/schemas.js';

/**
 * A site's uploads.ini: the PHP settings its container reads last (conf.d/zz-site.ini), after the
 * image's own. Two of its lines are the panel's: upload_max_filesize, the site's max upload size,
 * which WordPress names as the largest file it takes, and post_max_size, which has to hold the
 * rest of the form too. The rest is the operator's, kept as it is: memory_limit,
 * max_execution_time, max_input_vars and anything added by hand.
 *
 * The panel's lines go at the top of the file, under a comment that says where they come from. A
 * `[PATH=...]` or `[HOST=...]` section an operator added holds what PHP applies to that path or host
 * alone: the panel reads and changes only what comes before the first one.
 */

/** What every site's uploads.ini allowed before the panel set it, and the setting's first value. */
export const DEFAULT_UPLOAD_MAX_MB = 64;

/**
 * How the panel's comment begins: how a file it has written its lines into is told apart. It stays
 * as it is: a file whose comment no longer began with it would be read as set by hand.
 */
const MARK = '; Set in the WPL7 panel';
const COMMENT = `${MARK}, under Limits on the site's Settings tab. Change them there: a value set here is overwritten.`;

/** The operator's part of a new site's file. */
const OTHER_SETTINGS = ['memory_limit = 256M', 'max_execution_time = 120', 'max_input_vars = 3000'];

/** A line that sets one of the panel's two values. PHP's names are lower case: any other is not one. */
const PANEL_KEY = /^[ \t]*(?:upload_max_filesize|post_max_size)[ \t]*=/;

/** Where a section for one path or one host begins. Any other section's lines are the whole site's. */
const OWN_SECTION = /^[ \t]*\[[ \t]*(?:PATH|HOST)[ \t]*=/i;

/**
 * Room in a request for what comes with the file: the form's other fields, and each part's
 * boundary and headers. PHP counts them against post_max_size, so a file of exactly
 * upload_max_filesize would otherwise be turned away.
 */
export const FORM_ROOM_MB = 1;

const panelLines = (mb: number) => [COMMENT, `upload_max_filesize = ${mb}M`, `post_max_size = ${mb + FORM_ROOM_MB}M`];

/** The file's lines, without the byte-order mark PHP skips at its start. */
const linesOf = (ini: string) => ini.replace(/^﻿/, '').split(/\r?\n/);

/** The lines PHP applies to the whole site, and those from the first path or host section on. */
function split(ini: string): { site: string[]; sections: string[] } {
  const lines = linesOf(ini);
  const at = lines.findIndex((line) => OWN_SECTION.test(line));
  return at === -1 ? { site: lines, sections: [] } : { site: lines.slice(0, at), sections: lines.slice(at) };
}

/** A new site's uploads.ini. */
export function newUploadsIni(mb: number): string {
  return [...panelLines(mb), ...OTHER_SETTINGS, ''].join('\n');
}

/** Whether the panel has written its lines into this file. */
export function hasPanelUploadLines(ini: string): boolean {
  return split(ini).site.some((line) => line.startsWith(MARK));
}

/**
 * The file with the panel's lines for `mb` at the top, and every other line as it was. Each line
 * for the whole site that set either value goes, wherever it was, and so does the panel's comment:
 * PHP takes the last value a file gives, so one left further down would win.
 */
export function withUploadMax(ini: string, mb: number): string {
  const { site, sections } = split(ini);
  const kept = [...site.filter((line) => !line.startsWith(MARK) && !PANEL_KEY.test(line)), ...sections];
  // A final newline leaves an empty string behind: one ending is put back below, whatever there was.
  while (kept.length > 0 && kept.at(-1)!.trim() === '') kept.pop();
  return [...panelLines(mb), ...kept, ''].join('\n');
}

/**
 * The lines that set either value somewhere else than under the panel's comment, in a file it has
 * written its lines into: someone added them by hand, and the next write removes them.
 */
export function strayUploadLines(ini: string): string[] {
  const { site } = split(ini);
  const mark = site.findIndex((line) => line.startsWith(MARK));
  if (mark === -1) return [];
  return site.filter((line, i) => PANEL_KEY.test(line) && i !== mark + 1 && i !== mark + 2).map((line) => line.trim());
}

/** A value as PHP reads it from an ini line: up to a comment, without the quotes around it. */
function iniValue(raw: string): string {
  const value = raw.trim();
  const quoted = /^(["'])(.*?)\1/.exec(value);
  if (quoted) return quoted[2]!.trim();
  const comment = value.indexOf(';');
  return (comment === -1 ? value : value.slice(0, comment)).trim();
}

const MB = 1024 * 1024;

/**
 * A quantity in bytes, read as PHP reads one (zend_ini_parse_quantity): the whole number it begins
 * with, times K, M or G when that is its last character, and bytes otherwise. So `1.5G` is 1G to
 * PHP, and `100MB` 100 bytes. 0 is no limit, and so, for these two settings, is a value below 0,
 * an empty one, and one with no number at all.
 */
function quantityBytes(value: string): number {
  const number = /^([+-]?)(\d+)/.exec(value);
  if (!number || number[1] === '-' || Number(number[2]) === 0) return 0;
  const rest = value.slice(number[0].length).trim();
  const unit = rest === '' ? 1 : ({ k: 1024, m: MB, g: 1024 * MB }[value.at(-1)!.toLowerCase()] ?? 1);
  return Number(number[2]) * unit;
}

type Key = 'upload_max_filesize' | 'post_max_size';

/** What the last of these lines that sets `key` gives it, in bytes. PHP takes the last one. */
function lastQuantity(lines: string[], key: Key): number | null {
  const line = new RegExp(`^[ \\t]*${key}[ \\t]*=(.*)$`);
  const found = lines.filter((l) => line.test(l)).at(-1);
  return found === undefined ? null : quantityBytes(iniValue(line.exec(found)![1]!));
}

/** In MB, rounded up. */
const mbOf = (bytes: number) => Math.ceil(bytes / MB);

/**
 * What the file gives `key` for the whole site, in MB rounded up: the last line that sets it,
 * before any path or host section. 0 is PHP's "no limit". Null when the file does not set it.
 */
export function iniQuantityMb(ini: string, key: Key): number | null {
  const bytes = lastQuantity(split(ini).site, key);
  return bytes === null ? null : mbOf(bytes);
}

/**
 * Whether PHP takes uploads differently under `after` than under `before`: compared to the byte,
 * since 512K and 1M are both 1 MB rounded up. Null `before`: there was no file.
 */
export function uploadsDiffer(before: string | null, after: string): boolean {
  if (before === null) return true;
  const [was, is] = [split(before).site, split(after).site];
  return (['upload_max_filesize', 'post_max_size'] as const).some((key) => lastQuantity(was, key) !== lastQuantity(is, key));
}

/**
 * The largest request the file lets PHP take anywhere on the site, in MB: its post_max_size, or a
 * larger one a path or host section gives. 0 is no limit. Null when the file does not set it.
 */
export function largestPostMb(ini: string): number | null {
  const scopes: string[][] = [[]];
  for (const line of linesOf(ini)) {
    if (OWN_SECTION.test(line)) scopes.push([]);
    else scopes.at(-1)!.push(line);
  }
  const values = scopes.map((scope) => lastQuantity(scope, 'post_max_size')).filter((bytes) => bytes !== null);
  if (values.length === 0) return null;
  return values.includes(0) ? 0 : mbOf(Math.max(...values));
}

/**
 * What a file from before the panel set uploads lets the site take, when someone changed that by
 * hand: its post_max_size, the most one request may carry, so that every upload that went through
 * before still does. No limit is as much as the setting takes. Null for a file the panel has
 * written its lines into, for one that does not set post_max_size, and for one that says 64M.
 */
export function handSetUploadMb(ini: string): number | null {
  if (hasPanelUploadLines(ini)) return null;
  const post = iniQuantityMb(ini, 'post_max_size');
  if (post === null || post === DEFAULT_UPLOAD_MAX_MB) return null;
  const { min, max } = SITE_LIMIT_RANGES.uploadMaxMb;
  return post === 0 ? max : Math.min(Math.max(post, min), max);
}
