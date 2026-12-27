/**
 * Google's ranking updates (core, spam and the like), from the Google Search Status Dashboard: a
 * site's search numbers often move when one rolls out, so they are marked on its charts.
 *
 * Checked 2026-12-21 against the live feed, https://status.search.google.com/incidents.json
 * (no key; 13 incidents, December 2025 to December 2026): a JSON array of incidents, newest first,
 * each with `id`, `begin` and `end` (RFC 3339; no `end` while one is still rolling out),
 * `external_desc` (its title, "December 2026 core update"), `service_name` ("Ranking" or
 * "Serving"), `service_key` (Ranking's is rGHU1u87FJnkP6W2GwMi), `affected_products`, and `uri`
 * ("incidents/<id>", the incident's page under https://status.search.google.com/, which answers).
 * Google announces some updates ahead: "January 2027 core update" began 2026-12-16, the day it was
 * announced, with the rollout due in January - the feed has no field for when one starts rolling.
 */
// @docs marketing/google, security/privacy
import type { FetchFn } from '../../api.js';
import { arr, callGoogle, GoogleApiError, obj, str, time } from './crux.js';

export const STATUS_FEED_URL = 'https://status.search.google.com/incidents.json';
const STATUS_PAGE = 'https://status.search.google.com/';
const FEED_CALL = { api: "Google Search's status page", timeoutMs: 20_000 } as const;

/** The Ranking service's key in the feed; its name is matched too, so either may change. */
const RANKING_KEY = 'rGHU1u87FJnkP6W2GwMi';

export interface RankingUpdate {
  id: string;
  /** ms. For an update Google announced ahead, when it was announced. */
  begin: number;
  /** ms; null while it is still rolling out. */
  end: number | null;
  title: string;
  /** The incident's page on the dashboard. */
  url: string | null;
}

const isRanking = (v: unknown): boolean => str(v)?.toLowerCase() === 'ranking';

function aboutRanking(i: Record<string, unknown>): boolean {
  if (isRanking(i.service_name) || i.service_key === RANKING_KEY) return true;
  return arr(i.affected_products).some((p) => isRanking(obj(p)?.title) || obj(p)?.id === RANKING_KEY);
}

/** An incident's page, only ever on the dashboard itself. */
function pageOf(uri: unknown): string | null {
  const path = str(uri);
  if (!path) return null;
  try {
    const url = new URL(path, STATUS_PAGE);
    return url.origin === new URL(STATUS_PAGE).origin ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The feed's ranking updates, newest first. An incident without an id or a start is left out;
 * a feed that is not a list at all is an error, as Google has changed its format.
 */
export function parseRankingUpdates(json: unknown): RankingUpdate[] {
  if (!Array.isArray(json)) {
    throw new GoogleApiError("Google Search's status feed is not a list of incidents: its format may have changed.", 200, 'unexpected_format');
  }
  const updates: RankingUpdate[] = [];
  for (const item of json) {
    const i = obj(item);
    if (!i || !aboutRanking(i)) continue;
    const id = str(i.id);
    const begin = time(i.begin);
    if (!id || begin === null) continue;
    updates.push({ id, begin, end: time(i.end), title: str(i.external_desc) ?? 'Ranking update', url: pageOf(i.uri) });
  }
  return updates.sort((a, b) => b.begin - a.begin || a.id.localeCompare(b.id));
}

/** Google's ranking updates, newest first: the whole feed, which is small (18 KB in December 2026). */
export async function fetchRankingUpdates(fetchImpl: FetchFn): Promise<RankingUpdate[]> {
  return parseRankingUpdates(await callGoogle(fetchImpl, STATUS_FEED_URL, { method: 'GET', headers: { accept: 'application/json' } }, FEED_CALL));
}
