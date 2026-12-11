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

import { pickServiceFocus, buildUserPrompt, buildSystemPrompt } from '../src/content/prompt.js';
import { pickBackgroundPhoto } from '../src/render/renderer.js';

describe('Development-services posts', () => {
  it('keeps offer posts on hosting and mixes the rest', () => {
    const focuses = [1, 2, 3, 4, 5].map(slot => pickServiceFocus('2026-12-12', slot, slot === 4 ? 'offers' : 'tips'));
    expect(focuses[3]).toBe('hosting');
    expect(focuses.filter(f => f === 'development').length).toBeGreaterThanOrEqual(2);
    // The development slots move from one day to the next.
    expect(pickServiceFocus('2026-12-12', 1, 'tips')).not.toBe(pickServiceFocus('2026-12-13', 1, 'tips'));
    for (const slot of [1, 2, 3, 4, 5]) expect(pickServiceFocus('2026-12-12', slot, 'offers')).toBe('hosting');
  });

  it('briefs the AI differently for development posts and forbids invented prices', () => {
    const base = { date: '2026-12-12', slot: 1, pillar: 'growth', format: 'single' as const, template: 'T01-bold-statement', recentHeadlines: [], verifiedOffers: [] };
    const dev = buildUserPrompt({ ...base, focus: 'development' });
    const host = buildUserPrompt({ ...base, focus: 'hosting' });
    expect(dev).toMatch(/Service Focus: DEVELOPMENT/);
    expect(dev).toMatch(/Do not pitch hosting plans/);
    expect(host).toMatch(/Service Focus: HOSTING/);
    const system = buildSystemPrompt({ services: { development: [{ name: 'Web Development', summary: 'Sites' }] } });
    expect(system).toMatch(/software development company/);
    expect(system).toMatch(/never state a price/);
  });

  it('gives app and software posts a desk or abstract background, not a skyline', () => {
    for (let seed = 1; seed <= 30; seed++) {
      expect(pickBackgroundPhoto('App Development: your idea deserves an app', seed)).toMatch(/^(work|light)-/);
    }
  });
});

import { resolveTopics, postMatchesTopic, customTopic, TOPICS } from '../src/content/topics.js';
import { pickBankPost } from '../src/content/bank.js';

describe('Choosing topics for generated posts', () => {
  it('resolves ids and free text, ignoring unknown ids', () => {
    const topics = resolveTopics(['app-development', 'nope', 'VPS'], 'Restaurant ordering app');
    expect(topics.map(t => t.id)).toEqual(['app-development', 'vps', 'custom']);
    expect(topics[2].focus).toBe('development');
    expect(resolveTopics('rdp,forex').map(t => t.id)).toEqual(['rdp', 'forex']);
    expect(resolveTopics(undefined, '  ')).toEqual([]);
  });

  it('strips characters that could break out of the prompt or a shell', () => {
    const t = customTopic('Black Friday `rm -rf` ${x}\n<b>sale</b>')!;
    expect(t.label).not.toMatch(/[`${}<>\n]/);
    expect(customTopic('a'.repeat(300))!.label.length).toBe(120);
  });

  it('tells the AI the required topic', () => {
    const prompt = buildUserPrompt({ date: '2026-12-12', slot: 1, pillar: 'tips', format: 'single', template: 'T02-split-card', recentHeadlines: [], verifiedOffers: [], topic: 'Windows RDP — our plans' });
    expect(prompt).toMatch(/REQUIRED TOPIC: .*Windows RDP/);
    expect(buildUserPrompt({ date: '2026-12-12', slot: 1, pillar: 'tips', format: 'single', template: 'T02-split-card', recentHeadlines: [], verifiedOffers: [] })).not.toMatch(/REQUIRED TOPIC/);
  });

  it('falls back to bank posts on the chosen topic', () => {
    for (const id of ['app-development', 'rdp', 'forex', 'wordpress']) {
      const topic = TOPICS.find(t => t.id === id)!;
      for (let i = 0; i < 10; i++) {
        const post = pickBankPost({ pillar: 'tips', format: 'single', usedIds: new Set(), topicMatch: p => postMatchesTopic(p, topic) });
        expect(postMatchesTopic(post, topic)).toBe(true);
      }
    }
  });

  it('keeps hosting topics off development posts and the other way round', () => {
    const dev = { focus: 'development', slides: [{ headline: 'We build your app on a VPS' }], caption: '' };
    expect(postMatchesTopic(dev, TOPICS.find(t => t.id === 'vps')!)).toBe(false);
    expect(postMatchesTopic(dev, TOPICS.find(t => t.id === 'app-development')!)).toBe(true);
  });
});

import { qualityProblems, TEMPLATE_BRIEFS, normalizeSlide, DEVELOPMENT_TEMPLATES } from '../src/content/templateBriefs.js';
import fsq from 'fs';

describe('Post quality checks', () => {
  const ok = { template: 'T16-bento-grid', format: 'single', caption: 'A caption.', slides: [{ headline: 'Four things your site needs', items: ['Fast pages', 'Free SSL', 'Daily backups', 'Real support'] }] };

  it('has a brief for every layout the generator can choose', () => {
    const dirs = fsq.readdirSync('templates').filter(d => /^T\d{2}-/.test(d));
    expect(dirs.filter(d => !TEMPLATE_BRIEFS[d])).toEqual([]);
    expect(DEVELOPMENT_TEMPLATES.every(t => TEMPLATE_BRIEFS[t])).toBe(true);
  });

  it('accepts a complete post and rejects one the renderer would pad with stock text', () => {
    expect(qualityProblems(ok)).toEqual([]);
    expect(qualityProblems({ ...ok, slides: [{ headline: 'Four things your site needs', body: 'x' }] })[0]).toMatch(/missing exactly 4 items/);
    expect(qualityProblems({ ...ok, template: 'T15-vs-comparison', slides: [{ headline: 'Old way vs new way' }] })[0]).toMatch(/beforeText/);
  });

  it('rejects hype, over-long headlines and unverified performance claims', () => {
    const withHeadline = (headline: string) => qualityProblems({ ...ok, slides: [{ ...ok.slides[0], headline }] }).join(' ');
    expect(withHeadline('Unlock seamless growth for your brand')).toMatch(/hype/);
    expect(withHeadline('x'.repeat(95))).toMatch(/max 80/);
    expect(qualityProblems({ ...ok, caption: 'Trade with zero slippage on our RDP.' }).join(' ')).toMatch(/unverified/);
    expect(qualityProblems({ ...ok, caption: 'Only 0.8ms to London brokers.' }).join(' ')).toMatch(/unverified/);
    expect(qualityProblems({ ...ok, caption: '99.9% uptime SLA and 10 Gbps ports.' })).toEqual([]);
  });

  it('tolerates common alternative field names', () => {
    const s = normalizeSlide({ headline: 'A vs B', before: 'slow', after: 'fast', steps: ['a', 'b', 'c'] });
    expect(s.beforeText).toBe('slow');
    expect(s.afterText).toBe('fast');
    expect(s.items).toEqual(['a', 'b', 'c']);
  });

  it('keeps layouts free of latency figures we cannot verify', () => {
    for (const t of ['T14-datacenter-spotlight', 'T17-forex-telemetry']) {
      expect(fsq.readFileSync(`templates/${t}/template.html`, 'utf8')).not.toMatch(/\d\s?ms\b|Equinix/i);
    }
  });
});
