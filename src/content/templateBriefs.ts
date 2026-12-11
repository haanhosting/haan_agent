/**
 * What each layout shows, told to the AI so it writes exactly the fields that
 * layout needs, and checked afterwards so a post never reaches the renderer
 * with gaps (the renderer would fill those with stock hosting text).
 */
export interface TemplateBrief {
  /** JSON fields for one slide, as shown to the AI. */
  fields: string;
  /** Set when the layout only suits one subject; it then overrides the audience angle. */
  subject?: string;
  /** Why a slide can't be used with this layout, or null when it can. */
  missing: (slide: any) => string | null;
}

const list = (v: unknown, min: number, max = 8): boolean =>
  Array.isArray(v) && v.length >= min && v.length <= max && v.every(x => typeof x === 'string' && x.trim().length > 0);
const text = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0;
const need = (ok: boolean, what: string): string | null => (ok ? null : what);

const HEAD = `"headline": "the hook (max 60 characters)"`;
const BODY = `"body": "one or two plain sentences that pay off the headline (max 170 characters)"`;

export const TEMPLATE_BRIEFS: Record<string, TemplateBrief> = {
  'T01-bold-statement': { fields: `${HEAD}, ${BODY}`, missing: s => need(text(s.body), 'body') },
  'T02-split-card': {
    fields: `${HEAD}, ${BODY}, "highlight": "the single most important takeaway in 3-6 words"`,
    missing: s => need(text(s.body), 'body')
  },
  'T03-checklist': {
    fields: `${HEAD}, "items": ["3 to 5 checklist points, 4-9 words each, same grammatical form"]`,
    missing: s => need(list(s.items, 3, 5), '3-5 items')
  },
  'T04-big-number': {
    fields: `${HEAD}, ${BODY}, "statNumber": "one verified figure shown huge, e.g. 10 Gbps, 99.9%, 24/7", "statLabel": "2-3 words naming the figure"`,
    missing: s => need(text(s.statNumber) && text(s.statLabel), 'statNumber and statLabel')
  },
  'T05-offer-poster': {
    fields: `${HEAD}, "planName": "exact verified plan name", "price": "its exact verified price", "specs": ["4 verified specs"], "ctaButtonText": "Order at haanhosting.store"`,
    missing: s => need(text(s.planName) && text(s.price) && list(s.specs, 3, 6), 'planName, price and specs')
  },
  'T06-quote-card': {
    fields: `"headline": "a quotable line of advice in our own voice (max 110 characters, no invented customer quotes)", "author": "Haan Hosting", "role": "2-3 words, e.g. Development Team"`,
    missing: s => need(text(s.author), 'author')
  },
  'T07-myth-fact': {
    fields: `"headline": "the topic in a few words", "myth": "a belief people really hold (max 90 characters)", "fact": "the correction, concrete and useful (max 140 characters)"`,
    missing: s => need(text(s.myth) && text(s.fact), 'myth and fact')
  },
  'T08-browser-mockup': {
    fields: `${HEAD}, "contentTitle": "a short title shown inside a browser window (max 45 characters)", ${BODY}, "urlDomain": "haanhosting.store"`,
    missing: s => need(text(s.contentTitle) && text(s.body), 'contentTitle and body')
  },
  'T09-terminal': {
    subject: 'a practical server or command-line tip for people who manage their own VPS',
    fields: `${HEAD}, ${BODY}, "command": "one real, safe shell command", "output": "its realistic short output", "successLine": "a one-line result"`,
    missing: s => need(text(s.command) && text(s.output), 'command and output')
  },
  'T10-question-poll': {
    fields: `"headline": "a question people want to answer (max 70 characters)", "options": [{"letter": "A", "text": "..."}, {"letter": "B", "text": "..."}] (2 to 4 options, max 30 characters each), "promptText": "Comment your answer below"`,
    missing: s => need(Array.isArray(s.options) && s.options.length >= 2 && s.options.length <= 4, '2-4 options')
  },
  'T11-carousel': {
    fields: `(3 to 5 slides) each: ${HEAD}, ${BODY}, "bullets": ["2-3 points, 3-7 words each"], "slideIndex": 1, "totalSlides": 4, "isCover": true only on the first. Slide 1 is the hook, the middle slides each teach one thing, the last slide sums up and says what to do next`,
    missing: s => need(text(s.body) || list(s.bullets, 1), 'body or bullets')
  },
  'T12-minimal-editorial': { fields: `${HEAD}, ${BODY}`, missing: s => need(text(s.body), 'body') },
  'T13-cyber-hero-bg': {
    fields: `${HEAD}, ${BODY}, "highlight": "the key takeaway in 3-6 words"`,
    missing: s => need(text(s.body), 'body')
  },
  'T14-datacenter-spotlight': {
    subject: 'our three server locations (New York, London, Singapore) and why choosing a nearby one matters', fields: `${HEAD} (about server locations), ${BODY}`, missing: s => need(text(s.body), 'body') },
  'T15-vs-comparison': {
    fields: `${HEAD}, "beforeText": "the worse way, concretely (max 110 characters)", "afterText": "the better way, concretely (max 110 characters)" (use exactly the field names beforeText and afterText)`,
    missing: s => need((text(s.beforeText) && text(s.afterText)) || (text(s.myth) && text(s.fact)), 'beforeText and afterText')
  },
  'T16-bento-grid': {
    fields: `${HEAD}, "items": ["exactly 4 short benefits, 3-6 words each"]`,
    missing: s => need(list(s.items, 4, 4), 'exactly 4 items')
  },
  'T17-forex-telemetry': {
    subject: 'forex traders running MT4/MT5 robots on our Windows RDP or VPS', fields: `${HEAD} (about forex trading on our RDP/VPS), ${BODY}`, missing: s => need(text(s.body), 'body') },
  'T18-vip-promo-poster': {
    fields: `${HEAD}, "priceBadge": "a verified plan and price, e.g. Starter Cloud VPS · $11.99/mo", ${BODY}`,
    missing: s => need(text(s.priceBadge) && text(s.body), 'priceBadge and body')
  },
  'T19-photo-diagonal-hero': {
    fields: `${HEAD}, ${BODY}, "highlight": "the key takeaway in 3-6 words"`,
    missing: s => need(text(s.body), 'body')
  },
  'T20-stat-dashboard': {
    fields: `${HEAD}, "statNumber": "one verified figure shown huge, e.g. 10 Gbps, 99.9%, 24/7", "statLabel": "2-3 words naming it", "items": ["exactly 3 supporting facts, 2-4 words each"]`,
    missing: s => need(text(s.statNumber) && text(s.statLabel) && list(s.items, 3, 3), 'statNumber, statLabel and 3 items')
  },
  'T21-steps-timeline': {
    fields: `${HEAD}, "items": ["3 to 5 steps in order, 4-8 words each, each starting with a verb"]`,
    missing: s => need(list(s.items, 3, 5), '3-5 steps')
  },
  'T22-guarantee-seal': {
    fields: `${HEAD}, "statNumber": "one verified promise shown huge, e.g. 99.9%, 24/7", "statLabel": "2-3 words naming it", "items": ["exactly 3 things we commit to, 3-7 words each"]`,
    missing: s => need(text(s.statNumber) && text(s.statLabel) && list(s.items, 3, 3), 'statNumber, statLabel and 3 items')
  },
  'T23-pricing-tier': {
    fields: `${HEAD}, "planName": "exact verified plan name", "price": "its exact verified price", "items": ["4 verified specs"]`,
    missing: s => need(text(s.planName) && text(s.price) && list(s.items, 3, 6), 'planName, price and items')
  },
  'T24-global-locations': {
    subject: 'our three server locations (New York, London, Singapore)',
    fields: `${HEAD} (about server locations), ${BODY}, "items": ["USA · New York", "UK · London", "Singapore"]`,
    missing: s => need(text(s.body) && list(s.items, 2, 4), 'body and location items')
  }
};

