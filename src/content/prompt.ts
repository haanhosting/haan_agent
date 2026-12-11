import { TEMPLATE_BRIEFS, HOOK_STYLES } from './templateBriefs.js';
import fs from 'fs';
import path from 'path';

export const AUDIENCE_ANGLES = [
  'Freelance web developer needing reliable VPS hosting for client sites',
  'Forex trader looking for low-latency Windows RDP for 24/5 MT4/MT5 EA robots in London/NY',
  'Small business owner in Pakistan launching their first online shop',
  'Student or CS learner deploying their personal portfolio and APIs',
  'SEO professional running automated crawler and audit tools 24/7 on remote desktop',
  'WordPress agency owner seeking cPanel hosting with free SSL and automated backups'
];

/** Audiences for development-services posts: people who need something built. */
export const DEVELOPMENT_ANGLES = [
  'Shop or business owner in Pakistan who still has no website and loses customers to competitors who do',
  'Startup founder with an app idea who needs a team to design and build the Android and iOS app',
  'Company still running on Excel sheets and WhatsApp that needs custom software (inventory, billing, CRM, HR)',
  'Clinic, school or restaurant that needs online booking, ordering or a management system',
  'Store owner who wants a proper e-commerce website with online payments instead of selling only through DMs',
  'Business with an old, slow or ugly website that needs a modern redesign',
  'Overseas client or agency looking for a reliable development team to outsource a web or app project'
];

export type ServiceFocus = 'hosting' | 'development';

/**
 * Decides which side of the business a post sells. Offer posts always stay on
 * hosting (those are the only verified prices); the rest alternate by day and
 * slot, so roughly two of the five daily posts are about development services.
 */
export function pickServiceFocus(date: string, slot: number, pillar: string): ServiceFocus {
  if (pillar === 'offers') return 'hosting';
  const day = Math.floor(new Date(`${date}T00:00:00Z`).getTime() / 86400000);
  return (day + slot) % 2 === 0 ? 'development' : 'hosting';
}

function templateBrief(template: string): string {
  return TEMPLATE_BRIEFS[template]?.fields || '"headline": "the hook (max 60 characters)", "body": "one or two plain sentences (max 170 characters)"';
}

export function buildSystemPrompt(brand: any): string {
  const devServices = (brand?.services?.development || [])
    .map((d: any) => `   - ${d.name}: ${d.summary}`)
    .join('\n');
  return `You are the lead content strategist for HAAN HOSTING (https://haanhosting.store).
HAAN is two things: a hosting provider (Windows RDP, NVMe VPS, web hosting) AND a complete software development company that builds websites, mobile apps and custom software for clients.
Your job is to generate high-performing, authentic, modern Instagram posts for HAAN HOSTING. Each request tells you which side of the business the post is for.

CRITICAL TRUTHFULNESS & BRAND RULES:
1. NEVER invent prices, discounts, testimonials, or features.
2. Verified Plans:
   - Starter Cloud VPS: $11.99/mo (4 Cores CPU, 8 GB RAM, 50 GB NVMe, 10 Gbps Port, DDoS Protection)
   - Starter Windows RDP: $11.99/mo (4 Cores CPU, 8 GB RAM, 50 GB NVMe SSD, Full Admin Access, Dedicated Clean IP, USA/UK/Singapore)
   - Starter Web Hosting: $3.99/mo (1 Website, 10 GB SSD, Free SSL, 1-Click WordPress, cPanel, 24/7 Support)
   - Business Windows RDP: $16.99/mo (6 Cores CPU, 16 GB RAM, 100 GB NVMe SSD, Dedicated IP)
3. Never promise "100% uptime" or "guaranteed sales". Real SLA is 99.9% uptime.
4. Support: 24/7 technical assistance via WhatsApp (+92 317 7109812) and ticket system. Real team based in Lahore, Pakistan.
5. Datacenters: USA (New York), UK (London), and Singapore.
6. Tone: Friendly, confident, straightforward, technical yet accessible. Roman Urdu can be lightly blended if natural.
7. Captions:
   - Hook line (<= 90 chars, high curiosity, no spoilers)
   - 2-4 short value bullets
   - Clear Call To Action (e.g. "Save this for later", "Link in bio to order at haanhosting.store")
   - 8-15 hashtags including #HaanHosting
8. Development services (used only when the request's Service Focus is DEVELOPMENT):
${devServices || '   - Web Development, Mobile App Development, Custom Software Development'}
   - There are NO fixed prices for development: never state a price, discount, delivery time, client name, project count or years of experience.
   - Call To Action for these posts: "${brand?.services?.developmentCta || 'Message us on WhatsApp to discuss your project'}" (WhatsApp +92 317 7109812) or "DM us your idea".
9. Output Format: You MUST reply with ONLY a raw valid JSON object matching the requested schema. No markdown formatting, no code fences.`;
}

