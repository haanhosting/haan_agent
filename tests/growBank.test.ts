import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { growBank, bankRejection, BANK_RECIPES } from '../src/content/growBank.js';

const tmp = path.join(os.tmpdir(), `haan-bank-test-${process.pid}.json`);
afterEach(() => { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); });

const fakePost = (o: any, headline: string, extra: any = {}) => ({
  pillar: o.pillar, format: o.format, template: o.template,
  slides: o.format === 'carousel'
    ? [1, 2, 3].map(i => ({ headline: `${headline} part ${i}`, cta: 'haanhosting.store' }))
    : [{ headline, cta: 'haanhosting.store', items: ['a', 'b'], myth: 'm', fact: 'f', options: [{ letter: 'A', text: 'x' }, { letter: 'B', text: 'y' }], ...extra }],
  caption: 'c'.repeat(60), hashtags: ['#a', '#b', '#c', '#d', '#e'], altText: 'alt text here'
});

describe('Growing the content bank', () => {
  it('appends new posts with ids and keeps what was there', async () => {
    fs.writeFileSync(tmp, JSON.stringify([{ id: 'bank-001', pillar: 'tips', slides: [{ headline: 'Old post about backups' }] }]));
    const words = ['Zebra caching', 'Quantum DNS', 'Orange firewall'];
    let n = 0;
    const res = await growBank({ count: 3, date: '2026-12-11', bankFile: tmp, generate: async (o: any) => fakePost(o, words[n++]) as any });
    const bank = JSON.parse(fs.readFileSync(tmp, 'utf8'));
    expect(res.added).toHaveLength(3);
    expect(bank).toHaveLength(4);
    expect(bank[0].id).toBe('bank-001');
    expect(bank[1]).toMatchObject({ id: 'bank-ai-20261211-1', source: 'ai', addedAt: '2026-12-11' });
    expect(new Set(bank.map((p: any) => p.id)).size).toBe(4);
  });

  it('skips a post that repeats an existing headline, including one added in the same run', async () => {
    fs.writeFileSync(tmp, JSON.stringify([{ id: 'bank-001', pillar: 'tips', slides: [{ headline: 'Speed up your WordPress site today' }] }]));
    const headlines = ['Speed up your WordPress site today', 'Totally different firewall advice', 'Totally different firewall advice'];
    let n = 0;
    const res = await growBank({ count: 3, date: '2026-12-11', bankFile: tmp, generate: async (o: any) => fakePost(o, headlines[n++]) as any });
    expect(res.added).toHaveLength(1);
    expect(res.skipped).toHaveLength(2);
    expect(res.skipped[0]).toMatch(/too similar/);
  });

  it('leaves the bank untouched when no AI provider answers', async () => {
    fs.writeFileSync(tmp, '[]');
    const res = await growBank({ count: 2, date: '2026-12-11', bankFile: tmp, generate: async () => null });
    expect(res.added).toHaveLength(0);
    expect(res.skipped).toHaveLength(2);
    expect(fs.readFileSync(tmp, 'utf8')).toBe('[]');
  });

  it('rejects posts missing the fields their layout needs', () => {
    const recipe = { pillar: 'tips', template: 'T03-checklist', format: 'single' as const };
    expect(bankRejection(fakePost(recipe, 'Launch list', { items: ['only one'] }) as any, recipe, [])).toMatch(/items/);
    expect(bankRejection(fakePost(recipe, 'Launch list') as any, recipe, [])).toBeNull();
    expect(bankRejection(fakePost({ ...recipe, template: 'T01-bold-statement' }, 'x y z') as any, recipe, [])).toMatch(/wrong template/);
  });

  it('starts from a different recipe on consecutive nights', async () => {
    const seen: string[] = [];
    for (const date of ['2026-12-11', '2026-12-12']) {
      await growBank({ count: 5, date, bankFile: tmp, generate: async (o: any) => { seen.push(`${o.pillar}/${o.template}`); return null; } });
    }
    expect(seen.slice(0, 5)).not.toEqual(seen.slice(5));
    expect(new Set(seen).size).toBeGreaterThan(5);
    expect(BANK_RECIPES.some(r => r.pillar === 'offers')).toBe(false);
  });
});