/**
 * Layouts that make sense for development-services posts. The others show
 * hosting plans, prices, server locations or terminal output.
 */
export const DEVELOPMENT_TEMPLATES = [
  'T01-bold-statement', 'T02-split-card', 'T03-checklist', 'T07-myth-fact', 'T08-browser-mockup',
  'T10-question-poll', 'T11-carousel', 'T12-minimal-editorial', 'T13-cyber-hero-bg', 'T15-vs-comparison',
  'T16-bento-grid', 'T19-photo-diagonal-hero', 'T21-steps-timeline'
];

/** Empty hype that makes a post read like every other ad. */
const HYPE = /\b(unlock|unleash|elevate|supercharge|skyrocket|revolutioni[sz]e|game[- ]chang|seamless(ly)?|cutting[- ]edge|next[- ]level|world[- ]class|blazing|lightning[- ]fast|take .* to the next level)\b/i;
/** Performance figures we can't stand behind. */
const UNVERIFIED = /zero[- ](slippage|downtime|lag)|no downtime|never goes? down|\b\d+(\.\d+)?\s?ms\b|\b\d{2,3}\s?% (faster|more|increase|boost)|\b\dx faster|guaranteed (ranking|sales|profit|results)/i;

/** Quality problems in an AI-written post; empty when it is good enough to use. */
export function qualityProblems(post: { template: string; format: string; slides: any[]; caption: string }): string[] {
  const problems: string[] = [];
  const brief = TEMPLATE_BRIEFS[post.template];
  const slides = post.slides || [];
  slides.forEach((slide, i) => {
    const where = slides.length > 1 ? `slide ${i + 1}` : 'slide';
    const lacking = brief?.missing(slide);
    if (lacking) problems.push(`${where} is missing ${lacking} for ${post.template}`);
    const headline = String(slide.headline || '');
    const limit = post.template === 'T06-quote-card' ? 120 : 80;
    if (post.template !== 'T07-myth-fact' && !headline.trim()) problems.push(`${where} has no headline`);
    if (headline.length > limit) problems.push(`${where} headline is ${headline.length} characters (max ${limit})`);
    if (HYPE.test(headline)) problems.push(`${where} headline uses empty hype wording`);
    if (String(slide.body || '').length > 240) problems.push(`${where} body is too long`);
    for (const item of [...(slide.items || []), ...(slide.bullets || [])]) {
      if (String(item).length > 75) problems.push(`${where} has a list item over 75 characters`);
    }
  });
  const everything = `${JSON.stringify(slides)} ${post.caption}`;
  const claim = everything.match(UNVERIFIED);
  if (claim) problems.push(`unverified performance claim: "${claim[0]}"`);
  if (post.template === 'T11-carousel' && (slides.length < 3 || slides.length > 5)) problems.push('carousel needs 3-5 slides');
  return problems;
}

/** Ways to open a post, rotated so a day's posts don't all start the same way. */
export const HOOK_STYLES = [
  'a direct question about a situation the reader is in right now',
  'a blunt, slightly surprising statement of fact',
  'a clear promise of what the reader will be able to do',
  'a common mistake, named plainly',
  'a short "how to" that names the result',
  'a contrast between the usual way and the better way'
];

/** Lets common alternative field names through instead of failing the post. */
export function normalizeSlide(slide: any): any {
  const s = { ...slide };
  if (!s.beforeText && typeof s.before === 'string') s.beforeText = s.before;
  if (!s.afterText && typeof s.after === 'string') s.afterText = s.after;
  if (!s.items && Array.isArray(s.steps)) s.items = s.steps;
  if (!s.items && Array.isArray(s.points)) s.items = s.points;
  if (!s.body && typeof s.subline === 'string') s.body = s.subline;
  return s;
}
