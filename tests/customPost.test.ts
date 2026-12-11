import { describe, it, expect } from 'vitest';
import { buildCustomPost } from '../src/content/customPost.js';

const base = { date: '2026-12-15', time: '18:30' };
const ctx = { bank: [] as any[], queue: [] as any[], now: 1_800_000_000_000 };

describe('Dashboard post composer', () => {
  it('builds a single post with the chosen layout, schedule and style', () => {
    const post = buildCustomPost(
      { ...base, format: 'single', template: 'T12-minimal-editorial', style: { tone: 4, type: 'auto', photo: 'city' },
        slides: [{ label: 'Tip', headline: 'Back up before you update', body: 'One click in cPanel.' }], hashtags: 'hosting, #Backups' },
      ctx
    );
    expect(post.template).toBe('T12-minimal-editorial');
    expect(post.scheduledAt).toBe('2026-12-15T18:30:00+05:00');
    expect(post.design.style).toEqual({ tone: 4, photo: 'city' });
    expect(post.slides[0].headline).toBe('Back up before you update');
    expect(post.hashtags).toEqual(['#hosting', '#Backups']);
    expect(post.caption).toContain('Back up before you update');
    expect(post.status).toBe('queued');
    expect(post.images).toEqual([]);
  });

  it('turns points into a checklist when the layout is automatic', () => {
    const post = buildCustomPost(
      { ...base, slides: [{ headline: 'Launch checklist', points: ['SSL on', 'Backups on', ''] }] },
      ctx
    );
    expect(post.template).toBe('T03-checklist');
    expect(post.slides[0].items).toEqual(['SSL on', 'Backups on']);
  });

  it('builds numbered carousel slides and needs at least two', () => {
    const post = buildCustomPost(
      { ...base, format: 'carousel', slides: [{ label: 'Guide', headline: 'One' }, { headline: 'Two', points: ['a', 'b'] }, { headline: '' }] },
      ctx
    );
    expect(post.template).toBe('T11-carousel');
    expect(post.slides.map((s: any) => [s.slideIndex, s.totalSlides, !!s.isCover])).toEqual([[1, 2, true], [2, 2, false]]);
    expect(post.slides[1].bullets).toEqual(['a', 'b']);
    expect(() => buildCustomPost({ ...base, format: 'carousel', slides: [{ headline: 'Only one' }] }, ctx)).toThrow(/at least 2/);
  });

  it('keeps typed angle brackets from becoming HTML on the image', () => {
    const post = buildCustomPost({ ...base, slides: [{ headline: 'Use <b>HTTPS</b>' }] }, ctx);
    expect(post.slides[0].headline).toBe('Use &lt;b&gt;HTTPS&lt;/b&gt;');
    expect(post.caption).toContain('Use <b>HTTPS</b>');
  });

  it('only takes content-bank posts that are not already in the queue', () => {
    const bank = [
      { format: 'single', pillar: 'tips', template: 'T02-split-card', slides: [{ headline: 'A' }], caption: 'a' },
      { format: 'single', pillar: 'tips', template: 'T03-checklist', slides: [{ headline: 'B' }], caption: 'b' }
    ];
    const queue = [{ id: 'x', slides: [{ headline: 'A' }], caption: 'a' }];
    const post = buildCustomPost({ ...base, source: 'bank', pillar: 'tips' }, { bank, queue, now: ctx.now });
    expect(post.slides[0].headline).toBe('B');
    queue.push({ id: 'y', slides: [{ headline: 'B' }], caption: 'b' });
    expect(() => buildCustomPost({ ...base, source: 'bank', pillar: 'tips' }, { bank, queue, now: ctx.now })).toThrow(/already in the queue/);
  });

  it('rejects a missing date, time or headline', () => {
    expect(() => buildCustomPost({ time: '10:00', slides: [{ headline: 'x' }] }, ctx)).toThrow(/date/);
    expect(() => buildCustomPost({ date: '2026-12-15', time: '25:00', slides: [{ headline: 'x' }] }, ctx)).toThrow(/time/);
    expect(() => buildCustomPost({ ...base, slides: [{ headline: '  ' }] }, ctx)).toThrow(/headline/);
  });
});

import { postInCategoryId } from '../src/content/topics.js';
import fs from 'fs';

describe('Picking a bank post by category', () => {
  const realBank = JSON.parse(fs.readFileSync('content/bank/posts.json', 'utf8'));

  it('only picks bank posts in the chosen category', () => {
    for (const category of ['rdp', 'forex', 'app-development']) {
      for (let now = 1; now <= 12; now++) {
        const post = buildCustomPost(
          { format: 'single', source: 'bank', date: '2026-12-20', time: '10:00', pillar: '', category },
          { bank: realBank, queue: [], now, inCategory: postInCategoryId }
        );
        expect(postInCategoryId(post, category)).toBe(true);
      }
    }
  });

  it('says so when the category has no unused post left', () => {
    const onlyRdp = realBank.filter((p: any) => postInCategoryId(p, 'rdp') && p.format === 'single');
    expect(() =>
      buildCustomPost(
        { format: 'single', source: 'bank', date: '2026-12-20', time: '10:00', pillar: '', category: 'rdp' },
        { bank: onlyRdp, queue: onlyRdp, now: 1, inCategory: postInCategoryId }
      )
    ).toThrow(/"rdp" category/);
  });
});

describe('Scheduling one specific bank post', () => {
  const realBank = JSON.parse(fs.readFileSync('content/bank/posts.json', 'utf8'));

  it('uses exactly the chosen post and its own format, even if it was queued before', () => {
    const carousel = realBank.find((p: any) => p.format === 'carousel');
    const post = buildCustomPost(
      { source: 'bank', bankId: carousel.id, date: '2026-12-20', time: '09:30' },
      { bank: realBank, queue: [carousel], now: 5 }
    );
    expect(post.format).toBe('carousel');
    expect(post.slides[0].headline).toBe(carousel.slides[0].headline);
    expect(post.scheduledAt).toBe('2026-12-20T09:30:00+05:00');
  });

  it('refuses an id that is not in the bank', () => {
    expect(() => buildCustomPost({ source: 'bank', bankId: 'nope', date: '2026-12-20', time: '09:30' }, { bank: realBank, queue: [] })).toThrow(/no longer exists/);
  });
});
