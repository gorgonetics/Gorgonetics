import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildGenomeFile,
  characterOf,
  GENOME_LAYOUT,
  genomeProblems,
  genomeRows,
  isCompleteGenome,
  speciesForRows,
} from '#lib/utils/genomeFromScreen.js';

// A gene file rebuilt from the Genetics window must be byte-identical to the
// one the game saves, so the content hash (the pet's identity) matches.
// Checked locally against 642 real files; the repo's samples cover both
// species and a short last group.

const SAMPLES = ['Genes_SampleHorse.txt', 'Genes_Roach.txt', 'Genes_SampleFaeBee.txt', 'Genes_BabyFaeBee178.txt'];

describe('gene file from the Genetics window', () => {
  for (const file of SAMPLES) {
    it(`rebuilds ${file} byte for byte`, () => {
      const text = readFileSync(`data/${file}`, 'utf8');
      const rows = genomeRows(text);
      const species = speciesForRows(rows.length);
      expect(species).not.toBeNull();
      if (!species) return;
      // Roach's file has unknown genes (?), which the game draws as their own
      // symbol: still a complete genome.
      expect(isCompleteGenome(rows, species)).toBe(true);
      const entity = text.match(/^Entity=(.*)$/m)?.[1] ?? '';
      expect(buildGenomeFile({ character: characterOf(text) ?? '', entity, species, rows })).toBe(text);
    });
  }

  it('refuses a grid with an unread gene or the wrong row count', () => {
    const rows = GENOME_LAYOUT.beewasp.map((n) => 'D'.repeat(n));
    const first = (r: string) => [r + rows[0].slice(r.length), ...rows.slice(1)];
    expect(isCompleteGenome(rows, 'beewasp')).toBe(true);
    expect(isCompleteGenome(first('DR?D'), 'beewasp')).toBe(true);
    expect(isCompleteGenome(first('DR_D'), 'beewasp')).toBe(false);
    expect(isCompleteGenome(rows.slice(1), 'beewasp')).toBe(false);
    expect(isCompleteGenome([rows[0].slice(1), ...rows.slice(1)], 'beewasp')).toBe(false);
    expect(genomeProblems([rows[0].slice(5), ...rows.slice(1)], 'beewasp')).toEqual(['row 1 is cut off']);
    expect(speciesForRows(30)).toBeNull();
  });
});

describe('genome layout', () => {
  it('matches the sample files row for row', () => {
    for (const [file, species] of [
      ['Genes_SampleHorse.txt', 'horse'],
      ['Genes_SampleFaeBee.txt', 'beewasp'],
    ] as const) {
      const rows = genomeRows(readFileSync(`data/${file}`, 'utf8'));
      expect(rows.map((r) => r.length)).toEqual(GENOME_LAYOUT[species]);
      expect(genomeProblems(rows, species)).toEqual([]);
    }
  });
});

describe('genome problems', () => {
  it('flags a row read longer than the species has', () => {
    const rows = GENOME_LAYOUT.beewasp.map((n) => 'D'.repeat(n));
    expect(genomeProblems([`${rows[0]}R`, ...rows.slice(1)], 'beewasp')).toEqual(['row 1 read too long']);
  });
});
