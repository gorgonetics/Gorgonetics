/**
 * Gene files rebuilt from the game's Genetics window, for players who cannot
 * save the file in game (saving it is VIP-only). The text is laid out byte
 * for byte as the game writes it, so its content hash, and the pet's
 * identity, are the same as if the file had been saved: a later real file
 * for the same animal (same character, same name) imports as the same pet.
 */

export type ScreenSpecies = 'horse' | 'beewasp';

/** Chromosome rows per species, as the gene files have them. */
export const GENOME_ROWS: Record<ScreenSpecies, number> = { horse: 48, beewasp: 10 };

const GENOME_LABEL: Record<ScreenSpecies, string> = { horse: 'Horse', beewasp: 'BeeWasp' };

/** The species a complete grid of `rows` chromosomes belongs to, if any. */
export function speciesForRows(rows: number): ScreenSpecies | null {
  for (const [species, n] of Object.entries(GENOME_ROWS) as [ScreenSpecies, number][]) {
    if (n === rows) return species;
  }
  return null;
}

/**
 * Every row read in full: only gene letters, where `?` is the game's own
 * unknown gene (written as `?` in its files too) and `_` a cell the screen
 * read could not make out.
 */
export function isCompleteGenome(rows: readonly string[], species: ScreenSpecies): boolean {
  return rows.length === GENOME_ROWS[species] && rows.every((r) => r.length > 0 && /^[DRx?]+$/.test(r));
}

/**
 * The gene file text. Layout as the game writes it: `NN=` then seven spaces,
 * genes in fours, each full group followed by a space (a short last group is
 * not), `\n` line ends.
 */
export function buildGenomeFile(opts: {
  character: string;
  entity: string;
  species: ScreenSpecies;
  rows: readonly string[];
}): string {
  const lines = [
    '[Overview]',
    'Format=v1.0',
    `Character=${opts.character}`,
    `Entity=${opts.entity}`,
    `Genome=${GENOME_LABEL[opts.species]}`,
    '',
    '[Genes]',
  ];
  opts.rows.forEach((row, i) => {
    let genes = '';
    for (let j = 0; j < row.length; j += 4) {
      const group = row.slice(j, j + 4);
      genes += group.length === 4 ? `${group} ` : group;
    }
    lines.push(`${String(i + 1).padStart(2, '0')}=       ${genes}`);
  });
  return `${lines.join('\n')}\n`;
}

/** The gene rows of a gene file, letters only (`?` kept: some files have unknown genes). */
export function genomeRows(text: string): string[] {
  const rows: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(\d{2})=(.*)$/);
    if (m) rows.push(m[2].replace(/[^DRx?]/g, ''));
  }
  return rows;
}

/** The `Character=` line of a gene file, if present. */
export function characterOf(text: string): string | null {
  const m = text.match(/^Character=(.*)$/m);
  return m ? m[1].trim() || null : null;
}
