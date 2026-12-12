/**
 * Phase 0 of the appearance study, on the player's own logs and gene files.
 * See `docs/design/appearance-study-v1.md` §3. Read-only.
 *
 *   APPEARANCE_PLAYER_LOGS=~/Downloads/Player.log,~/Downloads/Player-prev.log \
 *   APPEARANCE_CHAT_LOGS=~/Downloads/chat-logs \
 *   APPEARANCE_GENES_DIR=~/Downloads/Reports \
 *   pnpm measure:appearance
 *
 * Chat logs are optional and may be files or folders (every `Chat-*.log` in
 * them); a gene file the chat log has no line for is dated by its modification
 * time. Optional:
 * `APPEARANCE_MAX_GAP_MIN` (default 15), `APPEARANCE_OUT` to also write the
 * report as JSON.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { it } from 'vitest';
import { parseGenome, parseGenomeFileGenes, parseGenomeFileHeader } from '#lib/services/genomeParser.js';
import { HORSE_BREED_ABBREVIATIONS } from '#lib/types/index.js';
import { pairSaves, parseChatLog, parsePlayerLog, withFileTimeSaves } from '#lib/utils/appearanceLog.js';
import { type GeneMeta, type ProbeHorse, probeAppearance } from '#lib/utils/appearanceProbe.js';
import { toGeneId } from '#lib/utils/geneAnalysis.js';
import { breedFromSelectors } from '#lib/utils/wildPet.js';

const expand = (p: string) => resolve(p.trim().replace(/^~(?=\/|$)/, homedir()));
const list = (name: string) =>
  (process.env[name] ?? '')
    .split(',')
    .filter((p) => p.trim())
    .map(expand);

function chatFiles(paths: string[]): string[] {
  return paths.flatMap((p) =>
    statSync(p).isDirectory()
      ? readdirSync(p)
          .filter((f) => /^Chat-.*\.log$/.test(f))
          .sort()
          .map((f) => join(p, f))
      : [p],
  );
}

function loadGeneMeta(): Map<string, GeneMeta> {
  const dir = resolve('src/static/assets/horse');
  const meta = new Map<string, GeneMeta>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    const entries = JSON.parse(readFileSync(join(dir, file), 'utf-8')) as {
      gene: string;
      appearance: string;
      breed: string;
    }[];
    for (const e of entries) meta.set(e.gene, { category: e.appearance, breed: e.breed });
  }
  return meta;
}

it('probes whether horse appearance follows the genes', () => {
  const playerLogs = list('APPEARANCE_PLAYER_LOGS');
  const chatLogs = chatFiles(list('APPEARANCE_CHAT_LOGS'));
  const genesDir = expand(process.env.APPEARANCE_GENES_DIR ?? '');
  if (!playerLogs.length || !process.env.APPEARANCE_GENES_DIR) {
    throw new Error('Set APPEARANCE_PLAYER_LOGS and APPEARANCE_GENES_DIR (APPEARANCE_CHAT_LOGS is optional)');
  }

  const geneMeta = loadGeneMeta();
  const selectorBreeds = new Map(
    [...geneMeta].filter(([, m]) => m.category === 'Selector' && m.breed).map(([g, m]) => [g, m.breed]),
  );

  const descriptors = playerLogs.flatMap((p) => parsePlayerLog(readFileSync(p, 'utf-8')));
  const maxGapMs = Number(process.env.APPEARANCE_MAX_GAP_MIN ?? 15) * 60_000;
  // The chat log misses saves (late flush, logging off), so a gene file with no
  // chat line is dated by its modification time, within the logged window.
  const geneFiles = readdirSync(genesDir)
    .filter((f) => /^Genes_.*\.txt$/.test(f))
    .map((file) => ({ file, modifiedAt: statSync(join(genesDir, file)).mtimeMs }));
  const times = descriptors.map((d) => d.at);
  const window = times.length
    ? { from: Math.min(...times) - 60_000, to: Math.max(...times) + maxGapMs }
    : { from: 0, to: -1 };
  const { saves, fromFileTime } = withFileTimeSaves(
    chatLogs.flatMap((p) => parseChatLog(readFileSync(p, 'utf-8'))),
    geneFiles,
    window,
  );

  const genomes = new Map<string, { breed: string; genes: Record<string, string>; hash: string }>();
  const missing: string[] = [];
  for (const { file } of saves) {
    const path = join(genesDir, file);
    if (genomes.has(file)) continue;
    if (!existsSync(path)) {
      missing.push(file);
      continue;
    }
    const text = readFileSync(path, 'utf-8');
    const genes: Record<string, string> = {};
    for (const chromosome of Object.values(parseGenome(text).genes)) {
      for (const g of chromosome) genes[toGeneId(g)] = g.gene_type;
    }
    const nameCode = parseGenomeFileHeader(text).name.slice(0, 2);
    const breed =
      breedFromSelectors(Object.entries(genes), selectorBreeds) || HORSE_BREED_ABBREVIATIONS[nameCode] || '';
    const hash = createHash('sha256')
      .update(JSON.stringify(parseGenomeFileGenes(text)))
      .digest('hex');
    genomes.set(file, { breed, genes, hash });
  }

  const codeOf = Object.fromEntries(Object.entries(HORSE_BREED_ABBREVIATIONS).map(([code, name]) => [name, code]));
  const genomeBreeds = Object.fromEntries(
    [...genomes].filter(([, g]) => g.breed).map(([file, g]) => [file, codeOf[g.breed]]),
  );
  const pairs = pairSaves(descriptors, saves, { maxGapMs, genomeBreeds });

  const horses: ProbeHorse[] = [];
  const genomeKeys: Record<string, string> = {};
  const descriptorKeys: Record<string, string> = {};
  pairs.forEach((p, i) => {
    const genome = genomes.get(p.save.file);
    if (p.status !== 'paired' || !p.descriptor || !genome) return;
    // A file saved twice is two observations; keep both apart.
    const id = `${p.save.file}#${i}`;
    horses.push({
      id,
      breed: genome.breed,
      genes: genome.genes,
      params: p.descriptor.params,
      descriptorBreed: p.descriptor.breed,
    });
    genomeKeys[id] = genome.hash;
    descriptorKeys[id] = p.descriptor.key;
  });

  const report = probeAppearance(horses, geneMeta, genomeKeys, descriptorKeys);
  const minutes = (ms: number | null) => (ms === null ? '-' : `${(ms / 60_000).toFixed(1)}m`);
  const out = [
    `${descriptors.length} descriptors, ${saves.length} saves (${fromFileTime.size} by file time), ${missing.length} gene files missing`,
    ...missing.map((f) => `  missing ${f}`),
    '',
    'Pairing',
    ...pairs.map(
      (p) =>
        `  ${p.save.file.padEnd(40)} ${p.status.padEnd(15)} gap ${minutes(p.gapMs).padStart(7)} ${p.descriptor?.breed ?? ''}${fromFileTime.has(p.save.file) ? ' (file time)' : ''}${genomes.has(p.save.file) ? '' : ' (no gene file, not used)'}`,
    ),
    '',
    `1. Determinism: ${report.determinism.length} genome(s) with differing descriptors`,
    ...report.determinism.map((d) => `  ${d.ids.join(', ')}`),
    `2. Breed field: ${report.breed.compared - report.breed.mismatches.length}/${report.breed.compared} agree`,
    ...report.breed.mismatches.map((m) => `  ${m.id}: genome ${m.genomeBreed}, descriptor ${m.descriptorBreed}`),
    '3. Additivity (groups identical on the category genes)',
    ...report.additivity
      .filter((a) => a.groups > 0)
      .map(
        (a) =>
          `  ${a.param.padEnd(18)} ${a.category.padEnd(14)} ${a.consistent}/${a.groups} consistent${a.breaks.length ? `; breaks ${a.breaks.map((b) => b.values.join('/')).join(' ')}` : ''}`,
      ),
    `  untested (no group of two): ${report.additivity
      .filter((a) => a.groups === 0)
      .map((a) => a.param)
      .join(' ')}`,
    `  unmapped: ${report.unmapped.join(' ') || '-'}`,
    `4. Single-gene differences: ${report.singleGene.length}`,
    ...report.singleGene.map(
      (d) =>
        `  ${d.gene} (${d.category}) ${d.ids.join(' vs ')}: changed ${d.changed.join(' ') || '-'}${d.outsidePrior.length ? `; outside prior ${d.outsidePrior.join(' ')}` : ''}`,
    ),
    '5. Ranges',
    ...report.ranges.map((r) => `  ${r.param.padEnd(18)} ${r.min}–${r.max} (${r.distinct} distinct)`),
  ];
  console.log(out.join('\n'));
  if (process.env.APPEARANCE_OUT) {
    writeFileSync(expand(process.env.APPEARANCE_OUT), JSON.stringify({ pairs, report }, null, 2));
  }
});
