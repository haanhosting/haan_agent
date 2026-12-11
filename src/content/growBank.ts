import fs from 'fs';
import path from 'path';
import { loadContentBank } from './bank.js';
import { generateAiPost } from './llmClient.js';
import { GeneratedPost } from './schema.js';
import { jaccardSimilarity } from '../design/uniqueness.js';

/**
 * Grows content/bank/posts.json with newly written posts from the free AI
 * providers (Gemini / Groq / OpenRouter free tiers). Runs nightly in GitHub
 * Actions; every new post passes the same schema and brand-truth checks as a
 * daily post and must not resemble a headline the bank already has.
 */

/** Topic + layout combinations to write for, rotated so the bank grows evenly. */
export const BANK_RECIPES: Array<{ pillar: string; template: string; format: 'single' | 'carousel' }> = [
  { pillar: 'tips', template: 'T03-checklist', format: 'single' },
  { pillar: 'educational', template: 'T07-myth-fact', format: 'single' },
  { pillar: 'growth', template: 'T01-bold-statement', format: 'single' },
  { pillar: 'engagement', template: 'T10-question-poll', format: 'single' },
  { pillar: 'tips', template: 'T11-carousel', format: 'carousel' },
  { pillar: 'trust', template: 'T12-minimal-editorial', format: 'single' },
  { pillar: 'tips', template: 'T02-split-card', format: 'single' },
  { pillar: 'quotes', template: 'T06-quote-card', format: 'single' },
  { pillar: 'educational', template: 'T08-browser-mockup', format: 'single' },
  { pillar: 'growth', template: 'T12-minimal-editorial', format: 'single' },
  { pillar: 'educational', template: 'T11-carousel', format: 'carousel' },
  { pillar: 'growth', template: 'T02-split-card', format: 'single' },
  { pillar: 'growth', template: 'T15-vs-comparison', format: 'single' },
  { pillar: 'tips', template: 'T21-steps-timeline', format: 'single' },
  { pillar: 'trust', template: 'T16-bento-grid', format: 'single' },
  { pillar: 'growth', template: 'T19-photo-diagonal-hero', format: 'single' },
  { pillar: 'tips', template: 'T13-cyber-hero-bg', format: 'single' }
];

const SIMILARITY_LIMIT = 0.6;

function headlineOf(post: any): string {
  return String(post?.slides?.[0]?.headline || '').trim();
}

/** Why a generated post can't go in the bank, or null when it can. */
export function bankRejection(post: GeneratedPost, recipe: { template: string; format: string }, existing: any[]): string | null {
  const slides: any[] = post.slides || [];
  const first = slides[0] || {};
  if (post.template !== recipe.template || post.format !== recipe.format) return 'wrong template or format';
  if (recipe.template === 'T03-checklist' && (first.items || []).length < 2) return 'checklist without items';
  if (recipe.template === 'T07-myth-fact' && !(first.myth && first.fact)) return 'myth/fact fields missing';
  if (recipe.template === 'T10-question-poll' && (first.options || []).length < 2) return 'poll without options';
  if (recipe.template === 'T11-carousel' && slides.length < 3) return 'carousel with fewer than 3 slides';
  const headline = headlineOf(post);
  const twin = existing.find(p => jaccardSimilarity(headline, headlineOf(p)) > SIMILARITY_LIMIT);
  if (twin) return `too similar to "${headlineOf(twin)}"`;
  return null;
}

export async function growBank(options: {
  count: number;
  date: string;
  /** Write only for one side of the business; default alternates hosting and development. */
  focus?: 'hosting' | 'development';
  /** Injected in tests; defaults to the real free-provider chain. */
  generate?: typeof generateAiPost;
  bankFile?: string;
}): Promise<{ added: any[]; skipped: string[] }> {
  const generate = options.generate || generateAiPost;
  const bankFile = options.bankFile || path.resolve(process.cwd(), 'content/bank/posts.json');
  const bank: any[] = options.bankFile
    ? (fs.existsSync(bankFile) ? JSON.parse(fs.readFileSync(bankFile, 'utf8')) : [])
    : loadContentBank();
  const added: any[] = [];
  const skipped: string[] = [];
  // Days since epoch, so each night starts at a different recipe and audience angle.
  const dayNumber = Math.floor(new Date(`${options.date}T00:00:00Z`).getTime() / 86400000);
  const stamp = options.date.replace(/-/g, '');

  for (let i = 0; i < options.count; i++) {
    const recipe = BANK_RECIPES[(dayNumber * options.count + i) % BANK_RECIPES.length];
    const all = [...bank, ...added];
    // Show the model what already exists for this topic so it writes something else.
    const recentHeadlines = all.filter(p => p.pillar === recipe.pillar).map(headlineOf).filter(Boolean).slice(-40);

    let post: GeneratedPost | null = null;
    try {
      post = await generate({
        date: options.date,
        slot: i + 1,
        pillar: recipe.pillar,
        format: recipe.format,
        template: recipe.template,
        recentHeadlines,
        angleIndex: dayNumber + i,
        ...(options.focus ? { focus: options.focus } : {})
      });
    } catch (err: any) {
      skipped.push(`${recipe.pillar}/${recipe.template}: ${err.message}`);
      continue;
    }
    if (!post) {
      skipped.push(`${recipe.pillar}/${recipe.template}: no AI provider produced a valid post`);
      continue;
    }
    const reason = bankRejection(post, recipe, all);
    if (reason) {
      skipped.push(`${recipe.pillar}/${recipe.template}: ${reason}`);
      continue;
    }

    let id = `bank-ai-${stamp}-${added.length + 1}`;
    for (let n = 2; all.some(p => p.id === id); n++) id = `bank-ai-${stamp}-${added.length + 1}-${n}`;
    const { offerId: _offerId, ...rest } = post as any;
    added.push({ id, ...rest, source: 'ai', addedAt: options.date });
  }

  if (added.length) {
    fs.mkdirSync(path.dirname(bankFile), { recursive: true });
    fs.writeFileSync(bankFile, JSON.stringify([...bank, ...added], null, 2));
  }
  return { added, skipped };
}
