/**
 * User settings service for Gorgonetics.
 * Key-value store backed by the settings SQLite table.
 * Each setting has a typed default; missing keys fall back to defaults.
 */

import { now } from '#lib/utils/timestamp.js';
import { getDb } from './database.js';

/** SHA-256 of the gene template bundle last applied to the genes table (demoService). */
export const TEMPLATE_BUNDLE_HASH_KEY = 'genes.templateBundleHash';

const SETTING_DEFAULTS: Record<string, unknown> = {
  'horse.autoSelectBreedFilter': true,
  // The breed the genetic quality score values at full weight; '' = no
  // commitment, every breed weighed alike. See geneticQualityService.
  'quality.focusBreed': '',
  // What a benefit locked to a breed you are not breeding is worth against a
  // breed-generic one. `'auto'` derives it as 1 / (breed count) — 0.1 for
  // horses — so the shipped value is a count over the target set rather than
  // a tuned constant. A number in [0, 1] overrides it.
  'quality.breedLockWeight': 'auto',
  // Width of the Study tab's evidence column, in pixels. Remembered because
  // it is a workspace preference — how much of the window this player wants
  // spent on evidence rather than findings — not a per-visit choice.
  'study.evidenceWidth': 300,
  // Lay the published gene impacts shipped with the app under the player's
  // own study. See publishedImpactsService.ts.
  'study.usePublishedImpacts': true,
  // Pets whose stored attributes the player chose to keep over their
  // structured name, as pet id -> the name at the time. Renaming the pet
  // brings the disagreement back, since the new name is a new claim.
  'names.keptStoredValues': {},
  // Stable slots the player gives to the target genome, by species. The app does
  // not know the size of the stable, so without a number there is no limit. See
  // breedingGuide.ts.
  'target.stableSlots': {},
  'display.fontScale': 100,
  'display.theme': 'system',
  'import.gameFolderPath': '',
  // Privacy-sensitive: sharing publishes a pet to the public catalogue, so this
  // stays OFF unless the user explicitly opts in. See autoShare.ts.
  'community.autoShareOnImport': false,
  // content_hash -> fingerprint of what auto-share last checked for that pet,
  // so the background sweep only re-shares pets that changed. See autoShare.ts.
  'community.autoShareSynced': {},
  // Random ID made on the first gene report and never sent: it only salts
  // report doc IDs so one install counts once per proposal. See
  // geneReportService.ts.
  'geneReports.installId': '',
  // Doc IDs of gene reports this install has sent, so the UI shows them as
  // reported and does not offer them again.
  'geneReports.sent': [],
};

export function getDefaultSettings(): Record<string, unknown> {
  return { ...SETTING_DEFAULTS };
}

export async function getSetting<T = unknown>(key: string): Promise<T> {
  const db = getDb();
  const rows = await db.select<{ value: string }[]>('SELECT value FROM settings WHERE key = $key', { key });
  if (rows.length === 0) {
    return SETTING_DEFAULTS[key] as T;
  }
  try {
    return JSON.parse(rows[0].value) as T;
  } catch {
    return rows[0].value as T;
  }
}

export async function setSetting(key: string, value: unknown): Promise<void> {
  const db = getDb();
  const serialized = JSON.stringify(value);
  const ts = now();
  await db.execute('DELETE FROM settings WHERE key = $key', { key });
  await db.execute('INSERT INTO settings (key, value, updated_at) VALUES ($key, $value, $updated_at)', {
    key,
    value: serialized,
    updated_at: ts,
  });
}

export async function getAllSettings(): Promise<Record<string, unknown>> {
  const db = getDb();
  const rows = await db.select<{ key: string; value: string }[]>('SELECT key, value FROM settings');
  const result = { ...SETTING_DEFAULTS };
  for (const row of rows) {
    try {
      result[row.key] = JSON.parse(row.value);
    } catch {
      result[row.key] = row.value;
    }
  }
  return result;
}

export async function resetSetting(key: string): Promise<void> {
  const db = getDb();
  await db.execute('DELETE FROM settings WHERE key = $key', { key });
}
