/**
 * AI Studio — reference posts.
 *
 * The user gives us their best-performing posts (upload or import from Instagram).
 * We "watch" them with a vision model to build a style profile, then generate new
 * full-image posts in that style with gpt-image's images/edits endpoint, passing the
 * reference images (+ logo) so the new image matches their look.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import sharp from 'sharp';
import { GeneratedPostSchema } from './schema.js';
import { validatePost, loadBrandConfig } from './validator.js';
import { buildSystemPrompt } from './prompt.js';
import { GoogleGenAI } from '@google/genai';
import { extractJsonString, callGemini, callGroq, callOpenRouter, loadProvidersConfig } from './llmClient.js';
import { QuotaError, getOpenAiKey, openaiFetch, openaiFetchForm } from './openaiApi.js';
import { extraChecks, type AiConfig } from './aiStudio.js';
import { loadPublisherConfig, resolveGraphBaseUrl } from '../publish/instagramGraph.js';

export const REF_DIR_REL = 'content/ai-references';
const REF_DIR = () => path.resolve(process.cwd(), REF_DIR_REL);
const REFS_FILE = () => path.join(REF_DIR(), 'refs.json');
const PROFILE_FILE = () => path.join(REF_DIR(), 'style-profile.json');
const MAX_REFS = 24;

export interface ReferencePost {
  id: string;
  file: string; // repo-relative path
  caption: string;
  source: 'upload' | 'instagram';
  igMediaId?: string;
  permalink?: string;
  likes?: number;
  comments?: number;
  width: number;
  height: number;
  addedAt: string;
}

export interface StyleProfile {
  visualStyle: string;
  layout: string;
  colors: string;
  typography: string;
  textOnImage: string;
  tone: string;
  captionPattern: string;
  hashtagStyle: string;
  imagePrompt: string;
  refsHash: string;
  analyzedAt: string;
  model: string;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export function loadReferences(): ReferencePost[] {
  try {
    const list = JSON.parse(fs.readFileSync(REFS_FILE(), 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function saveReferences(list: ReferencePost[]): void {
  fs.mkdirSync(REF_DIR(), { recursive: true });
  fs.writeFileSync(REFS_FILE(), JSON.stringify(list, null, 2) + '\n');
}

export function refsHash(list = loadReferences()): string {
  const key = list.map(r => `${r.id}:${r.caption.length}`).sort().join('|');
  return crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);
}

export async function addReferenceImage(
  buffer: Buffer,
  meta: { caption?: string; source?: 'upload' | 'instagram'; igMediaId?: string; permalink?: string; likes?: number; comments?: number }
): Promise<ReferencePost> {
  const list = loadReferences();
  if (meta.igMediaId) {
    const existing = list.find(r => r.igMediaId === meta.igMediaId);
    if (existing) return existing;
  }
  if (list.length >= MAX_REFS) throw new Error(`Max ${MAX_REFS} reference posts — delete some first.`);

  const id = `ref-${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
  const rel = `${REF_DIR_REL}/${id}.jpg`;
  const out = await sharp(buffer)
    .rotate()
    .resize({ width: 1080, withoutEnlargement: true })
    .flatten({ background: '#000000' })
    .jpeg({ quality: 85 })
    .toBuffer({ resolveWithObject: true });
  fs.mkdirSync(REF_DIR(), { recursive: true });
  fs.writeFileSync(path.resolve(process.cwd(), rel), out.data);

  const ref: ReferencePost = {
    id,
    file: rel,
    caption: (meta.caption || '').slice(0, 2200),
    source: meta.source || 'upload',
    igMediaId: meta.igMediaId,
    permalink: meta.permalink,
    likes: meta.likes,
    comments: meta.comments,
    width: out.info.width,
    height: out.info.height,
    addedAt: new Date().toISOString()
  };
  list.push(ref);
  saveReferences(list);
  return ref;
}

export function updateReferenceCaption(id: string, caption: string): boolean {
  const list = loadReferences();
  const ref = list.find(r => r.id === id);
  if (!ref) return false;
  ref.caption = caption.slice(0, 2200);
  saveReferences(list);
  return true;
}

export function deleteReference(id: string): boolean {
  const list = loadReferences();
  const ref = list.find(r => r.id === id);
  if (!ref) return false;
  try { fs.unlinkSync(path.resolve(process.cwd(), ref.file)); } catch { /* already gone */ }
  saveReferences(list.filter(r => r.id !== id));
  return true;
}

