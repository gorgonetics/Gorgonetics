import { describe, expect, it } from 'vitest';
import { ctcLogLikelihood, greedyText, type OcrStep, ocrSlips, stepsAfter } from '#lib/utils/ocrScore.js';
import { identifyPet } from '#lib/utils/stablePanel.js';

/**
 * Steps as the model gives them for `text`: each character sure (the real
 * model puts 1e-5 or less on what it does not see) unless `close` gives its
 * runner-up and how likely that is, each followed by a blank step.
 */
function stepsFor(text: string, close: Record<number, [string, number]> = {}): OcrStep[] {
  const blank: OcrStep = [['', Math.log(1 - 1e-5)]];
  const out: OcrStep[] = [blank];
  Array.from(text).forEach((c, i) => {
    const alt = close[i];
    const step: OcrStep = alt
      ? [
          [c, Math.log(1 - alt[1] - 1e-5)],
          [alt[0], Math.log(alt[1])],
        ]
      : [[c, Math.log(1 - 1e-5)]];
    out.push(step, blank);
  });
  return out;
}

describe('ocrScore', () => {
  it('spells what the model read', () => {
    expect(greedyText(stepsFor('Sb Sint'))).toBe('Sb Sint');
  });

  it('scores the name read as likeliest, and a close call nearly as likely', () => {
    // "5int" read as "Sint": S won at 0.55 against 0.44 for 5.
    const steps = stepsFor('Sb 7D2 KEEP Sint', { 12: ['5', 0.44] });
    expect(ocrSlips('Sb 7D2 KEEP Sint', steps)).toBe(0);
    expect(ocrSlips('Sb 7D2 KEEP 5int', steps)).toBeLessThan(0.1);
    // A character the model never considered costs a full slip or more.
    expect(ocrSlips('Sb 7D2 KEEP 8int', steps)).toBeGreaterThan(1);
  });

  it('tells F from M by what the model saw', () => {
    const steps = stepsFor('F 8B2 44I3 folder');
    expect(ocrSlips('F 8B2 44I3 folder', steps)).toBe(0);
    expect(ocrSlips('M 8B2 44I3 folder', steps)).toBeGreaterThan(1);
  });

  it('ignores spaces and allows a stray character or two after the name', () => {
    const steps = stepsFor('F 8B2 44I3 folder S');
    expect(ocrSlips('F8B2 44I3folder', stepsFor('F 8B2 44I3 folder'))).toBe(0);
    const stray = ocrSlips('F 8B2 44I3 folder', steps);
    expect(stray).toBeGreaterThan(0.5);
    expect(stray).toBeLessThan(1.5);
    // A name that is only the start of what was read is not it.
    expect(ocrSlips('F 8B2', steps)).toBeGreaterThan(3);
  });

  it('cuts a label off the steps', () => {
    const steps = stepsFor('Name: Roach');
    expect(greedyText(stepsAfter(steps, ':') ?? [])).toBe('Roach');
    expect(stepsAfter(steps, 'zz')).toBeNull();
  });

  it('cuts all of a wide colon off, not just its first step', () => {
    const sure = (c: string): OcrStep => [[c, Math.log(1 - 1e-5)]];
    const steps = ['N', 'a', 'm', 'e', ':', ':', ':', 'R', '', 'o'].map(sure);
    const after = stepsAfter(steps, ':') ?? [];
    expect(after[0][0][0]).toBe('R');
    expect(ocrSlips('Ro', after)).toBe(0);
  });

  it('scores a name with a letter the model cannot read as its plain letter', () => {
    const steps = stepsFor('Zoe');
    expect(ocrSlips('Zoë', steps)).toBeGreaterThan(0);
    expect(ocrSlips('Zoë', steps)).toBeLessThan(0.5);
    // Anything else it cannot read costs one slip.
    expect(ocrSlips('Zo✓', steps)).toBeCloseTo(1, 1);
  });

  it('keeps the same letter in two cases apart, as two characters', () => {
    // One "o" on screen is not "Oo".
    expect(ocrSlips('Oo', stepsFor('o'))).toBeGreaterThan(1);
  });

  it('keeps the likelier entry of a label listed twice', () => {
    const steps: OcrStep[] = [
      [['', 0]],
      [
        ['E', Math.log(0.99)],
        ['E', Math.log(0.001)],
      ],
      [['', 0]],
    ];
    expect(ocrSlips('E', steps)).toBe(0);
  });

  it('is CTC: likelihoods are probabilities', () => {
    const ll = ctcLogLikelihood('ab', stepsFor('ab'));
    expect(ll).toBeLessThanOrEqual(0);
    expect(ll).toBeGreaterThan(Math.log(0.5));
  });
});

describe('identifyPet with the model steps', () => {
  const pet = (name: string) => ({ name });

  it('matches the name the pixels show, not the look-alike the text says', () => {
    const fiveInt = pet('Sb 7D2 KEEP 5int');
    const read = { text: 'Sb 7D2 KEEP Sint', steps: stepsFor('Sb 7D2 KEEP Sint', { 12: ['5', 0.44] }) };
    expect(identifyPet([read], [fiveInt, pet('Roach')])).toEqual({ kind: 'match', pet: fiveInt });
  });

  it('tells two pets apart by one letter the model was sure of', () => {
    const female = pet('F 8B2 44I3 folder');
    const male = pet('M 8B2 44I3 folder');
    const read = { text: 'F 8B2 4413 folder S', steps: stepsFor('F 8B2 44I3 folder S') };
    expect(identifyPet([read], [male, female])).toEqual({ kind: 'match', pet: female });
  });

  it('asks when the model made a close call between two pets', () => {
    const sint = pet('Sb 7D2 KEEP Sint');
    const fiveInt = pet('Sb 7D2 KEEP 5int');
    const read = { text: 'Sb 7D2 KEEP Sint', steps: stepsFor('Sb 7D2 KEEP Sint', { 12: ['5', 0.44] }) };
    expect(identifyPet([read], [sint, fiveInt])).toEqual({ kind: 'choose', pets: [sint, fiveInt] });
  });

  it('asks when the model cannot tell two names apart', () => {
    const a = pet('Kb M 0 30 47 24 6 5 11');
    const b = pet('Kb M 0 30 47 24 65 11');
    const read = { text: 'Kb M 0 30 47 24 65 11', steps: stepsFor('Kb M 0 30 47 24 65 11') };
    expect(identifyPet([read], [a, b])).toEqual({ kind: 'choose', pets: [a, b] });
  });
});
