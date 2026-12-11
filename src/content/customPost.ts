import { PreparedPost } from './slotMapper.js';

/**
 * Builds a queue post from the dashboard's "Create post" composer.
 * Pure: no file or network access, so it is easy to test.
 * NOTE: functions/api/[[route]].js carries a plain-JS port of this file for the
 * Cloudflare deployment — keep the two in sync.
 */

export const CUSTOM_SINGLE_TEMPLATES = [
  'T01-bold-statement',
  'T12-minimal-editorial',
  'T19-photo-diagonal-hero',
  'T02-split-card',
  'T06-quote-card',
  'T03-checklist',
  'T21-steps-timeline',
  'T10-question-poll'
];
const AUTO_TEXT_TEMPLATES = ['T01-bold-statement', 'T12-minimal-editorial', 'T19-photo-diagonal-hero'];
const PHOTO_CATEGORIES = ['work', 'city', 'light'];

export interface CustomPostInput {
  format?: string;
  /** 'custom' = text typed in the composer; 'bank' = an unused post from the content bank. */
  source?: string;
  date?: string;
  time?: string;
  pillar?: string;
  /** Bank source only: the id of one specific bank post to use (its own format is kept). */
  bankId?: string;
  /** Bank source only: a category id (see topics.ts) the picked post must belong to. */
  category?: string;
  template?: string;
  style?: Record<string, unknown>;
  slides?: Array<{ label?: string; headline?: string; body?: string; highlight?: string; points?: string[] }>;
  caption?: string;
  hashtags?: string[] | string;
}

