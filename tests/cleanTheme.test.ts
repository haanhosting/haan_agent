import { describe, it, expect } from 'vitest';
import { getDesignClasses, mixSeed, pickBackgroundPhoto } from '../src/render/renderer.js';

describe('Clean theme design variety', () => {
  it('derives the same design classes for the same seed', () => {
    expect(getDesignClasses(4074135864)).toBe(getDesignClasses(4074135864));
    expect(getDesignClasses(4074135864)).toMatch(/^clean tone-[0-5] shade-[0-2] hdr-[0-2] type-[0-2] pos-[0-2]$/);
  });

  it('spreads consecutive seeds across many different designs', () => {
    const designs = new Set(Array.from({ length: 60 }, (_, i) => getDesignClasses(1000 + i)));
    expect(designs.size).toBeGreaterThan(40);
  });

  it('gives each design axis an independent value', () => {
    expect(mixSeed(1000, 1)).not.toBe(mixSeed(1000, 2));
  });

  it('matches the background photo to the post topic', () => {
    for (let seed = 1; seed <= 40; seed++) {
      expect(pickBackgroundPhoto('Forex VPS latency', seed)).toMatch(/^(city|light)-/);
      expect(pickBackgroundPhoto('WordPress plugin tip', seed)).toMatch(/^(work|light)-/);
    }
  });

  it('uses many different photos across posts', () => {
    const photos = new Set(Array.from({ length: 80 }, (_, i) => pickBackgroundPhoto('Quote of the day', 500 + i * 7)));
    expect(photos.size).toBeGreaterThan(20);
  });
});
