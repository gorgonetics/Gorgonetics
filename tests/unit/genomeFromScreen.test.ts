import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildGenomeFile,
  characterOf,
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
    const rows = Array.from({ length: 10 }, () => 'DRxD');
    expect(isCompleteGenome(rows, 'beewasp')).toBe(true);
    expect(isCompleteGenome(['DR?D', ...rows.slice(1)], 'beewasp')).toBe(true);
    expect(isCompleteGenome(['DR_D', ...rows.slice(1)], 'beewasp')).toBe(false);
    expect(isCompleteGenome(rows.slice(1), 'beewasp')).toBe(false);
    expect(speciesForRows(30)).toBeNull();
  });
});
