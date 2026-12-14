import { describe, it, expect } from 'vitest';
import { mapModelCode, needsCrossLayoutArrange, supportsNozzleOffsetCali } from '../../utils/printerModel';

describe('mapModelCode', () => {
  // A real P1P 3MF carries C11 next to "Bambu Lab P1P"; the X1 Carbon's code
  // is BL-P001. The C-codes used to be shifted onto the wrong printers, and a
  // discovered printer is saved under the mapped name.
  it.each([
    ['BL-P001', 'X1C'],
    ['BL-P002', 'X1'],
    ['C13', 'X1E'],
    ['C11', 'P1P'],
    ['C12', 'P1S'],
    ['N7', 'P2S'],
    ['N6', 'X2D'],
    ['O1D', 'H2D'],
    ['N10', 'H3C'],
    ['N2S', 'A1'],
    ['N1', 'A1 Mini'],
    ['A11', 'A1'],
    ['A12', 'A1 Mini'],
    ['A04', 'A1 Mini'],
  ])('maps %s to %s', (code, name) => {
    expect(mapModelCode(code)).toBe(name);
  });

  it('keeps display names and unknown values as they are', () => {
    expect(mapModelCode('P1S')).toBe('P1S');
    expect(mapModelCode('Future printer')).toBe('Future printer');
  });

  it('returns an empty string for a missing model', () => {
    expect(mapModelCode(null)).toBe('');
    expect(mapModelCode('')).toBe('');
  });
});

describe('supportsNozzleOffsetCali (#3886)', () => {
  it.each(['H2D', 'H2D Pro', 'H2C', 'X2D', 'H3C', 'N10', 'P3C', 'N11', 'h3c'])('%s takes the choice', (model) => {
    expect(supportsNozzleOffsetCali(model)).toBe(true);
  });

  it.each(['P1S', 'X1C', 'H2S', 'P2S', 'A1 Mini', '', null])('%s does not', (model) => {
    expect(supportsNozzleOffsetCali(model)).toBe(false);
  });

  it('a printer reporting two nozzles does', () => {
    expect(supportsNozzleOffsetCali('Unknown', 2)).toBe(true);
  });
});

describe('needsCrossLayoutArrange', () => {
  it('enables auto-arrange across different bed sizes or dual-nozzle classes', () => {
    expect(needsCrossLayoutArrange('A1 Mini', 'P2S')).toBe(true);
    expect(needsCrossLayoutArrange('Bambu Lab A1 mini', 'P2S')).toBe(true);
    expect(needsCrossLayoutArrange('H2C', 'P2S')).toBe(true);
    expect(needsCrossLayoutArrange('H2S', 'P2S')).toBe(true);
  });

  it('keeps deliberate layouts on same-bed single-nozzle models', () => {
    expect(needsCrossLayoutArrange('X1C', 'P2S')).toBe(false);
    expect(needsCrossLayoutArrange('P1S', 'P2S')).toBe(false);
    expect(needsCrossLayoutArrange('A1', 'P2S')).toBe(false);
    expect(needsCrossLayoutArrange(null, 'P2S')).toBe(false);
  });
});
