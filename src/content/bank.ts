import fs from 'fs';
import path from 'path';

// Load existing or seed high-quality posts
export function loadContentBank(): any[] {
  const bankFile = path.resolve(process.cwd(), 'content/bank/posts.json');
  if (!fs.existsSync(bankFile)) {
    return [];
  }
  return JSON.parse(fs.readFileSync(bankFile, 'utf8'));
}

export function pickBankPost(params: {
  pillar: string;
  format: 'single' | 'carousel';
  usedIds: Set<string>;
  recentHeadlines?: string[];
  /** Layouts already used by other posts that day; a different one is preferred. */
  avoidTemplates?: string[];
  /** When set, only posts on the chosen topic are considered (if the bank has any). */
  topicMatch?: (post: any) => boolean;
}): any {
  let bank = loadContentBank();
  if (params.topicMatch) {
    const onTopic = bank.filter(params.topicMatch);
    if (onTopic.length) bank = onTopic;
    else console.warn('[Content Bank] No bank post matches the chosen topic; using the general bank.');
  }
  const recentSet = new Set((params.recentHeadlines || []).map(h => h.toLowerCase().trim()));

  // 1. Filter matching pillar, format, not in usedIds, and headline not already in queue/history
  let eligible = bank.filter(p => {
    const headline = (p.slides?.[0]?.headline || '').toLowerCase().trim();
    return (
      p.pillar === params.pillar &&
      p.format === params.format &&
      !params.usedIds.has(p.id) &&
      !recentSet.has(headline)
    );
  });

  // 2. Fallback: matching format, not in usedIds, and headline not in queue/history (any pillar)
  if (eligible.length === 0) {
    eligible = bank.filter(p => {
      const headline = (p.slides?.[0]?.headline || '').toLowerCase().trim();
      return p.format === params.format && !params.usedIds.has(p.id) && !recentSet.has(headline);
    });
  }

  // 3. Fallback: matching pillar & format, not in usedIds
  if (eligible.length === 0) {
    eligible = bank.filter(
      p => p.pillar === params.pillar && p.format === params.format && !params.usedIds.has(p.id)
    );
  }

  // 4. Fallback: any matching format not in usedIds
  if (eligible.length === 0) {
    eligible = bank.filter(p => p.format === params.format && !params.usedIds.has(p.id));
  }

  // 5. Final fallback: any matching format
  if (eligible.length === 0) {
    eligible = bank.filter(p => p.format === params.format);
  }
  if (eligible.length === 0) {
    eligible = bank;
  }

  // Prefer new hero/bg templates (T13-T24) when available in eligible pool
  const heroEligible = eligible.filter(p => /^T(1[3-9]|2[0-4])/.test(p.template || ''));
  const avoid = new Set(params.avoidTemplates || []);
  const fresh = (list: any[]) => list.filter(p => !avoid.has(p.template));
  // A layout not yet used that day comes first, then the newer hero layouts.
  const pool =
    fresh(heroEligible).length > 0 ? fresh(heroEligible)
    : fresh(eligible).length > 0 ? fresh(eligible)
    : heroEligible.length > 0 ? heroEligible
    : eligible;

  const idx = Math.floor(Math.random() * pool.length);
  const chosen = pool[idx];
  if (chosen?.id) {
    params.usedIds.add(chosen.id);
  }
  return chosen;
}