/** Slide text is inserted into template HTML, so angle brackets must not form tags. */
function clean(value: unknown, max: number): string {
  return String(value ?? '')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function contentKey(post: { slides?: any[]; caption?: string }): string {
  const headline = (post.slides?.[0]?.headline || '').toLowerCase().trim();
  return `${headline}|${(post.caption || '').toLowerCase().trim()}`;
}

function axis(value: unknown, count: number): number | undefined {
  if (value === undefined || value === null || value === '' || value === 'auto') return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n < count ? n : undefined;
}

function parseHashtags(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[\s,]+/);
  const tags = list
    .map(t => String(t).trim().replace(/^#*/, ''))
    .filter(t => /^[\p{L}\p{N}_]+$/u.test(t))
    .map(t => `#${t}`);
  return [...new Set(tags)].slice(0, 30);
}

export function buildCustomPost(
  input: CustomPostInput,
  context: {
    bank: any[];
    queue: Array<{ id: string; slides?: any[]; caption?: string }>;
    now?: number;
    /** Says whether a bank post belongs to a category id; supplied by the caller so this file stays import-free. */
    inCategory?: (post: any, categoryId: string) => boolean;
  }
): PreparedPost {
  const now = context.now ?? Date.now();
  let format: 'single' | 'carousel' = input.format === 'carousel' ? 'carousel' : 'single';
  const date = String(input.date || '');
  const time = String(input.time || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Pick a date for the post');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('Pick a time for the post (HH:MM)');

  const style: NonNullable<PreparedPost['design']['style']> = {};
  const rawStyle = input.style || {};
  const tone = axis(rawStyle.tone, 6);
  const type = axis(rawStyle.type, 3);
  const pos = axis(rawStyle.pos, 3);
  if (tone !== undefined) style.tone = tone;
  if (type !== undefined) style.type = type;
  if (pos !== undefined) style.pos = pos;
  if (PHOTO_CATEGORIES.includes(String(rawStyle.photo))) style.photo = String(rawStyle.photo);

  let template: string;
  let slides: any[];
  let caption: string;
  let hashtags: string[];
  let pillar = clean(input.pillar, 30) || 'tips';
  let altText: string;
  let focus: 'hosting' | 'development' | undefined;

  if (input.source === 'bank') {
    let chosen: any;
    if (input.bankId) {
      // The person picked this exact post, so it is used even if it was queued before.
      chosen = context.bank.find(b => b.id === String(input.bankId));
      if (!chosen) throw new Error('That content bank post no longer exists. Refresh and pick another.');
      format = chosen.format === 'carousel' ? 'carousel' : 'single';
    } else {
      const used = new Set(context.queue.map(contentKey));
      const category = clean(input.category, 40);
      const inCategory = context.inCategory;
      const wanted = context.bank.filter(
        b =>
          b.format === format &&
          (!input.pillar || b.pillar === input.pillar) &&
          (!category || !inCategory || inCategory(b, category)) &&
          !used.has(contentKey(b))
      );
      if (!wanted.length) {
        const where = [input.pillar ? `in "${input.pillar}"` : '', category ? `in the "${category}" category` : ''].filter(Boolean).join(' ');
        throw new Error(
          `Every ${format} post${where ? ' ' + where : ''} from the content bank is already in the queue. Pick another category or topic, or write your own.`
        );
      }
      chosen = wanted[now % wanted.length];
    }
    template = chosen.template || (format === 'carousel' ? 'T11-carousel' : 'T01-bold-statement');
    slides = chosen.slides;
    caption = chosen.caption;
    hashtags = chosen.hashtags || ['#HaanHosting'];
    pillar = chosen.pillar || pillar;
    focus = chosen.focus === 'development' ? 'development' : undefined;
    altText = chosen.altText || chosen.slides?.[0]?.headline || 'Haan Hosting post';
  } else {
    const drafts = (Array.isArray(input.slides) ? input.slides : [])
      .map(s => ({
        label: clean(s?.label, 28),
        headline: clean(s?.headline, 110),
        body: clean(s?.body, 260),
        highlight: clean(s?.highlight, 80),
        points: (Array.isArray(s?.points) ? s.points : []).map(p => clean(p, 70)).filter(Boolean).slice(0, 5)
      }))
      .filter(s => s.headline);
    if (!drafts.length) throw new Error('Write a headline for the post');

    if (format === 'carousel') {
      if (drafts.length < 2) throw new Error('A carousel needs at least 2 slides with a headline');
      const list = drafts.slice(0, 8);
      template = 'T11-carousel';
      slides = list.map((s, i) => ({
        slideIndex: i + 1,
        totalSlides: list.length,
        ...(i === 0 ? { isCover: true } : {}),
        badge: s.label || list[0].label || 'Haan Hosting',
        headline: s.headline,
        body: s.body,
        ...(s.points.length ? { bullets: s.points } : {}),
        cta: 'haanhosting.store'
      }));
    } else {
      const s = drafts[0];
      const requested = String(input.template || 'auto');
      template = CUSTOM_SINGLE_TEMPLATES.includes(requested)
        ? requested
        : s.points.length
          ? 'T03-checklist'
          : AUTO_TEXT_TEMPLATES[now % AUTO_TEXT_TEMPLATES.length];
      if (['T03-checklist', 'T21-steps-timeline', 'T10-question-poll'].includes(template) && s.points.length < 2) {
        throw new Error('This layout needs at least 2 points (one per line)');
      }
      slides = [
        {
          label: s.label || 'Haan Hosting',
          badge: s.label || 'Haan Hosting',
          headline: s.headline,
          question: s.headline,
          subline: s.body,
          body: s.body,
          ...(s.highlight ? { highlight: s.highlight, author: s.highlight } : {}),
          ...(s.points.length ? { items: s.points, bentoItems: s.points, options: s.points } : {}),
          cta: 'haanhosting.store'
        }
      ];
    }

    const first = drafts[0];
    const typedCaption = String(input.caption || '').trim().slice(0, 2000);
    const plain = (t: string) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    caption = typedCaption || [plain(first.headline), plain(first.body), '🌐 haanhosting.store'].filter(Boolean).join('\n\n');
    hashtags = parseHashtags(input.hashtags);
    if (!hashtags.length) hashtags = ['#HaanHosting', '#WebHosting', '#VPS'];
    altText = plain(first.headline);
  }

  const taken = new Set(context.queue.map(p => p.id));
  let id = `${date}-custom-${now.toString(36)}`;
  for (let n = 2; taken.has(id); n++) id = `${date}-custom-${now.toString(36)}-${n}`;

  return {
    id,
    date,
    slot: 0,
    scheduledAt: `${date}T${time}:00+05:00`,
    status: 'queued',
    approved: true,
    pillar,
    format,
    template,
    design: {
      palette: 'navy-sky',
      seed: now % 4294967296,
      decoration: 'none',
      layoutVariant: 0,
      ...(Object.keys(style).length ? { style } : {})
    },
    slides,
    caption,
    hashtags,
    altText,
    images: [],
    imageUrls: [],
    igMediaId: null,
    attempts: 0,
    error: null,
    source: 'custom',
    ...(focus ? { focus } : {})
  };
}