/** Best performers first (likes + 3×comments), then newest. */
function rankRefs(list: ReferencePost[]): ReferencePost[] {
  const score = (r: ReferencePost) => (r.likes || 0) + 3 * (r.comments || 0);
  return [...list].sort((a, b) => score(b) - score(a) || b.addedAt.localeCompare(a.addedAt));
}

function readRefImage(ref: ReferencePost): Buffer | null {
  try { return fs.readFileSync(path.resolve(process.cwd(), ref.file)); } catch { return null; }
}

// ---------------------------------------------------------------------------
// Instagram import
// ---------------------------------------------------------------------------

export interface IgMediaItem {
  id: string;
  caption: string;
  mediaType: string;
  imageUrl: string;
  permalink: string;
  likes: number;
  comments: number;
  timestamp: string;
}

function igCreds(): { token: string; userId: string; base: string; version: string } {
  const token = process.env.IG_ACCESS_TOKEN || '';
  const userId = process.env.IG_USER_ID || '';
  if (!token || !userId) throw new Error('IG_ACCESS_TOKEN / IG_USER_ID not set');
  let cfg: any = {};
  try { cfg = loadPublisherConfig(); } catch { /* defaults */ }
  return { token, userId, base: resolveGraphBaseUrl(token, cfg.baseUrl), version: cfg.apiVersion || 'v22.0' };
}

export async function fetchInstagramMedia(limit = 50): Promise<IgMediaItem[]> {
  const { token, userId, base, version } = igCreds();
  const fields = 'id,caption,media_type,media_url,thumbnail_url,permalink,like_count,comments_count,timestamp';
  const url = `${base}/${version}/${userId}/media?fields=${fields}&limit=${Math.min(limit, 100)}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Instagram media list failed: ${json?.error?.message || res.status}`);
  const items: IgMediaItem[] = (json.data || [])
    .map((m: any) => ({
      id: m.id,
      caption: m.caption || '',
      mediaType: m.media_type,
      imageUrl: m.media_type === 'VIDEO' ? m.thumbnail_url : m.media_url,
      permalink: m.permalink,
      likes: m.like_count ?? 0,
      comments: m.comments_count ?? 0,
      timestamp: m.timestamp
    }))
    .filter((m: IgMediaItem) => !!m.imageUrl);
  return items.sort((a, b) => (b.likes + 3 * b.comments) - (a.likes + 3 * a.comments));
}

