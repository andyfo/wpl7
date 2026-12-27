// @docs marketing/alerts, marketing/overview
import type { SettingsService } from '../api.js';
import { MARKETING_KEY_NAMES, type MarketingKeyName, type MarketingSettingsDto } from '../../../shared/marketing/types.js';

/**
 * Settings -> Marketing. Rows of their own rather than keys of PanelSettings: GET /api/settings
 * answers every key there to Read only API keys, and the API keys kept here may never be in it.
 */
const KEY = {
  settings: 'marketing.settings',
  key: (name: MarketingKeyName) => `marketing.key.${name}`,
  problem: (name: MarketingKeyName) => `marketing.keyProblem.${name}`,
} as const;

export type MarketingSettings = Omit<MarketingSettingsDto, 'keys'>;

export const MARKETING_DEFAULTS: MarketingSettings = {
  tellOnLive: true,
  indexNow: true,
  webSub: true,
  aiTraining: 'allow',
  inspectPerDay: 200,
  monthlyReport: false,
  alerts: true,
};

/** The settings rows Marketing keeps: deleted with its data. */
export const MARKETING_SETTINGS_KEYS = [KEY.settings, ...MARKETING_KEY_NAMES.flatMap((n) => [KEY.key(n), KEY.problem(n)])];

export class MarketingSettingsStore {
  constructor(private readonly settings: SettingsService) {}

  get(): MarketingSettings {
    const raw = this.settings.getRaw(KEY.settings);
    const saved = raw && typeof raw === 'object' ? (raw as Partial<MarketingSettings>) : {};
    return { ...MARKETING_DEFAULTS, ...saved };
  }

  update(patch: Partial<MarketingSettings>): MarketingSettings {
    const next = { ...this.get(), ...patch };
    this.settings.setRaw(KEY.settings, next);
    return next;
  }

  /** An API key, or '' when none is saved. Never in an answer. */
  key(name: MarketingKeyName): string {
    const value = this.settings.getRaw(KEY.key(name));
    return typeof value === 'string' ? value : '';
  }

  setKey(name: MarketingKeyName, value: string | null): void {
    this.settings.setRaw(KEY.key(name), value ?? '');
    this.settings.setRaw(KEY.problem(name), null);
  }

  /** What went wrong the last time a key was used (refused, out of quota); null once it works. */
  problem(name: MarketingKeyName): string | null {
    const value = this.settings.getRaw(KEY.problem(name));
    return typeof value === 'string' && value ? value : null;
  }

  setProblem(name: MarketingKeyName, problem: string | null): void {
    if (this.problem(name) !== problem) this.settings.setRaw(KEY.problem(name), problem);
  }

  dto(): MarketingSettingsDto {
    const keys = Object.fromEntries(MARKETING_KEY_NAMES.map((n) => [n, { set: this.key(n) !== '', problem: this.problem(n) }])) as MarketingSettingsDto['keys'];
    return { ...this.get(), keys };
  }
}
