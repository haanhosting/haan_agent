import fs from 'fs';
import path from 'path';
import { GoogleGenAI } from '@google/genai';
import { GeneratedPost, GeneratedPostSchema } from './schema.js';
import { buildSystemPrompt, buildUserPrompt, pickServiceFocus } from './prompt.js';
import { validatePost } from './validator.js';
import { pickBankPost } from './bank.js';
import { Topic, postMatchesTopic } from './topics.js';
import { qualityProblems, normalizeSlide } from './templateBriefs.js';

export interface GeneratePostOptions {
  date: string;
  slot: number;
  pillar: string;
  format: 'single' | 'carousel';
  template: string;
  recentHeadlines: string[];
  angleIndex?: number;
  usedBankIds?: Set<string>;
  /** A topic the post must be about (chosen on the dashboard). */
  topic?: Topic;
  /** Force which side of the business the post sells; default alternates by date and slot. */
  focus?: 'hosting' | 'development';
  /** Layouts already used by the day's other posts, so a bank pick can avoid repeating one. */
  avoidTemplates?: string[];
  /** Take the post straight from the content bank without asking any AI provider. */
  bankOnly?: boolean;
  /** Skip the offline bank: resolve to null when every AI provider fails. */
  aiOnly?: boolean;
}

export function loadProvidersConfig(): any {
  const p = path.resolve(process.cwd(), 'config/providers.json');
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function loadBrandConfig(): any {
  const p = path.resolve(process.cwd(), 'config/brand.json');
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

/**
 * Strips markdown code blocks if the LLM returned ```json ... ```
 */
export function extractJsonString(raw: string): string {
  let cleaned = raw.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '');
    cleaned = cleaned.replace(/\s*```$/, '');
  }
  return cleaned.trim();
}

/**
 * Call Google Gemini Developer API using official @google/genai SDK
 */
export async function callGemini(
  systemPrompt: string,
  userPrompt: string,
  config: any
): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is not configured');

  const ai = new GoogleGenAI({ apiKey });
  const modelName = config.model || 'gemini-3.5-flash-lite';

  const response = await ai.models.generateContent({
    model: modelName,
    contents: `${systemPrompt}\n\n${userPrompt}`,
    config: {
      temperature: config.temperature ?? 0.7,
      maxOutputTokens: config.maxOutputTokens ?? 2048,
      responseMimeType: 'application/json'
    }
  });

  const text = response.text;
  if (!text) throw new Error('Empty response from Gemini');
  return text;
}

/**
 * Call Groq API via standard OpenAI-compatible REST endpoint
 */
export async function callGroq(
  systemPrompt: string,
  userPrompt: string,
  config: any
): Promise<string> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error('GROQ_API_KEY is not configured');

  const endpoint = config.endpoint || 'https://api.groq.com/openai/v1/chat/completions';
  const model = config.model || 'openai/gpt-oss-120b';

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      temperature: config.temperature ?? 0.7,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    })
  });

  if (!res.ok) {
    const errorBody = await res.text();
    throw new Error(`Groq API error HTTP ${res.status}: ${errorBody}`);
  }

  const json = (await res.json()) as any;
  const content = json.choices?.[0]?.message?.content;
  if (!content) throw new Error('Empty content from Groq');
  return content;
}

/**
 * Call OpenRouter free tier via standard OpenAI-compatible REST endpoint
 */
export async function callOpenRouter(
  systemPrompt: string,
  userPrompt: string,
  config: any
): Promise<string> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('OPENROUTER_API_KEY is not configured');

  const endpoint = config.endpoint || 'https://openrouter.ai/api/v1/chat/completions';
  const model = config.model || 'meta-llama/llama-3.3-70b-instruct:free';

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
      'HTTP-Referer': 'https://haanhosting.store',
      'X-Title': 'Haan Insta Agent'
    },
    body: JSON.stringify({
      model,
      temperature: config.temperature ?? 0.7,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    })
  });

  if (!res.ok) {
    const errorBody = await res.text();
    throw new Error(`OpenRouter API error HTTP ${res.status}: ${errorBody}`);
  }

  const json = (await res.json()) as any;
  const content = json.choices?.[0]?.message?.content;
  if (!content) throw new Error('Empty content from OpenRouter');
  return content;
}

/**
 * Master generator function with fallback chain:
 * Gemini -> Groq -> OpenRouter -> Bank
 */
/**
 * Calls one provider, retrying once on its configured fallbackModel when the
 * main model is overloaded, retired or otherwise failing.
 */
async function callProviderWithFallback(provider: string, systemPrompt: string, userPrompt: string, config: any): Promise<string> {
  const call = provider === 'gemini' ? callGemini : provider === 'groq' ? callGroq : provider === 'openrouter' ? callOpenRouter : null;
  if (!call) throw new Error(`Unknown provider "${provider}"`);
  try {
    return await call(systemPrompt, userPrompt, config);
  } catch (err: any) {
    if (!config.fallbackModel || config.fallbackModel === config.model) throw err;
    console.warn(`[Content Generator] ${provider} model ${config.model} failed (${String(err.message).slice(0, 120)}); retrying with ${config.fallbackModel}`);
    return call(systemPrompt, userPrompt, { ...config, model: config.fallbackModel });
  }
}

export async function generatePost(options: GeneratePostOptions): Promise<GeneratedPost> {
  const providers = loadProvidersConfig();
  const brand = loadBrandConfig();
  const order = options.bankOnly ? ['bank'] : providers.llm?.providerOrder || ['gemini', 'groq', 'openrouter', 'bank'];

  const topic = options.topic;
  const topicMatch = topic ? (post: any) => postMatchesTopic(post, topic) : undefined;
  const focus = options.focus || topic?.focus || pickServiceFocus(options.date, options.slot, options.pillar);
  const systemPrompt = buildSystemPrompt(brand);
  const userPrompt = buildUserPrompt({
    date: options.date,
    slot: options.slot,
    pillar: options.pillar,
    format: options.format,
    template: options.template,
    recentHeadlines: options.recentHeadlines,
    verifiedOffers: brand.offers || [],
    angleIndex: options.angleIndex,
    focus,
    topic: topic ? `${topic.label} — ${topic.brief}` : undefined
  });

  for (const provider of order) {
    if (provider === 'bank') {
      if (options.aiOnly) continue;
      console.log(`[LLM Fallback] Using offline content bank for slot ${options.slot}`);
      const bankPost = pickBankPost({
        pillar: options.pillar,
        format: options.format,
        usedIds: options.usedBankIds || new Set(),
        recentHeadlines: options.recentHeadlines,
        topicMatch,
        avoidTemplates: options.avoidTemplates
      });
      return bankPost;
    }

    try {
      console.log(`[Content Generator] Attempting provider: ${provider} (model: ${providers.llm[provider]?.model})`);
      const rawResponse = await callProviderWithFallback(provider, systemPrompt, userPrompt, providers.llm[provider] || {});

      const jsonStr = extractJsonString(rawResponse);
      // Some models write null for fields they leave out (e.g. "offerId": null); treat those as absent.
      const parsed = JSON.parse(jsonStr, (_key, value) => (value === null ? undefined : value));

      // Validate schema
      if (Array.isArray(parsed?.slides)) parsed.slides = parsed.slides.map(normalizeSlide);
      const parseResult = GeneratedPostSchema.safeParse(parsed);
      if (!parseResult.success) {
        console.warn(`[Content Generator] Zod validation failed for ${provider}:`, parseResult.error.message);
        continue;
      }

      // Validate brand truthfulness & rules
      const valResult = validatePost(parseResult.data);
      if (!valResult.ok) {
        console.warn(`[Content Generator] Brand rules validation failed for ${provider}:`, valResult.errors);
        continue;
      }

      console.log(`[Content Generator] Success with provider: ${provider} (${focus})`);
      const problems = qualityProblems(parseResult.data);
      if (problems.length) {
        console.warn(`[Content Generator] ${provider} post rejected on quality: ${problems.join('; ')}`);
        continue;
      }

      if (focus === 'development') {
        // The site has no per-service pages we can vouch for, so never show an invented path.
        for (const slide of parseResult.data.slides) if (slide.urlDomain) slide.urlDomain = 'haanhosting.store';
      }
      return { ...parseResult.data, focus };
    } catch (err: any) {
      console.warn(`[Content Generator] Provider ${provider} failed: ${err.message}`);
    }
  }

  if (options.aiOnly) return null as unknown as GeneratedPost;

  // Safety net: offline content bank
  console.log('[Content Generator] All providers exhausted. Falling back to offline content bank.');
  return pickBankPost({
    pillar: options.pillar,
    format: options.format,
    usedIds: options.usedBankIds || new Set(),
    recentHeadlines: options.recentHeadlines,
    topicMatch,
    avoidTemplates: options.avoidTemplates
  });
}

/** Writes a brand-new post with the free AI providers only; null when none of them succeed. */
export async function generateAiPost(options: Omit<GeneratePostOptions, 'aiOnly'>): Promise<GeneratedPost | null> {
  return (await generatePost({ ...options, aiOnly: true })) || null;
}