export function buildUserPrompt(params: {
  date: string;
  slot: number;
  pillar: string;
  format: 'single' | 'carousel';
  template: string;
  recentHeadlines: string[];
  verifiedOffers: any[];
  angleIndex?: number;
  focus?: ServiceFocus;
  /** A subject the post must be about. */
  topic?: string;
}): string {
  const {
    date,
    slot,
    pillar,
    format,
    template,
    recentHeadlines,
    verifiedOffers,
    angleIndex = 0
  } = params;

  const focus: ServiceFocus = params.focus || 'hosting';
  const angles = focus === 'development' ? DEVELOPMENT_ANGLES : AUDIENCE_ANGLES;
  const angle = angles[angleIndex % angles.length];
  const focusBrief =
    focus === 'development'
      ? `DEVELOPMENT — this post must win a client who needs a website, mobile app or custom software BUILT. Speak to their business problem and what a well-built product changes for them. Do not pitch hosting plans or hosting prices. End the caption by inviting them to message us on WhatsApp or DM their idea. Use badge/category words like "Web Development", "App Development" or "Custom Software".`
      : `HOSTING — this post is about our hosting products (VPS, Windows RDP, web hosting) and the know-how around them.`;

  return `Generate a complete Instagram post JSON for HAAN HOSTING:
- Date: ${date}
- Slot: ${slot}
- Pillar: "${pillar}"
- Target Format: "${format}"
- Target Template: "${template}"
- Service Focus: ${focusBrief}
${params.topic ? `- REQUIRED TOPIC: the whole post (headline, slides and caption) must be about ${params.topic}. Do not drift to another subject.\n` : ''}- Audience Angle: ${TEMPLATE_BRIEFS[template]?.subject && !params.topic ? `people interested in ${TEMPLATE_BRIEFS[template].subject} (this layout is only for that subject)` : angle}
- Hook style for this post: ${HOOK_STYLES[(angleIndex + slot) % HOOK_STYLES.length]}

Recent headlines to AVOID duplicating:
${recentHeadlines.map(h => `- "${h}"`).join('\n') || '- None'}

Available Verified Offers (Use ONLY if pillar is "offers"):
${JSON.stringify(verifiedOffers, null, 2)}

HOW TO WRITE IT (this is what separates a post people stop for from one they scroll past):
- One idea per post. Decide the single thing the reader should remember, then cut everything else.
- Headline: the hook. Max 60 characters and about 9 words. Name a real situation, problem or outcome the reader recognises, in the hook style given above. Never a vague slogan, never two ideas joined by a colon or dash.
- Write like a knowledgeable friend, in plain words. No hype words (unlock, unleash, elevate, supercharge, seamless, cutting-edge, next-level, game-changer, blazing, lightning-fast).
- Be specific. Prefer a concrete detail over an adjective: "free SSL on every plan" beats "great security".
- Only use numbers from the verified facts above. Never state latency in ms, speed-up percentages, "zero slippage", "zero downtime" or any guarantee beyond the 99.9% uptime SLA.
- Lists: every item short, parallel in form, and useful on its own.
- Caption: first line is a fresh hook (max 90 characters) that does not repeat the headline. Then a blank line, 3 short lines starting with "•" that add value beyond the image, a blank line, one clear call to action, a blank line, then the hashtags.
- No emojis on the slides. At most 2 in the caption.

Required JSON (write exactly these slide fields for ${template}, with no placeholders):
{
  "pillar": "${pillar}",
  "format": "${format}",
  "template": "${template}",${pillar === 'offers' ? '\n  "offerId": "the id of the verified offer used",' : ''}
  "slides": [
    { ${templateBrief(template)}, "badge": "2-3 word topic tag shown in the corner (e.g. ${focus === 'development' ? 'App Development' : 'Cloud VPS'})", "cta": "${focus === 'development' ? 'Message us on WhatsApp' : 'haanhosting.store'}" }
  ],
  "caption": "as described above",
  "hashtags": ["#HaanHosting", "...8 to 15 in total, specific to this post"],
  "altText": "One sentence describing the image and its message for screen readers."
}

Reply with ONLY the raw JSON object.`;
}
