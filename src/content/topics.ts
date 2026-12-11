/**
 * Topics a person can pick on the dashboard so generated posts are about what
 * they chose instead of the usual daily mix.
 */
export interface Topic {
  id: string;
  label: string;
  /** Which side of the business the topic belongs to. */
  focus: 'hosting' | 'development';
  /** What the AI is told the post must be about. */
  brief: string;
  /** Finds existing bank posts on this topic when no AI provider answers. */
  keywords: RegExp;
}

export const TOPICS: Topic[] = [
  { id: 'web-development', label: 'Web Development', focus: 'development', brief: 'our web development service: business websites, landing pages, redesigns and web applications built for clients', keywords: /website|web app|web development|landing page|redesign/ },
  { id: 'app-development', label: 'App Development', focus: 'development', brief: 'our mobile app development service: Android and iOS apps built for businesses and startups', keywords: /(?<!web )\bapps?\b|android|\bios\b/ },
  { id: 'software-development', label: 'Custom Software', focus: 'development', brief: 'our custom software development service: dashboards, management systems, automation and integrations built around how a business works', keywords: /software|dashboard|automation|management system|booking|\bcrm\b|inventory/ },
  { id: 'ecommerce', label: 'Online Stores', focus: 'development', brief: 'building e-commerce websites and online stores with catalogs, checkout and online payments', keywords: /e-?commerce|online (store|shop)|checkout|sell(ing)? (only )?(through|in|via)|sales in the dms/ },
  { id: 'vps', label: 'Cloud VPS', focus: 'hosting', brief: 'our NVMe Cloud VPS hosting', keywords: /\bvps\b/ },
  { id: 'rdp', label: 'Windows RDP', focus: 'hosting', brief: 'our Windows RDP (remote desktop) plans', keywords: /\brdp\b|remote desktop/ },
  { id: 'web-hosting', label: 'Web Hosting', focus: 'hosting', brief: 'our cPanel web hosting plans', keywords: /web hosting|cpanel|shared hosting/ },
  { id: 'forex', label: 'Forex VPS', focus: 'hosting', brief: 'low-latency VPS / RDP for forex traders running MT4/MT5 robots', keywords: /forex|mt4|mt5|trading|trader/ },
  { id: 'wordpress', label: 'WordPress', focus: 'hosting', brief: 'WordPress sites: hosting, speed and upkeep', keywords: /wordpress/ },
  { id: 'seo', label: 'SEO & Speed', focus: 'hosting', brief: 'website speed and SEO, and how good hosting affects both', keywords: /\bseo\b|google|ranking|page speed|site speed|website speed|load(ing)? (time|speed)|core web vitals/ },
  { id: 'security', label: 'Security & Backups', focus: 'hosting', brief: 'website and server security: SSL, backups, DDoS protection', keywords: /\bssl\b|backup|ddos|security|secure|firewall|malware/ }
];

const DEVELOPMENT_WORDS = /\bapps?\b|software|web ?dev|website|web ?design|online store|e-?commerce|android|\bios\b|develop|ui|ux|dashboard|portal|system/i;

/** Turns free text typed on the dashboard into a topic. */
export function customTopic(text: string): Topic | null {
  const clean = String(text || '').replace(/[\r\n<>{}`$\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (clean.length < 3) return null;
  const words = clean.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4);
  return {
    id: 'custom',
    label: clean,
    focus: DEVELOPMENT_WORDS.test(clean) ? 'development' : 'hosting',
    brief: `"${clean}" (a subject chosen by the business owner; keep every brand rule above)`,
    keywords: words.length ? new RegExp(words.map(w => `\\b${w}`).join('|')) : /$^/
  };
}

/** Resolves dashboard / CLI input into topics; unknown ids are ignored. */
export function resolveTopics(ids: unknown, customText?: unknown): Topic[] {
  const list = Array.isArray(ids) ? ids : typeof ids === 'string' ? ids.split(',') : [];
  const wanted = list.map(v => String(v).trim().toLowerCase()).filter(Boolean);
  const topics = TOPICS.filter(t => wanted.includes(t.id));
  const custom = typeof customText === 'string' ? customTopic(customText) : null;
  if (custom) topics.push(custom);
  return topics;
}

/** True when an existing post is about the topic. */
export function postMatchesTopic(post: any, topic: Topic): boolean {
  const isDev = post?.focus === 'development';
  if (topic.id !== 'custom' && (topic.focus === 'development') !== isDev) return false;
  const text = [
    // Slides only: captions tend to list every service, which would put a post in every category.
    ...(post?.slides || []).flatMap((s: any) => [s.headline, s.body, s.badge, s.category, s.myth, s.fact, ...(s.items || []), ...(s.bullets || [])])
  ].filter(v => typeof v === 'string').join(' ').toLowerCase();
  return topic.keywords.test(text);
}

/** True when a post belongs to the category (topic) with this id. */
export function postInCategoryId(post: any, categoryId: string): boolean {
  const topic = TOPICS.find(t => t.id === categoryId);
  return !!topic && postMatchesTopic(post, topic);
}
