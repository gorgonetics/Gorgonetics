/**
 * Publish the settled gene impacts: `assets/impacts/<species>.json`.
 *
 * Runs the app's own study over the community catalogue alone. The database
 * starts empty, in memory: the gene templates come from `assets/`, the
 * catalogue is fetched from the live Firestore exactly as the Study tab's
 * refresh does, and the entries listed in `assets/impacts/excluded.json` are
 * switched off before the solve. No player's pets are involved, so nothing
 * local can leak into the published numbers.
 *
 *   pnpm impacts:publish
 *
 * A species' file is rewritten only when its content changes; the run time
 * and commit alone are not a change. A Markdown summary of what changed goes
 * to stdout and, when `IMPACTS_SUMMARY` names a file, there too (the
 * workflow uses it as the PR body). Design: docs/design/published-gene-impacts-v1.md.
 *
 * Costs about one Firestore read per catalogue entry, per species refresh.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { it, vi } from 'vitest';
import type { PublishedImpactsFile } from '#lib/utils/publishedImpacts.js';
import { EXCLUSIONS_PATH, IMPACTS_DIR, parseExclusions } from './exclusions.js';
import { useDatabase } from './nodeSqlite.js';

const ASSETS = resolve(fileURLToPath(new URL('../../assets', import.meta.url)));

vi.mock('#lib/utils/environment.js', () => ({ isTauri: () => true }));
vi.mock('@tauri-apps/plugin-sql', async () => (await import('./nodeSqlite.js')).pluginSql);
vi.mock('@tauri-apps/api/core', async () => (await import('./nodeSqlite.js')).apiCore);
// The templates are read from the repository, as the app reads its bundle.
vi.mock('#lib/services/fileService.js', async (original) => ({
  ...(await original<object>()),
  listBundledResources: async (dir: string) => {
    const path = resolve(ASSETS, dir.replace(/^resources\/assets\/?/, ''));
    return readdirSync(path)
      .filter((name) => name.endsWith('.json'))
      .map((name) => `${dir}/${name}`);
  },
  loadBundledResource: async (path: string) =>
    readFileSync(resolve(ASSETS, path.replace(/^resources\/assets\//, '')), 'utf-8'),
}));

function commit(): string {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
  } catch {
    return '';
  }
}

it('publishes the settled gene impacts', async () => {
  if (!existsSync(EXCLUSIONS_PATH)) {
    throw new Error(`${EXCLUSIONS_PATH} is missing: run \`pnpm impacts:exclusions\` on the maintainer's machine first`);
  }
  const exclusions = parseExclusions(readFileSync(EXCLUSIONS_PATH, 'utf-8'));

  useDatabase(new DatabaseSync(':memory:'));
  const { initDatabase, getDb, buildInClauseParams } = await import('#lib/services/database.js');
  const { runMigrations } = await import('#lib/services/migrationService.js');
  const { refreshGeneTemplatesIfChanged } = await import('#lib/services/demoService.js');
  const { backfillParsedGeneEffectsIfNeeded, getGeneEffectsCached } = await import('#lib/services/geneService.js');
  const { refreshStudyCorpus, runAttributeStudy, STUDYABLE_SPECIES } = await import('#lib/services/studyService.js');
  const { buildEffectSlots } = await import('#lib/utils/attributeStudy.js');
  const { sha256Hex } = await import('#lib/utils/hash.js');
  const { buildPublishedImpacts, samePublishedContent, serializePublishedImpacts, summarizePublishedImpacts } =
    await import('#lib/utils/publishedImpacts.js');
  await initDatabase();
  await runMigrations();
  await refreshGeneTemplatesIfChanged();
  await backfillParsedGeneEffectsIfNeeded();
  // Solve everything from the catalogue: with the published values on, the
  // study would take last release's file as known and never re-test it.
  const { setSetting } = await import('#lib/services/settingsService.js');
  const { USE_PUBLISHED_IMPACTS_KEY } = await import('#lib/services/publishedImpactsService.js');
  await setSetting(USE_PUBLISHED_IMPACTS_KEY, false);

  const generatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const summaries: string[] = [];
  for (const species of STUDYABLE_SPECIES) {
    const refreshed = await refreshStudyCorpus(species);
    if (refreshed.considered === 0) throw new Error(`${species}: the catalogue returned nothing; not publishing`);

    const hashes = exclusions.entries.filter((e) => e.species === species).map((e) => e.contentHash);
    let excluded = 0;
    for (let i = 0; i < hashes.length; i += 500) {
      const { placeholders, params } = buildInClauseParams(hashes.slice(i, i + 500), 'hash');
      const result = await getDb().execute(
        `UPDATE study_corpus SET use_for_studies = 0 WHERE species = $species AND content_hash IN (${placeholders})`,
        { ...params, species },
      );
      excluded += result.rowsAffected;
    }

    const run = await runAttributeStudy(species);
    const slots = buildEffectSlots((await getGeneEffectsCached(species))?.effects ?? {});
    const corpusLines = run.corpus.subjects
      .map((s) => {
        const attributes = Object.entries(s.attributes).sort(([a], [b]) => (a < b ? -1 : 1));
        return `${s.id}\t${s.baselineGroup ?? s.breed}\t${JSON.stringify(attributes)}`;
      })
      .sort();
    const file = buildPublishedImpacts({
      species,
      studies: run.studies,
      slots,
      sharedBase: run.sharedBase,
      generatedAt,
      source: {
        commit: commit(),
        considered: refreshed.considered,
        used: run.corpus.subjects.length,
        excluded,
        corpusHash: await sha256Hex(corpusLines.join('\n')),
      },
    });

    const path = resolve(IMPACTS_DIR, `${species}.json`);
    const before = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf-8')) as PublishedImpactsFile) : null;
    if (!before || !samePublishedContent(before, file)) writeFileSync(path, serializePublishedImpacts(file));
    summaries.push(summarizePublishedImpacts(before, file));
  }

  const summary = `${summaries.join('\n\n')}\n`;
  process.stdout.write(summary);
  if (process.env.IMPACTS_SUMMARY) appendFileSync(process.env.IMPACTS_SUMMARY, summary);
});