export async function importInstagramMedia(ids: string[]): Promise<{ added: ReferencePost[]; errors: string[] }> {
  const all = await fetchInstagramMedia(100);
  const added: ReferencePost[] = [];
  const errors: string[] = [];
  for (const id of ids) {
    const item = all.find(m => m.id === id);
    if (!item) { errors.push(`${id}: not found in recent media`); continue; }
    try {
      const res = await fetch(item.imageUrl);
      if (!res.ok) throw new Error(`download HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      added.push(await addReferenceImage(buf, {
        caption: item.caption,
        source: 'instagram',
        igMediaId: item.id,
        permalink: item.permalink,
        likes: item.likes,
        comments: item.comments
      }));
    } catch (err: any) {
      errors.push(`${id}: ${err.message}`);
    }
  }
  return { added, errors };
}


export function loadStyleProfile(): StyleProfile | null {
  try { return JSON.parse(fs.readFileSync(PROFILE_FILE(), 'utf8')); } catch { return null; }
}

function dataUrl(buf: Buffer): string {
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

// ---------------------------------------------------------------------------
// Engines. OpenAI is tried first; when it is missing/out of credits we fall back
// to Gemini (vision, text and image) and, for text only, Groq / OpenRouter.
// Every failure is written to `notes` so the reason ends up on the post.
// ---------------------------------------------------------------------------

/** Engines that failed with a key/quota error this run — not retried. */
const deadEngines = new Set<string>();

function short(err: any): string {
  return String(err?.message || err).replace(/\s+/g, ' ').slice(0, 160);
}

function looksLikeQuota(err: any): boolean {
  return err instanceof QuotaError ||
    /quota|billing|RESOURCE_EXHAUSTED|PERMISSION_DENIED|NOT_FOUND|is not found|API key|API_KEY|401|403|404|429|not configured/i.test(short(err));
}

function note(notes: string[], engine: string, err: any): void {
  const msg = `${engine}: ${short(err)}`;
  notes.push(msg);
  console.warn(`[AI Studio] ${msg}`);
  if (looksLikeQuota(err)) deadEngines.add(engine);
}

function geminiKey(): string | null {
  const k = process.env.GEMINI_API_KEY;
  return k && k.trim() ? k.trim() : null;
}

function geminiTextModels(config?: Partial<AiConfig>): string[] {
  const llm = loadProvidersConfig().llm?.gemini || {};
  const list = [...(config?.geminiTextModels || ['gemini-2.5-flash']), llm.model, llm.fallbackModel];
  return [...new Set(list.filter(Boolean) as string[])];
}

function geminiImageModels(config?: Partial<AiConfig>): string[] {
  return config?.geminiImageModels?.length ? config.geminiImageModels : ['gemini-2.5-flash-image'];
}

/** JSON from a prompt + images (vision). */
async function visionJson(text: string, images: Buffer[], notes: string[], config?: Partial<AiConfig>): Promise<{ obj: any; via: string }> {
  const openaiModel = 'gpt-4o-mini';
  if (!getOpenAiKey()) notes.push('OpenAI: OPENAI_API_KEY not set');
  else if (!deadEngines.has('OpenAI')) {
    try {
      const content: any[] = [{ type: 'text', text }];
      for (const b of images) content.push({ type: 'image_url', image_url: { url: dataUrl(b), detail: 'low' } });
      const json = await openaiFetch('chat/completions', {
        model: openaiModel,
        temperature: 0.3,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content }]
      });
      return { obj: JSON.parse(extractJsonString(json?.choices?.[0]?.message?.content || '{}')), via: `openai:${openaiModel}` };
    } catch (err) { note(notes, 'OpenAI', err); }
  }

  const key = geminiKey();
  if (!key) notes.push('Gemini: GEMINI_API_KEY not set');
  else {
    const ai = new GoogleGenAI({ apiKey: key });
    for (const model of geminiTextModels(config)) {
      const engine = `Gemini ${model}`;
      if (deadEngines.has(engine)) continue;
      try {
        const res = await ai.models.generateContent({
          model,
          contents: [{
            role: 'user',
            parts: [{ text }, ...images.map(b => ({ inlineData: { mimeType: 'image/jpeg', data: b.toString('base64') } }))]
          }],
          config: { temperature: 0.3, responseMimeType: 'application/json' }
        });
        return { obj: JSON.parse(extractJsonString(res.text || '')), via: `gemini:${model}` };
      } catch (err) { note(notes, engine, err); }
    }
  }
  throw new Error('No vision engine available (OpenAI and Gemini both failed)');
}

/** JSON from a system + user prompt (text only). */
async function textJson(system: string, user: string, notes: string[], config: AiConfig): Promise<{ obj: any; via: string }> {
  if (getOpenAiKey() && !deadEngines.has('OpenAI')) {
    try {
      const json = await openaiFetch('chat/completions', {
        model: config.textModel,
        temperature: 0.85,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }]
      });
      return { obj: JSON.parse(extractJsonString(json?.choices?.[0]?.message?.content || '')), via: `openai:${config.textModel}` };
    } catch (err) { note(notes, 'OpenAI', err); }
  }

  const llm = loadProvidersConfig().llm || {};
  if (geminiKey()) {
    for (const model of geminiTextModels(config)) {
      const engine = `Gemini ${model}`;
      if (deadEngines.has(engine)) continue;
      try {
        const raw = await callGemini(system, user, { ...llm.gemini, model, temperature: 0.85, maxOutputTokens: 4096 });
        return { obj: JSON.parse(extractJsonString(raw)), via: `gemini:${model}` };
      } catch (err) { note(notes, engine, err); }
    }
  }
  const others: [string, string | undefined, (s: string, u: string, c: any) => Promise<string>, any][] = [
    ['Groq', process.env.GROQ_API_KEY, callGroq, llm.groq],
    ['OpenRouter', process.env.OPENROUTER_API_KEY, callOpenRouter, llm.openrouter]
  ];
  for (const [engine, key, call, cfg] of others) {
    if (!key || deadEngines.has(engine)) continue;
    try {
      const raw = await call(system, user, { ...(cfg || {}), temperature: 0.85 });
      return { obj: JSON.parse(extractJsonString(raw)), via: `${engine.toLowerCase()}:${cfg?.model || 'default'}` };
    } catch (err) { note(notes, engine, err); }
  }
  throw new Error('No text engine available');
}

// ---------------------------------------------------------------------------
// Vision analysis → style profile
// ---------------------------------------------------------------------------

export async function analyzeReferences(_model?: string, notes: string[] = [], config?: Partial<AiConfig>): Promise<StyleProfile> {
  const refs = rankRefs(loadReferences()).slice(0, 8);
  if (!refs.length) throw new Error('No reference posts yet — add some first.');
  const images = refs
    .map(r => ({ r, buf: readRefImage(r) }))
    .filter(x => x.buf) as { r: ReferencePost; buf: Buffer }[];

  const text = [
    `These are ${images.length} of our best-performing Instagram posts (ranked best first).`,
    `Study them carefully and describe the shared design system so a designer could make NEW posts that look like they belong in the same feed.`,
    `Captions:`,
    ...images.map((x, i) => `#${i + 1} (${x.r.likes ?? '?'} likes): ${x.r.caption.slice(0, 600) || '(no caption)'}`),
    ``,
    `Reply ONLY with JSON having these string keys:`,
    `visualStyle (overall look, imagery, mood, photographic vs illustrated vs 3D),`,
    `layout (where headline/body/CTA/logo sit, grid, margins, recurring elements),`,
    `colors (dominant palette with hex guesses),`,
    `typography (font feel, weights, sizes, case, effects),`,
    `textOnImage (how much text, what kind: headline, price, bullets, CTA),`,
    `tone (writing voice of on-image text and captions),`,
    `captionPattern (structure of captions: hook, body, emojis, CTA, length),`,
    `hashtagStyle (count and kind of hashtags),`,
    `imagePrompt (a single detailed paragraph prompt that would make an image model reproduce this style for a new post — describe style only, not any specific post's wording).`
  ].join('\n');

  // Downscale for the vision call to keep tokens low
  const small: Buffer[] = [];
  for (const x of images) {
    small.push(await sharp(x.buf).resize({ width: 512, withoutEnlargement: true }).jpeg({ quality: 75 }).toBuffer());
  }

  const { obj, via } = await visionJson(text, small, notes, config);
  const str = (v: any) => (typeof v === 'string' ? v : v ? JSON.stringify(v) : '');
  const profile: StyleProfile = {
    visualStyle: str(obj.visualStyle),
    layout: str(obj.layout),
    colors: str(obj.colors),
    typography: str(obj.typography),
    textOnImage: str(obj.textOnImage),
    tone: str(obj.tone),
    captionPattern: str(obj.captionPattern),
    hashtagStyle: str(obj.hashtagStyle),
    imagePrompt: str(obj.imagePrompt),
    refsHash: refsHash(),
    analyzedAt: new Date().toISOString(),
    model: via
  };
  fs.mkdirSync(REF_DIR(), { recursive: true });
  fs.writeFileSync(PROFILE_FILE(), JSON.stringify(profile, null, 2) + '\n');
  console.log(`[AI Studio] Style profile built from ${images.length} reference posts via ${via}`);
  return profile;
}

/** Returns a profile matching the current reference set, re-analyzing if refs changed. */
export async function ensureStyleProfile(notes: string[] = [], config?: Partial<AiConfig>): Promise<StyleProfile | null> {
  const existing = loadStyleProfile();
  if (existing && existing.refsHash === refsHash()) return existing;
  try {
    return await analyzeReferences(undefined, notes, config);
  } catch (err: any) {
    console.warn(`[AI Studio] Style analysis failed: ${err.message}`);
    notes.push(`style analysis: ${short(err)}`);
    return existing; // stale profile is better than none
  }
}

/** Used when no vision engine works: the captions alone still carry the voice. */
function captionOnlyProfile(): StyleProfile {
  return {
    visualStyle: '', layout: '', colors: '', typography: '',
    textOnImage: 'short punchy headline, optional price/plan line, CTA',
    tone: 'match the example captions exactly',
    captionPattern: 'copy the structure of the example captions (hook, emoji feature list, CTA, contact)',
    hashtagStyle: 'similar count and kind as the example captions',
    imagePrompt: 'Match the attached reference posts exactly.',
    refsHash: '', analyzedAt: '', model: 'captions-only'
  };
}

// ---------------------------------------------------------------------------
// Reference-style generation
// ---------------------------------------------------------------------------

function isMostlySquare(refs: ReferencePost[]): boolean {
  if (!refs.length) return false;
  const square = refs.filter(r => Math.abs(r.width / r.height - 1) < 0.08).length;
  return square >= refs.length / 2;
}

/**
 * Writes a new post (on-image text + caption) in the voice of the reference posts.
 * Exported so the template flow can reuse it when no image engine works.
 */
export async function generateRefText(params: {
  date: string;
  pillar: string;
  profile: StyleProfile;
  refs: ReferencePost[];
  recentHeadlines: string[];
  config: AiConfig;
  notes: string[];
}): Promise<{ content: any; via: string } | null> {
  const brand = loadBrandConfig();
  const systemPrompt = buildSystemPrompt(brand);
  const examples = rankRefs(params.refs).filter(r => r.caption.trim()).slice(0, 6);
  let feedback: string[] | undefined;

  for (let attempt = 1; attempt <= 3; attempt++) {
    const userPrompt = [
      `You write Instagram posts for Haan Hosting. Our best-performing posts follow this style profile:`,
      `- On-image text: ${params.profile.textOnImage}`,
      `- Tone: ${params.profile.tone}`,
      `- Caption pattern: ${params.profile.captionPattern}`,
      `- Hashtag style: ${params.profile.hashtagStyle}`,
      examples.length ? `\nCaptions of our top posts. Write the new caption in the SAME format, structure, emoji usage, line breaks, length and hashtag style — but with new wording (do NOT copy sentences):` : '',
      ...examples.map((r, i) => `--- Example ${i + 1}${r.likes != null ? ` (${r.likes} likes)` : ''} ---\n${r.caption.slice(0, 1200)}`),
      ``,
      `Write ONE brand-new post for ${params.date}, content pillar "${params.pillar}".`,
      `- slides: exactly one object {"headline": 5-60 chars, "body": short supporting line under 140 chars (at least a few words), "badge": optional short label under 25 chars, "cta": short call to action e.g. "haanhosting.store"}.`,
      `  This text will be rendered ON the image, so keep it short and punchy like the reference posts.`,
      `- Fresh angle. Do NOT reuse or paraphrase these recent headlines:`,
      ...params.recentHeadlines.slice(-25).map(h => `  • ${h}`),
      `- Only use prices/plans from the verified offers in the system prompt. Never invent numbers, customers, reviews or testimonials.`,
      `- caption 150-1200 chars following the examples' pattern, with a CTA to haanhosting.store; 6-15 hashtags including #HaanHosting.`,
      `- altText: describe the image for screen readers.`,
      feedback?.length ? `\nYour previous attempt was rejected for: ${feedback.join('; ')}. Fix these.` : '',
      ``,
      `Reply with ONLY JSON: {"slides":[{"headline":"...","body":"...","badge":"...","cta":"..."}],"caption":"...","hashtags":["#..."],"altText":"...","offerId":"<offer id if pillar is offers>"}`
    ].join('\n');

    let obj: any, via: string;
    try {
      ({ obj, via } = await textJson(systemPrompt, userPrompt, params.notes, params.config));
    } catch (err: any) {
      params.notes.push(`ref text: ${short(err)}`);
      return null; // every engine is down — no point retrying
    }
    obj.format = 'single';
    obj.pillar = params.pillar;
    obj.template = 'AI-reference';
    if (Array.isArray(obj.slides)) obj.slides = obj.slides.slice(0, 1);

    const parsed = GeneratedPostSchema.safeParse(obj);
    if (!parsed.success) {
      feedback = parsed.error.issues.slice(0, 5).map(i => `${i.path.join('.')}: ${i.message}`);
      console.warn(`[AI Studio] Ref text schema failed (${via}, attempt ${attempt}): ${feedback.join('; ')}`);
      continue;
    }
    const errors = [...validatePost(parsed.data).errors, ...extraChecks(obj, brand)];
    if (errors.length) {
      feedback = errors;
      console.warn(`[AI Studio] Ref text validation failed (${via}, attempt ${attempt}): ${errors.join('; ')}`);
      continue;
    }
    return { content: { ...parsed.data, slides: obj.slides }, via };
  }
  params.notes.push(`ref text rejected by brand checks: ${(feedback || []).join('; ').slice(0, 160)}`);
  return null;
}

function buildRefImagePrompt(slide: any, profile: StyleProfile, cropNote: 'portrait-crop' | 'none'): string {
  const lines = [
    `Create a brand-new Instagram post graphic for "Haan Hosting" (web hosting company, website haanhosting.store).`,
    `The attached images are our previous best-performing posts: match their visual style, layout, colors, typography and overall feel exactly, so this new post looks like part of the same feed.`,
    `The last attached image is our logo — place it the same way the reference posts place branding.`,
    ``,
    profile.imagePrompt ? `Style guide: ${profile.imagePrompt}` : '',
    profile.layout ? `Layout: ${profile.layout}` : '',
    profile.colors ? `Colors: ${profile.colors}` : '',
    profile.typography ? `Typography: ${profile.typography}` : '',
    ``,
    `Render EXACTLY this text on the image, spelled correctly, and no other words:`,
    slide.badge ? `- Badge/label: "${slide.badge}"` : '',
    `- Headline: "${slide.headline}"`,
    slide.body ? `- Supporting text: "${slide.body}"` : '',
    `- Call to action: "${slide.cta || 'haanhosting.store'}"`,
    ``,
    `Do NOT copy any wording, prices or numbers from the reference images. Do not add fake prices, ratings or reviews.`,
    cropNote === 'portrait-crop'
      ? `Keep all text and the logo inside the central area — the top and bottom 9% of the canvas will be cropped.`
      : `Keep comfortable margins around all text.`
  ];
  return lines.filter(l => l !== '').join('\n');
}

async function saveRefImage(buf: Buffer, postId: string, date: string, square: boolean): Promise<string> {
  const slug = postId.replace(`${date}-`, '');
  const rel = `media/${date}/${slug}.jpg`;
  fs.mkdirSync(path.resolve(process.cwd(), 'media', date), { recursive: true });
  const target = square ? { width: 1080, height: 1080 } : { width: 1080, height: 1350 };
  await sharp(buf)
    .resize({ ...target, fit: 'cover', position: 'centre' })
    .jpeg({ quality: 90 })
    .toFile(path.resolve(process.cwd(), rel));
  return rel;
}

/**
 * Generates a full post image in the style of the reference posts.
 * Writes media/<date>/<slug>.jpg (1080 wide) and returns the repo-relative path + engine.
 */
async function generateRefImage(params: {
  postId: string;
  date: string;
  slide: any;
  profile: StyleProfile;
  refs: ReferencePost[];
  rotation: number;
  config: AiConfig;
  notes: string[];
}): Promise<{ rel: string; via: string } | null> {
  const ranked = rankRefs(params.refs);
  // Top performers, rotated so consecutive posts don't all lean on the same 4 images
  const pool = ranked.slice(0, Math.min(ranked.length, 8));
  const chosen: ReferencePost[] = [];
  for (let i = 0; i < Math.min(4, pool.length); i++) chosen.push(pool[(params.rotation + i) % pool.length]);
  const refBufs = chosen.map(readRefImage).filter(Boolean) as Buffer[];

  const square = isMostlySquare(params.refs);
  const logoPath = path.resolve(process.cwd(), 'logo/logo.png');
  const logo = fs.existsSync(logoPath) ? fs.readFileSync(logoPath) : null;

  // 1) OpenAI gpt-image (images/edits with reference images attached)
  if (!getOpenAiKey()) params.notes.push('OpenAI image: OPENAI_API_KEY not set');
  else {
    const size = square ? '1024x1024' : '1024x1536';
    const prompt = buildRefImagePrompt(params.slide, params.profile, square ? 'none' : 'portrait-crop');
    const models = params.config.imageModels.filter(m => m.startsWith('gpt-image'));
    if (!models.length) models.push('gpt-image-1');
    for (const model of models) {
      if (deadEngines.has('OpenAI')) break;
      try {
        const form = new FormData();
        form.append('model', model);
        form.append('prompt', prompt);
        form.append('size', size);
        form.append('quality', params.config.referenceQuality || 'medium');
        form.append('n', '1');
        chosen.forEach((ref, i) => {
          if (refBufs[i]) form.append('image[]', new Blob([new Uint8Array(refBufs[i])], { type: 'image/jpeg' }), `${ref.id}.jpg`);
        });
        if (logo) form.append('image[]', new Blob([new Uint8Array(logo)], { type: 'image/png' }), 'logo.png');

        const json = await openaiFetchForm('images/edits', form);
        const b64 = json?.data?.[0]?.b64_json;
        if (!b64) throw new Error('No image data returned');
        const rel = await saveRefImage(Buffer.from(b64, 'base64'), params.postId, params.date, square);
        console.log(`[AI Studio] Reference-style image via ${model} (${size}) -> ${rel}`);
        return { rel, via: `openai:${model}` };
      } catch (err) { note(params.notes, 'OpenAI', err); }
    }
  }

  // 2) Gemini image model with the reference images inline
  const key = geminiKey();
  if (!key) params.notes.push('Gemini image: GEMINI_API_KEY not set');
  else {
    const ai = new GoogleGenAI({ apiKey: key });
    const prompt = buildRefImagePrompt(params.slide, params.profile, 'none');
    const parts: any[] = [{ text: prompt }];
    for (const b of refBufs) parts.push({ inlineData: { mimeType: 'image/jpeg', data: b.toString('base64') } });
    if (logo) parts.push({ inlineData: { mimeType: 'image/png', data: logo.toString('base64') } });
    for (const model of geminiImageModels(params.config)) {
      const engine = `Gemini ${model}`;
      if (deadEngines.has(engine)) continue;
      try {
        const res = await ai.models.generateContent({
          model,
          contents: [{ role: 'user', parts }],
          config: {
            responseModalities: ['IMAGE', 'TEXT'],
            imageConfig: { aspectRatio: square ? '1:1' : '4:5' }
          } as any
        });
        const img = res.candidates?.[0]?.content?.parts?.find((p: any) => p.inlineData?.data)?.inlineData?.data;
        if (!img) throw new Error(`No image returned (${res.candidates?.[0]?.finishReason || 'unknown reason'})`);
        const rel = await saveRefImage(Buffer.from(img, 'base64'), params.postId, params.date, square);
        console.log(`[AI Studio] Reference-style image via ${model} -> ${rel}`);
        return { rel, via: `gemini:${model}` };
      } catch (err) { note(params.notes, engine, err); }
    }
  }
  return null;
}

export interface ReferenceStyleResult {
  /** Reference-style text; null only if every text engine failed. */
  content: any | null;
  /** Full generated image; null when no image engine worked (caller renders a template instead). */
  image: string | null;
  refIds: string[];
  via: string;
  /** Why something fell back, for the dashboard. Empty when everything worked. */
  notes: string[];
}

/**
 * Reference-style post. Text and image are attempted independently so that even
 * without an image engine the caption still follows the reference posts.
 */
export async function generateReferenceStylePost(params: {
  postId: string;
  date: string;
  pillar: string;
  recentHeadlines: string[];
  rotation: number;
  config: AiConfig;
}): Promise<ReferenceStyleResult> {
  const refs = loadReferences();
  const notes: string[] = [];
  const result: ReferenceStyleResult = { content: null, image: null, refIds: refs.map(r => r.id), via: '', notes };
  if (!refs.length) { notes.push('no reference posts'); return result; }
  try {
    const profile = (await ensureStyleProfile(notes, params.config)) || captionOnlyProfile();
    const text = await generateRefText({ ...params, profile, refs, notes });
    if (!text) return result;
    result.content = text.content;
    result.via = `${text.via}+refs`;
    const image = await generateRefImage({
      postId: params.postId,
      date: params.date,
      slide: text.content.slides[0],
      profile,
      refs,
      rotation: params.rotation,
      config: params.config,
      notes
    });
    if (image) {
      result.image = image.rel;
      result.via += ` / ${image.via}`;
    }
  } catch (err: any) {
    console.warn(`[AI Studio] Reference-style generation failed: ${err.message}`);
    notes.push(short(err));
  }
  return result;
}
