import { describe, expect, it } from 'vitest';
import {
  calculateWinterVillageTotal,
  normaliseWinterVillageSelection
} from './winterVillageCalculator';

describe('winterVillageCalculator', () => {
  it('prices A-frame Winter Village Stay for 2 nights', () => {
    const result = calculateWinterVillageTotal({
      productId: 'stay',
      accommodationId: 'a-frame',
      nights: 2
    });
    expect(result.total).toBe(190);
    expect(result.totalCents).toBe(19000);
    expect(result.deposit).toBeUndefined();
    expect(result.depositCents).toBeUndefined();
    expect(result.normalised.nights).toBe(2);
    expect(result.normalised.guests).toBe(2);
  });

  it('prices Luxury Cabin Winter Village Stay for 3 nights', () => {
    const result = calculateWinterVillageTotal({
      productId: 'stay',
      accommodationId: 'lux-cabin',
      nights: 3
    });
    expect(result.total).toBe(420);
    expect(result.totalCents).toBe(42000);
  });

  it('enforces Stone House minimum occupancy on stays', () => {
    const result = calculateWinterVillageTotal({
      productId: 'stay',
      accommodationId: 'stone-house',
      nights: 2,
      guests: 1
    });
    expect(result.normalised.guests).toBe(3);
    expect(result.total).toBe(180);
    expect(result.warnings.some((w) => /minimum/i.test(w))).toBe(true);
  });

  it('enforces Stone House maximum occupancy on stays', () => {
    const result = calculateWinterVillageTotal({
      productId: 'stay',
      accommodationId: 'stone-house',
      nights: 2,
      guests: 8
    });
    expect(result.normalised.guests).toBe(6);
    expect(result.total).toBe(360);
    expect(result.warnings.some((w) => /maximum/i.test(w))).toBe(true);
  });

  it('adds optional €45 wellness on Winter Village Stay', () => {
    const result = calculateWinterVillageTotal({
      productId: 'stay',
      accommodationId: 'a-frame',
      nights: 2,
      wellnessSelected: true
    });
    expect(result.total).toBe(235);
    expect(result.totalCents).toBe(23500);
    expect(result.lines.some((line) => /sauna/i.test(line.label))).toBe(true);
  });

  it('does not charge wellness on hosted packages even if selected', () => {
    const result = calculateWinterVillageTotal({
      productId: 'parent-child',
      accommodationId: 'a-frame',
      wellnessSelected: true
    });
    expect(result.total).toBe(420);
    expect(result.lines.some((line) => /sauna/i.test(line.label))).toBe(false);
  });

  it('uses Parent & Child fixed package prices', () => {
    expect(
      calculateWinterVillageTotal({
        productId: 'parent-child',
        accommodationId: 'a-frame'
      }).total
    ).toBe(420);
    expect(
      calculateWinterVillageTotal({
        productId: 'parent-child',
        accommodationId: 'lux-cabin'
      }).total
    ).toBe(520);
  });

  it('uses Christmas fixed package prices', () => {
    expect(
      calculateWinterVillageTotal({
        productId: 'christmas',
        accommodationId: 'a-frame'
      }).total
    ).toBe(790);
    expect(
      calculateWinterVillageTotal({
        productId: 'christmas',
        accommodationId: 'lux-cabin'
      }).total
    ).toBe(950);
  });

  it('calculates Parent & Child Stone House adults and children', () => {
    const result = calculateWinterVillageTotal({
      productId: 'parent-child',
      accommodationId: 'stone-house',
      adults: 2,
      children4to12: 1,
      under4: 0
    });
    expect(result.total).toBe(520);
  });

  it('calculates Christmas Stone House adults and children', () => {
    const result = calculateWinterVillageTotal({
      productId: 'christmas',
      accommodationId: 'stone-house',
      adults: 2,
      children4to12: 2,
      under4: 0
    });
    expect(result.total).toBe(960);
  });

  it('keeps children under 4 free', () => {
    const result = calculateWinterVillageTotal({
      productId: 'christmas',
      accommodationId: 'stone-house',
      adults: 2,
      children4to12: 1,
      under4: 1
    });
    expect(result.total).toBe(800);
    expect(result.lines.some((line) => /under 4/i.test(line.label) && line.amount === 0)).toBe(
      true
    );
  });

  it('prices Stone House stay for 6 guests, 2 nights, with wellness at €405', () => {
    const result = calculateWinterVillageTotal({
      productId: 'stay',
      accommodationId: 'stone-house',
      nights: 2,
      guests: 6,
      wellnessSelected: true
    });
    expect(result.normalised.guests).toBe(6);
    expect(result.normalised.nights).toBe(2);
    expect(result.normalised.wellnessSelected).toBe(true);
    expect(result.total).toBe(405);
  });

  it('enforces Stone House min/max on hosted packages', () => {
    const tooFew = normaliseWinterVillageSelection({
      productId: 'parent-child',
      accommodationId: 'stone-house',
      adults: 1,
      children4to12: 0,
      under4: 0
    });
    expect(tooFew.guests).toBe(3);

    const tooMany = normaliseWinterVillageSelection({
      productId: 'christmas',
      accommodationId: 'stone-house',
      adults: 4,
      children4to12: 2,
      under4: 2
    });
    expect(tooMany.guests).toBe(6);
  });

  it('enforces minimum nights on Winter Village Stay', () => {
    const result = calculateWinterVillageTotal({
      productId: 'stay',
      accommodationId: 'a-frame',
      nights: 1
    });
    expect(result.normalised.nights).toBe(2);
    expect(result.total).toBe(190);
  });

  it('exposes only full-payment totals with no deposit fields', () => {
    const result = calculateWinterVillageTotal({
      productId: 'stay',
      accommodationId: 'a-frame',
      nights: 3
    });
    expect(result.total).toBe(285);
    expect(result.totalCents).toBe(28500);
    expect(result).not.toHaveProperty('deposit');
    expect(result).not.toHaveProperty('depositCents');
    expect(result).not.toHaveProperty('balance');
    expect(result).not.toHaveProperty('balanceCents');
    expect(result).not.toHaveProperty('balanceLabel');
  });
});
