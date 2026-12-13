/**
 * Gene files rebuilt from the game's Genetics window, for players who cannot
 * save the file in game (saving it is VIP-only, per the project owner). The text is laid out byte
 * for byte as the game writes it, so its content hash, and the pet's
 * identity, are the same as if the file had been saved: a later real file
 * for the same animal (same character, same name) imports as the same pet.
 */

export type ScreenSpecies = 'horse' | 'beewasp';

/** Chromosome rows per species, as the gene files have them. */
export const GENOME_ROWS: Record<ScreenSpecies, number> = { horse: 48, beewasp: 10 };

/**
 * Genes per chromosome row. The same in every gene file of a species (all
 * 642 of one player's files: 1 layout per species), so a row of another
 * length was cut off or misread.
 */
export const GENOME_LAYOUT: Record<ScreenSpecies, readonly number[]> = {
  horse: [
    24, 44, 48, 16, 24, 40, 40, 20, 20, 28, 42, 42, 20, 28, 42, 42, 20, 28, 42, 42, 20, 28, 42, 42, 20, 28, 42, 42, 20,
    28, 42, 42, 20, 28, 42, 42, 20, 28, 42, 42, 20, 28, 42, 42, 20, 28, 42, 42,
  ],
  beewasp: [40, 20, 40, 20, 10, 10, 40, 24, 20, 14],
};

/**
 * What is wrong with a grid read off screen, in words for the player; empty
 * when it is whole. Catches a window too small to show every row, one
 * pushed off the screen's edge, and symbols hidden under something else.
 */
export function genomeProblems(rows: readonly string[], species: ScreenSpecies): string[] {
  const layout = GENOME_LAYOUT[species];
  if (rows.length === 0) return ['the gene grid could not be found in the Genetics window'];
  const problems: string[] = [];
  if (rows.length !== layout.length) problems.push(`${rows.length} of ${layout.length} chromosome rows are visible`);
  const short = layout.flatMap((n, i) => (rows[i] !== undefined && rows[i].length < n ? [i + 1] : []));
  if (short.length > 0)
    problems.push(
      short.length === 1
        ? `row ${short[0]} is cut off`
        : `rows ${short.slice(0, 6).join(', ')}${short.length > 6 ? '…' : ''} are cut off`,
    );
  // Longer than the species has: something else beside the grid was taken
  // for symbols.
  const long = layout.flatMap((n, i) => (rows[i] !== undefined && rows[i].length > n ? [i + 1] : []));
  if (long.length > 0) problems.push(`row${long.length === 1 ? '' : 's'} ${long.slice(0, 6).join(', ')} read too long`);
  const unread = rows.reduce((n, r) => n + (r.match(/_/g)?.length ?? 0), 0);
  if (unread > 0)
    problems.push(`${unread} gene${unread === 1 ? '' : 's'} could not be read (something covering the grid?)`);
  return problems;
}

const GENOME_LABEL: Record<ScreenSpecies, string> = { horse: 'Horse', beewasp: 'BeeWasp' };

/** The species a complete grid of `rows` chromosomes belongs to, if any. */
export function speciesForRows(rows: number): ScreenSpecies | null {
  if (rows === 0) return null;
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
  const layout = GENOME_LAYOUT[species];
  return rows.length === layout.length && rows.every((r, i) => r.length === layout[i] && /^[DRx?]+$/.test(r));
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
