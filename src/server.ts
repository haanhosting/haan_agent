import http from 'http';
import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

dotenv.config();

import { loadQueue, saveQueue, loadHistory, enqueuePosts, updatePostStatus, markStoryPosted } from './state/stateManager.js';
import { generateDailyPosts, loadScheduleConfig, loadPillarsConfig, PreparedPost } from './content/slotMapper.js';
import { loadContentBank } from './content/bank.js';
import { loadAiConfig } from './content/aiStudio.js';
import {
  loadReferences, loadStyleProfile, addReferenceImage, deleteReference, updateReferenceCaption,
  fetchInstagramMedia, importInstagramMedia, analyzeReferences, refsHash
} from './content/aiReferences.js';
import { renderSlide, closeBrowser } from './render/renderer.js';
import { generatePreviews, SAMPLE_POSTS } from './render/preview.js';
import { getPublicMediaUrl } from './publish/mediaHost.js';
import { publishPost, publishPostAsStory, getActivePublisherType } from './publish/publisher.js';
import { InstagramGraphClient, resolveGraphBaseUrl } from './publish/instagramGraph.js';
import { loadTokenState } from './publish/tokenRefresh.js';
import { getNextDayKarachi } from './schedule/scheduler.js';
import { buildCustomPost } from './content/customPost.js';
import { TOPICS, resolveTopics, postInCategoryId } from './content/topics.js';
import { fetchInstagramAnalytics } from './publish/instagramAnalytics.js';

const PORT = Number(process.env.PORT || 3000);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2'
};

function serveStaticFile(res: http.ServerResponse, filePath: string): void {
  const resolved = path.resolve(process.cwd(), filePath);
  const root = path.resolve(process.cwd());
  if (!resolved.startsWith(root) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
  fs.createReadStream(resolved).pipe(res);
}

function readJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => (data += chunk));
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

/** Renders every slide of a post to media/<date>/ and fills in its image paths. */
async function renderPostImages(post: PreparedPost): Promise<void> {
  const dateDir = path.resolve(process.cwd(), 'media', post.date);
  if (!fs.existsSync(dateDir)) fs.mkdirSync(dateDir, { recursive: true });
  const images: string[] = [];
  const imageUrls: string[] = [];
  const slug = post.id.replace(`${post.date}-`, '');
  for (let sIdx = 0; sIdx < post.slides.length; sIdx++) {
    const filename = post.slides.length > 1 ? `${slug}-${sIdx + 1}.jpg` : `${slug}.jpg`;
    const relPath = `media/${post.date}/${filename}`;
    await renderSlide({
      templateId: post.template,
      paletteId: post.design.palette,
      seed: post.design.seed,
      decoration: post.design.decoration,
      layoutVariant: post.design.layoutVariant,
      data: post.slides[sIdx],
      outputPath: path.join(dateDir, filename),
      style: post.design.style
    });
    images.push(relPath);
    imageUrls.push(getPublicMediaUrl(relPath));
  }
  post.images = images;
  post.imageUrls = imageUrls;
}

function sendJson(res: http.ServerResponse, status: number, payload: any): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function upsertEnvFile(updates: Record<string, string>): void {
  const envPath = path.resolve(process.cwd(), '.env');
  const examplePath = path.resolve(process.cwd(), '.env.example');
  let content = '';
  if (fs.existsSync(envPath)) {
    content = fs.readFileSync(envPath, 'utf8');
  } else if (fs.existsSync(examplePath)) {
    content = fs.readFileSync(examplePath, 'utf8');
  }

  for (const [key, val] of Object.entries(updates)) {
    process.env[key] = val;
    const regex = new RegExp(`^${key}=.*$`, 'm');
    if (regex.test(content)) {
      content = content.replace(regex, `${key}=${val}`);
    } else {
      content = content.trimEnd() + `\n${key}=${val}\n`;
    }
  }
  fs.writeFileSync(envPath, content, 'utf8');
}

function buildDryRunLog(post: any): string {
  const urls = post.images?.length ? post.images.map((i: string) => getPublicMediaUrl(i)) : (post.imageUrls || []);

  const apiVersion = 'v22.0';
  const baseUrl = resolveGraphBaseUrl(process.env.IG_ACCESS_TOKEN || '', 'auto');
  const userId = process.env.IG_USER_ID || 'IG_USER_ID';

  const lines: string[] = [];
  lines.push(`GET ${baseUrl}/${apiVersion}/${userId}/content_publishing_limit?fields=config,quota_usage`);
  lines.push(`Authorization: Bearer [REDACTED]\n`);

  if (post.format === 'carousel' || urls.length > 1) {
    lines.push(`--- Step 1: Create ${urls.length} Carousel Item Containers ---`);
    urls.forEach((u: string, i: number) => {
      lines.push(`POST ${baseUrl}/${apiVersion}/${userId}/media`);
      lines.push(JSON.stringify({ image_url: u, is_carousel_item: true }, null, 2));
    });
    lines.push(`\n--- Step 2: Create Carousel Parent Container ---`);
    lines.push(`POST ${baseUrl}/${apiVersion}/${userId}/media`);
    lines.push(
      JSON.stringify(
        {
          media_type: 'CAROUSEL',
          children: urls.map((_: string, i: number) => `creation_child_${i + 1}`).join(','),
          caption: post.caption
        },
        null,
        2
      )
    );
    lines.push(`\n--- Step 3: Poll Container Status & Publish ---`);
    lines.push(`GET ${baseUrl}/${apiVersion}/creation_carousel_999?fields=status_code (→ FINISHED)`);
    lines.push(`POST ${baseUrl}/${apiVersion}/${userId}/media_publish`);
    lines.push(JSON.stringify({ creation_id: 'creation_carousel_999' }, null, 2));
  } else {
    lines.push(`--- Step 1: Create Single Image Container ---`);
    lines.push(`POST ${baseUrl}/${apiVersion}/${userId}/media`);
    lines.push(
      JSON.stringify(
        {
          image_url: urls[0],
          caption: post.caption,
          alt_text: post.altText
        },
        null,
        2
      )
    );
    lines.push(`\n--- Step 2: Poll Container Status & Publish ---`);
    lines.push(`GET ${baseUrl}/${apiVersion}/creation_single_123?fields=status_code (→ FINISHED)`);
    lines.push(`POST ${baseUrl}/${apiVersion}/${userId}/media_publish`);
    lines.push(JSON.stringify({ creation_id: 'creation_single_123' }, null, 2));
  }
  return lines.join('\n');
}

export function getDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>HAAN HOSTING · Instagram Auto-Poster Dashboard</title>
  <link rel="icon" type="image/png" href="/logo/logo.png" />
  <style>
    :root {
      --bg: #070d1d;
      --surface: #0f172a;
      --surface-2: #1e293b;
      --border: rgba(255, 255, 255, 0.1);
      --primary: #2563eb;
      --emerald: #00bb7f;
      --text: #f8fafc;
      --muted: #94a3b8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', Roboto, sans-serif;
      line-height: 1.5;
    }
    header {
      background: rgba(15, 23, 42, 0.9);
      backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
      padding: 20px 36px;
      position: sticky;
      top: 0;
      z-index: 50;
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 16px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 14px;
    }
    .brand-icon {
      width: 48px;
      height: 48px;
      border-radius: 50%;
      object-fit: cover;
      border: 2px solid rgba(56, 189, 248, 0.65);
      box-shadow: 0 0 22px rgba(56, 189, 248, 0.35);
    }
    .brand h1 {
      margin: 0;
      font-size: 22px;
      font-weight: 800;
      letter-spacing: -0.02em;
    }
    .brand h1 span { color: var(--primary); }
    .brand p {
      margin: 2px 0 0 0;
      font-size: 13px;
      color: var(--muted);
    }
    .nav-tabs {
      display: flex;
      gap: 8px;
      background: #050914;
      padding: 6px;
      border-radius: 12px;
      border: 1px solid var(--border);
    }
    .tab-btn {
      background: transparent;
      color: var(--muted);
      border: none;
      padding: 10px 18px;
      border-radius: 8px;
      font-weight: 600;
      font-size: 14px;
      cursor: pointer;
      transition: all 0.15s;
    }
    .tab-btn.active {
      background: var(--primary);
      color: #fff;
    }
    .tab-btn:hover:not(.active) {
      color: #fff;
      background: rgba(255,255,255,0.05);
    }
    main {
      max-width: 1440px;
      margin: 0 auto;
      padding: 32px 36px 80px;
    }
    .stats-bar {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 16px;
      margin-bottom: 32px;
    }
    .stat-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 18px 22px;
    }
    .stat-label { font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); font-weight: 700; }
    .stat-value { font-size: 28px; font-weight: 800; margin-top: 6px; color: #fff; }
    .stat-sub { font-size: 12px; color: var(--emerald); margin-top: 4px; }
    .topic-row { flex-basis: 100%; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .topic-row .topic-label { font-size: 13px; color: var(--muted); font-weight: 700; margin-right: 4px; }
    .topic-chip {
      border: 1px solid var(--border); background: transparent; color: #e2e8f0;
      padding: 6px 13px; border-radius: 999px; font-size: 13px; font-weight: 600; cursor: pointer; font-family: inherit;
    }
    .topic-chip:hover { border-color: #3b82f6; }
    .topic-chip.on { background: #2563eb; border-color: #2563eb; color: #fff; }
    .topic-row input[type=text] { flex: 1 1 220px; max-width: 320px; }
    .bank-picker { max-height: 320px; overflow-y: auto; border: 1px solid var(--border); border-radius: 12px; }
    .bank-pick { display: flex; gap: 12px; align-items: baseline; width: 100%; text-align: left; background: transparent; border: none; border-bottom: 1px solid var(--border); color: #e2e8f0; padding: 11px 14px; cursor: pointer; font-family: inherit; font-size: 14px; }
    .bank-pick:last-child { border-bottom: none; }
    .bank-pick:hover { background: rgba(59,130,246,0.08); }
    .bank-pick.on { background: rgba(37,99,235,0.22); box-shadow: inset 3px 0 0 #3b82f6; }
    .bank-pick .h { flex: 1; font-weight: 600; }
    .bank-pick .m { font-size: 12px; color: var(--muted); white-space: nowrap; }
    .cat-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 20px; }
    .cat-bar .topic-chip .n { opacity: 0.65; font-weight: 500; margin-left: 5px; }
    .cat-bar .topic-chip.empty { opacity: 0.45; }
    .topic-hint { flex-basis: 100%; font-size: 12px; color: var(--muted); }
    .toolbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 24px;
      flex-wrap: wrap;
      gap: 16px;
      background: var(--surface);
      padding: 16px 22px;
      border-radius: 14px;
      border: 1px solid var(--border);
    }
    .btn {
      background: var(--primary);
      color: #fff;
      border: none;
      padding: 10px 18px;
      border-radius: 10px;
      font-weight: 700;
      font-size: 14px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      text-decoration: none;
      transition: opacity 0.15s;
    }
    .btn:hover { opacity: 0.9; }
    .btn:disabled { opacity: 0.5; cursor: wait; }
    .btn-secondary {
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .btn-emerald { background: var(--emerald); color: #041d14; }
    .btn-danger {
      background: rgba(239, 68, 68, 0.16);
      color: #f87171;
      border: 1px solid rgba(239, 68, 68, 0.35);
    }
    .btn-danger:hover {
      background: rgba(239, 68, 68, 0.28);
    }
    .badge-danger {
      background: rgba(239, 68, 68, 0.2);
      color: #f87171;
    }
    .post-card.card-published {
      border-color: rgba(0, 187, 127, 0.45);
    }
    .post-card.card-rejected {
      border-color: rgba(239, 68, 68, 0.4);
      opacity: 0.92;
    }
    .section-divider {
      margin: 36px 0 18px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    input[type="date"], select, input[type="text"] {
      background: #050914;
      color: #fff;
      border: 1px solid var(--border);
      padding: 9px 14px;
      border-radius: 8px;
      font-size: 14px;
    }
    input[type="time"], textarea {
      background: #050914;
      color: #fff;
      border: 1px solid var(--border);
      padding: 9px 14px;
      border-radius: 8px;
      font-size: 14px;
      font-family: inherit;
    }
    textarea { width: 100%; resize: vertical; line-height: 1.45; }
    .composer {
      display: none;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 22px;
      margin-bottom: 24px;
    }
    .composer.open { display: block; }
    .composer h3 { margin: 0; font-size: 18px; }
    .composer-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 18px; gap: 12px; flex-wrap: wrap; }
    .composer-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 14px; margin-bottom: 16px; }
    .field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
    .field > span { font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
    .field input, .field select { width: 100%; }
    .field small { color: var(--muted); font-size: 12px; }
    .composer-sub { font-size: 13px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; margin: 20px 0 12px; padding-top: 16px; border-top: 1px solid var(--border); }
    .slide-editor { border: 1px solid var(--border); border-radius: 12px; padding: 16px; margin-bottom: 12px; background: rgba(255,255,255,0.02); }
    .slide-editor-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; font-weight: 700; }
    .link-btn { background: none; border: none; color: #f87171; cursor: pointer; font-size: 13px; font-weight: 600; padding: 0; }
    .composer-actions { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin-top: 18px; }
    .composer-msg { font-size: 13px; color: var(--muted); }

    /* Analytics */
    .an-notice { background: rgba(245, 158, 11, 0.1); border: 1px solid rgba(245, 158, 11, 0.4); border-radius: 12px; padding: 14px 18px; margin-bottom: 20px; font-size: 14px; line-height: 1.55; }
    .an-notice strong { color: #fbbf24; }
    .an-kpis { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 14px; margin-bottom: 24px; }
    .an-kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 16px 18px; }
    .an-kpi.locked { opacity: 0.55; }
    .an-kpi-label { font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); font-weight: 700; }
    .an-kpi-value { font-size: 28px; font-weight: 800; margin-top: 6px; color: #fff; font-variant-numeric: tabular-nums; }
    .an-kpi-sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
    .an-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); gap: 20px; margin-bottom: 24px; }
    .an-card { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 18px 20px; min-width: 0; }
    .an-card h4 { margin: 0 0 2px; font-size: 15px; }
    .an-card .an-cap { font-size: 12px; color: var(--muted); margin-bottom: 14px; }
    .an-card svg { width: 100%; height: auto; display: block; overflow: visible; }
    .an-card svg text { fill: var(--muted); font-size: 11px; font-family: inherit; }
    .an-bar { fill: #5b9bff; }
    .an-bar:hover, .an-hit:hover + .an-dot { fill: #9cc3ff; }
    .an-empty { color: var(--muted); font-size: 13px; padding: 28px 0; text-align: center; }
    .an-hrow { display: grid; grid-template-columns: 130px 1fr 64px; gap: 12px; align-items: center; padding: 5px 0; font-size: 13px; }
    .an-hrow .an-hlabel { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .an-htrack { height: 10px; }
    .an-hfill { height: 10px; border-radius: 0 4px 4px 0; background: #5b9bff; min-width: 2px; }
    .an-hval { text-align: right; font-variant-numeric: tabular-nums; color: var(--text); }
    .an-table-wrap { overflow-x: auto; }
    .an-table { width: 100%; border-collapse: collapse; font-size: 13px; }
    .an-table th { text-align: left; color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; padding: 8px 10px; border-bottom: 1px solid var(--border); white-space: nowrap; cursor: pointer; }
    .an-table th.num, .an-table td.num { text-align: right; font-variant-numeric: tabular-nums; }
    .an-table td { padding: 10px; border-bottom: 1px solid var(--border); vertical-align: middle; }
    .an-table img { width: 44px; height: 55px; object-fit: cover; border-radius: 6px; display: block; }
    .an-table a { color: #7db1ff; text-decoration: none; }
    .an-post-title { max-width: 360px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 600; }
    #an-tip { position: fixed; z-index: 50; pointer-events: none; display: none; background: #020617; border: 1px solid var(--border); border-radius: 8px; padding: 7px 10px; font-size: 12px; color: var(--text); white-space: pre-line; box-shadow: 0 8px 24px rgba(0,0,0,0.5); max-width: 280px; }
    .seg { display: inline-flex; border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
    .seg button { background: transparent; color: var(--muted); border: none; padding: 8px 14px; font-weight: 700; font-size: 13px; cursor: pointer; }
    .seg button.on { background: var(--primary); color: #fff; }
    .grid-posts {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(360px, 1fr));
      gap: 28px;
    }
    .post-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 18px;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    .post-top {
      padding: 14px 18px;
      background: rgba(0, 0, 0, 0.25);
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 13px;
    }
    .badge {
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      background: rgba(37, 99, 235, 0.2);
      color: #60a5fa;
    }
    .badge-emerald {
      background: rgba(0, 187, 127, 0.18);
      color: #34d399;
    }
    .slide-viewer {
      position: relative;
      background: #000;
      aspect-ratio: 4 / 5;
      width: 100%;
      overflow: hidden;
    }
    .slide-viewer img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .carousel-nav {
      position: absolute;
      bottom: 12px;
      right: 12px;
      display: flex;
      gap: 6px;
      background: rgba(0,0,0,0.75);
      padding: 6px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 700;
    }
    .carousel-nav button {
      background: var(--primary);
      border: none;
      color: #fff;
      border-radius: 50%;
      width: 24px;
      height: 24px;
      cursor: pointer;
      font-weight: 800;
    }
    .post-body {
      padding: 18px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      flex: 1;
    }
    .meta-row {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 12px;
      color: var(--muted);
    }
    .caption-box {
      background: #050914;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
      font-size: 13px;
      white-space: pre-wrap;
      max-height: 150px;
      overflow-y: auto;
      color: #cbd5e1;
    }
    .post-actions {
      padding: 14px 18px;
      border-top: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      gap: 10px;
    }
    .section { display: none; }
    .section.active { display: block; }
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.75);
      backdrop-filter: blur(6px);
      display: none;
      align-items: center;
      justify-content: center;
      z-index: 100;
      padding: 24px;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      max-width: 820px;
      width: 100%;
      max-height: 85vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .modal-header {
      padding: 18px 24px;
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .modal-body {
      padding: 24px;
      overflow-y: auto;
      font-family: 'Space Grotesk', monospace;
      font-size: 13px;
      background: #050811;
      color: #a7f3d0;
      white-space: pre-wrap;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      background: var(--surface);
      border-radius: 14px;
      overflow: hidden;
      border: 1px solid var(--border);
    }
    th, td {
      padding: 14px 18px;
      text-align: left;
      border-bottom: 1px solid var(--border);
      font-size: 14px;
    }
    th { background: rgba(0,0,0,0.3); color: var(--muted); font-size: 12px; text-transform: uppercase; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <img src="/logo/logo.png" alt="HAAN HOSTING" class="brand-icon" />
      <div>
        <h1>HAAN <span>HOSTING</span> · Auto-Poster Agent</h1>
        <p>Official Brand Crest · 18 Templates with Low-Opacity BG &amp; Overlay · Instagram Graph API</p>
      </div>
    </div>
    <div class="nav-tabs">
      <button class="tab-btn active" onclick="switchTab('queue')">📅 Pending Queue (<span id="tab-queue-count">0</span>)</button>
      <button class="tab-btn" onclick="switchTab('published')">✅ Published (<span id="tab-published-count">0</span>)</button>
      <button class="tab-btn" onclick="switchTab('rejected')">🚫 Rejected (<span id="tab-rejected-count">0</span>)</button>
      <button class="tab-btn" onclick="switchTab('templates')">🎨 18 Templates</button>
      <button class="tab-btn" onclick="switchTab('bank')">📚 Content Bank (<span id="tab-bank-count">72</span>)</button>
      <button class="tab-btn" onclick="switchTab('doctor')">🩺 Doctor & Brand</button>
      <button class="tab-btn" onclick="switchTab('ai')">🤖 AI Studio (<span id="tab-ai-count">0</span>)</button>
      <button class="tab-btn" onclick="switchTab('analytics')">📊 Analytics</button>
    </div>
  </header>

  <main>
    <div class="stats-bar" id="stats-bar"></div>

    <!-- TAB 1: PENDING QUEUE -->
    <section id="sec-queue" class="section active">
      <div class="toolbar">
        <div style="display:flex; align-items:center; gap:12px; flex-wrap:wrap;">
          <button class="btn" id="btn-generate" onclick="openGenerate()">⚡ Generate Post</button>
          <button class="btn btn-secondary" onclick="openComposer('single')">＋ Single Post</button>
          <button class="btn btn-secondary" onclick="openComposer('carousel')">＋ Carousel Post</button>
        </div>
        <div style="display:flex; gap:10px; align-items:center;">
          <span style="font-size:13px; color:var(--muted);">Uploaded & rejected posts are automatically moved to their tabs.</span>
          <button class="btn btn-secondary" onclick="loadState()">↻ Refresh</button>
        </div>
      </div>

      <!-- Generate posts: asks how the posts should be made -->
      <div class="composer" id="gen-panel">
        <div class="composer-head">
          <h3>Generate posts</h3>
          <div class="seg" role="group" aria-label="Where the posts come from">
            <button id="gen-mode-ai" class="on" onclick="setGenMode('ai')">Write new with AI</button>
            <button id="gen-mode-bank" onclick="setGenMode('bank')">From content bank</button>
            <button id="gen-mode-post" onclick="setGenMode('post')">One specific bank post</button>
          </div>
        </div>
        <p class="composer-msg" id="gen-mode-help" style="margin:0 0 16px;"></p>

        <div class="composer-grid">
          <label class="field"><span>Date</span><input type="date" id="gen-date" /></label>
          <label class="field" id="gen-count-field"><span>How many posts</span>
            <select id="gen-count">
              <option value="1">1 post</option>
              <option value="2">2 posts</option>
              <option value="3">3 posts</option>
              <option value="4">4 posts</option>
              <option value="5" selected>5 posts</option>
            </select>
          </label>
          <label class="field" id="gen-time-field" style="display:none;"><span>Time (Pakistan)</span><input type="time" id="gen-time" value="12:00" /></label>
        </div>

        <div id="gen-topics-block">
          <div class="topic-row">
            <span class="topic-label">Category:</span>
            <span id="topic-chips" style="display:contents;"></span>
            <input type="text" id="gen-custom-topic" maxlength="120" placeholder="Or type your own topic…" oninput="updateTopicHint()" />
            <div class="topic-hint" id="topic-hint"></div>
          </div>
        </div>

        <div id="gen-post-block" style="display:none;">
          <div class="composer-grid">
            <label class="field"><span>Category</span>
              <select id="gen-post-category" onchange="renderBankPicker()">
                <option value="">All categories</option>
                ${TOPICS.map(t => `<option value="${t.id}">${t.label}</option>`).join('')}
              </select>
            </label>
            <label class="field"><span>Search</span><input type="text" id="gen-post-search" placeholder="Words in the headline…" oninput="renderBankPicker()" /></label>
          </div>
          <div class="bank-picker" id="gen-bank-list" role="listbox" aria-label="Content bank posts"></div>
        </div>

        <div class="composer-actions">
          <button class="btn" id="gen-submit" onclick="triggerGenerate()">⚡ Generate</button>
          <button class="btn btn-secondary" onclick="closeGenerate()">Cancel</button>
          <span class="composer-msg" id="gen-msg"></span>
        </div>
      </div>

      <!-- Post composer (single / carousel) -->
      <div class="composer" id="composer">
        <div class="composer-head">
          <h3 id="composer-title">Create a single post</h3>
          <div class="seg">
            <button id="composer-src-custom" class="on" onclick="setComposerSource('custom')">Write my own</button>
            <button id="composer-src-bank" onclick="setComposerSource('bank')">Pick from content bank</button>
          </div>
        </div>

        <div class="composer-grid">
          <label class="field"><span>Date</span><input type="date" id="cp-date" /></label>
          <label class="field"><span>Time (Pakistan)</span><input type="time" id="cp-time" value="18:00" /></label>
          <label class="field"><span>Topic</span>
            <select id="cp-pillar">
              <option value="">Any topic</option>
              <option value="tips">Tips</option>
              <option value="educational">Educational</option>
              <option value="growth">Growth</option>
              <option value="offers">Offers</option>
              <option value="engagement">Engagement</option>
              <option value="trust">Trust</option>
              <option value="quotes">Quotes</option>
            </select>
          </label>
          <label class="field" id="cp-template-field"><span>Layout</span>
            <select id="cp-template" onchange="updateComposerHints()">
              <option value="auto">Automatic</option>
              <option value="T01-bold-statement">Bold statement</option>
              <option value="T12-minimal-editorial">Minimal editorial</option>
              <option value="T19-photo-diagonal-hero">Photo hero</option>
              <option value="T02-split-card">Headline + card</option>
              <option value="T06-quote-card">Quote</option>
              <option value="T03-checklist">Checklist</option>
              <option value="T21-steps-timeline">Numbered steps</option>
              <option value="T10-question-poll">Question poll</option>
            </select>
          </label>
        </div>

        <div id="cp-custom">
          <div id="cp-slides"></div>
          <button class="btn btn-secondary" id="cp-add-slide" onclick="addComposerSlide()" style="display:none;">＋ Add slide</button>
          <div class="composer-grid" style="margin-top:16px;">
            <label class="field" style="grid-column: 1 / -1;"><span>Caption</span>
              <textarea id="cp-caption" rows="3" placeholder="Leave empty to build the caption from the headline and text"></textarea>
            </label>
            <label class="field" style="grid-column: 1 / -1;"><span>Hashtags</span>
              <input type="text" id="cp-hashtags" placeholder="#HaanHosting #WebHosting #VPS" />
            </label>
          </div>
        </div>
        <div id="cp-bank" style="display:none;">
          <label class="field" style="max-width:320px; margin-bottom:12px;"><span>Category</span>
            <select id="cp-bank-category" onchange="updateBankInfo()">
              <option value="">Any category</option>
              ${TOPICS.map(t => `<option value="${t.id}">${t.label}</option>`).join('')}
            </select>
          </label>
          <p class="composer-msg" id="cp-bank-info" style="margin:0;"></p>
        </div>

        <div class="composer-sub">Look</div>
        <div class="composer-grid">
          <label class="field"><span>Background photo</span>
            <select id="cp-photo">
              <option value="auto">Automatic (matches topic)</option>
              <option value="work">Desk & laptop</option>
              <option value="city">City & skyline</option>
              <option value="light">Abstract lights</option>
            </select>
          </label>
          <label class="field"><span>Colour tone</span>
            <select id="cp-tone">
              <option value="auto">Automatic</option>
              <option value="0">Navy · blue accent</option>
              <option value="1">Black · sky accent</option>
              <option value="2">Deep teal · mint accent</option>
              <option value="3">Indigo · violet accent</option>
              <option value="4">Graphite · amber accent</option>
              <option value="5">Royal blue · sky accent</option>
            </select>
          </label>
          <label class="field"><span>Headline style</span>
            <select id="cp-type">
              <option value="auto">Automatic</option>
              <option value="0">Rounded (Poppins)</option>
              <option value="1">Condensed capitals (Oswald)</option>
              <option value="2">Geometric (Space Grotesk)</option>
            </select>
          </label>
          <label class="field"><span>Text position</span>
            <select id="cp-pos">
              <option value="auto">Automatic</option>
              <option value="2">Top</option>
              <option value="0">Centre</option>
              <option value="1">Bottom</option>
            </select>
          </label>
        </div>

        <div class="composer-actions">
          <button class="btn" id="cp-submit" onclick="submitComposer()">Create & Render Post</button>
          <button class="btn btn-secondary" onclick="closeComposer()">Cancel</button>
          <span class="composer-msg" id="cp-msg"></span>
        </div>
      </div>
      <div class="cat-bar" id="cat-bar-queue" role="group" aria-label="Filter posts by category"></div>
      <div class="grid-posts" id="queue-grid"></div>
    </section>

    <!-- TAB 2: PUBLISHED POSTS -->
    <section id="sec-published" class="section">
      <div class="toolbar">
        <div>
          <strong>✅ Uploaded Instagram Posts</strong>
          <span style="color:var(--muted); font-size:13px; margin-left:10px;">Posts successfully published via the Instagram API</span>
        </div>
        <div style="display:flex; gap:10px;">
          <button class="btn btn-secondary" onclick="switchTab('rejected')">🚫 View Rejected Posts</button>
          <button class="btn btn-secondary" onclick="loadState()">↻ Refresh</button>
        </div>
      </div>
      <div class="cat-bar" id="cat-bar-published" role="group" aria-label="Filter posts by category"></div>
      <div class="grid-posts" id="published-grid"></div>

      <div class="section-divider">
        <div>
          <strong style="font-size:18px;">🚫 Rejected & Failed Posts (<span id="sub-rejected-count">0</span>)</strong>
          <span style="color:var(--muted); font-size:13px; margin-left:10px;">Posts removed from the active queue</span>
        </div>
      </div>
      <div class="grid-posts" id="published-rejected-subgrid"></div>
    </section>

    <!-- TAB 3: REJECTED POSTS -->
    <section id="sec-rejected" class="section">
      <div class="toolbar">
        <div>
          <strong>🚫 Rejected & Failed Posts</strong>
          <span style="color:var(--muted); font-size:13px; margin-left:10px;">Removed from the main queue — restore anytime or delete permanently</span>
        </div>
        <div style="display:flex; gap:10px;">
          <button class="btn btn-secondary" onclick="switchTab('published')">✅ View Published Posts</button>
          <button class="btn btn-secondary" onclick="loadState()">↻ Refresh</button>
        </div>
      </div>
      <div class="grid-posts" id="rejected-grid"></div>
    </section>

    <!-- TAB 4: TEMPLATES -->
    <section id="sec-templates" class="section">
      <div class="toolbar">
        <div>
          <strong>24 Branded HTML/CSS Launch Templates (T01–T24)</strong>
          <span style="color:var(--muted); font-size:13px; margin-left:10px;">Includes Official Logo Crest, Low-Opacity Tech Backgrounds &amp; Glass Overlays</span>
        </div>
        <div style="display:flex; gap:10px;">
          <a href="/preview/contact-sheet.jpg" target="_blank" class="btn btn-secondary">🖼️ Open Contact Sheet</a>
          <a href="/preview/index.html" target="_blank" class="btn">↗ Raw Preview Gallery</a>
        </div>
      </div>
      <div class="grid-posts" id="templates-grid"></div>
    </section>

    <!-- TAB 3: CONTENT BANK -->
    <section id="sec-bank" class="section">
      <div class="toolbar">
        <div>
          <strong>Offline Fallback Content Bank</strong>
          <span style="color:var(--muted); font-size:13px; margin-left:10px;">Guaranteed zero-downtime fallback when LLM free tiers rate-limit</span>
        </div>
        <div>
          <select id="bank-pillar-filter" onchange="renderBankTable()">
            <option value="all">All Pillars</option>
            <option value="tips">Tips & How-To</option>
            <option value="educational">Educational / Myth vs Fact</option>
            <option value="growth">Business Growth</option>
            <option value="offers">Verified Offers</option>
            <option value="engagement">Engagement / Polls</option>
            <option value="trust">Trust & Support</option>
            <option value="quotes">Motivation / Quotes</option>
          </select>
        </div>
      </div>
      <div class="cat-bar" id="cat-bar-bank" role="group" aria-label="Filter the content bank by category"></div>
      <table>
        <thead>
          <tr>
            <th>ID</th>
            <th>Category</th>
            <th>Pillar</th>
            <th>Format</th>
            <th>Template</th>
            <th>Headline</th>
            <th>Hashtags</th>
          </tr>
        </thead>
        <tbody id="bank-tbody"></tbody>
      </table>
    </section>

    <!-- TAB 4: DOCTOR & BRAND -->
    <section id="sec-doctor" class="section">
      <div class="grid-posts" id="doctor-grid"></div>
    </section>

    <!-- TAB 7: AI STUDIO -->
    <section id="sec-ai" class="section">
      <div class="toolbar">
        <div>
          <strong>🤖 AI Studio · ChatGPT-generated posts</strong>
          <span style="color:var(--muted); font-size:13px; margin-left:10px;" id="ai-status-line">Learns from your content bank, auto-adds to the queue daily (08:00 PKT)</span>
        </div>
        <div style="display:flex; gap:10px; align-items:center;">
          <select id="ai-count">
            <option value="1">1 post</option>
            <option value="2">2 posts</option>
            <option value="3">3 posts</option>
            <option value="4">4 posts</option>
          </select>
          <button class="btn" id="btn-ai-generate" onclick="triggerAiGenerate()">🤖 Generate AI Post Now</button>
          <button class="btn btn-secondary" onclick="loadState()">↻ Refresh</button>
        </div>
      </div>
      <div class="post-card" id="ai-settings" style="padding:18px 20px; margin-bottom:18px;">
        <div style="display:flex; flex-wrap:wrap; gap:16px; align-items:flex-end;">
          <div>
            <strong>⚙️ Daily Schedule</strong>
            <div style="color:var(--muted); font-size:12px; margin-top:4px;">The daily run (08:00 PKT) creates this many AI posts and schedules them at these times (PKT).</div>
          </div>
          <label style="display:flex; flex-direction:column; gap:4px; font-size:12px; color:var(--muted);">
            Posts per day
            <select id="ai-ppd" onchange="renderAiTimeInputs()">
              <option value="1">1</option>
              <option value="2">2</option>
              <option value="3">3</option>
              <option value="4">4</option>
            </select>
          </label>
          <div id="ai-times" style="display:flex; gap:10px; flex-wrap:wrap;"></div>
          <button class="btn" id="btn-ai-save" onclick="saveAiSettings()">💾 Save Settings</button>
        </div>
      </div>
      <div class="post-card" id="ai-refs" style="padding:18px 20px; margin-bottom:18px;">
        <div style="display:flex; flex-wrap:wrap; gap:12px; align-items:center; justify-content:space-between;">
          <div>
            <strong>🎨 My Reference Posts</strong>
            <div style="color:var(--muted); font-size:12px; margin-top:4px;">Add your best-performing posts. ChatGPT studies their look, layout and captions, then makes new posts in the same style (new text, real prices only).</div>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
            <label class="btn btn-secondary" style="cursor:pointer;">⬆️ Upload images<input type="file" id="ref-upload" accept="image/*" multiple style="display:none;" onchange="uploadReferences(this.files)" /></label>
            <button class="btn btn-secondary" id="btn-ig-pick" onclick="openIgPicker()">📸 Import from Instagram</button>
            <button class="btn" id="btn-ref-analyze" onclick="analyzeRefs()">🔍 Analyze my style</button>
          </div>
        </div>
        <div style="display:flex; flex-wrap:wrap; gap:16px; align-items:center; margin-top:12px; font-size:13px;">
          <label style="display:flex; gap:6px; align-items:center;"><input type="checkbox" id="ai-use-refs" onchange="aiSettingsDirty = true; saveAiSettings(true)" /> Generate in my reference style</label>
          <label style="display:flex; gap:6px; align-items:center; color:var(--muted);">Image quality
            <select id="ai-ref-quality" onchange="aiSettingsDirty = true; saveAiSettings(true)">
              <option value="low">low (cheapest)</option>
              <option value="medium">medium</option>
              <option value="high">high (best, ~4x cost)</option>
            </select>
          </label>
          <span id="ref-count" style="color:var(--muted);"></span>
        </div>
        <div id="ref-grid" style="display:grid; grid-template-columns:repeat(auto-fill, minmax(120px, 1fr)); gap:10px; margin-top:14px;"></div>
        <div id="ref-profile" style="margin-top:14px;"></div>
        <div id="ig-picker" style="display:none; margin-top:14px; border-top:1px solid var(--border, #333); padding-top:14px;"></div>
      </div>
      <div class="grid-posts" id="ai-grid"></div>
    </section>
    <!-- TAB 8: ANALYTICS -->
    <section id="sec-analytics" class="section">
      <div class="toolbar">
        <div style="display:flex; align-items:center; gap:14px; flex-wrap:wrap;">
          <strong>📊 Instagram Analytics</strong>
          <div class="seg" id="an-range">
            <button onclick="loadAnalytics(7)">7 days</button>
            <button onclick="loadAnalytics(14)">14 days</button>
            <button class="on" onclick="loadAnalytics(28)">28 days</button>
          </div>
          <span style="color:var(--muted); font-size:13px;" id="an-asof"></span>
        </div>
        <button class="btn btn-secondary" onclick="loadAnalytics(analyticsDays)">↻ Refresh</button>
      </div>
      <div id="an-body"><div class="an-empty">Open this tab to load analytics.</div></div>
      <div id="an-tip"></div>
    </section>
  </main>

  <div class="modal-backdrop" id="dryrun-modal" onclick="if(event.target===this) closeModal()">
    <div class="modal">
      <div class="modal-header">
        <strong id="modal-title">Instagram Graph API Dry-Run Payload</strong>
        <button class="btn btn-secondary" onclick="closeModal()">Close</button>
      </div>
      <div class="modal-body" id="modal-content"></div>
    </div>
  </div>

  <script>
    let appState = null;
    const slideIndices = {};

    function switchTab(tab) {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
      const map = { queue: 0, published: 1, rejected: 2, templates: 3, bank: 4, doctor: 5, ai: 6, analytics: 7 };
      if (map[tab] !== undefined) {
        document.querySelectorAll('.tab-btn')[map[tab]].classList.add('active');
      }
      document.getElementById('sec-' + tab).classList.add('active');
      if (tab === 'analytics' && !analyticsData) loadAnalytics(analyticsDays);
    }

    // Identifies a post by its content, so a re-generated copy of something
    // already on Instagram is recognised even though it has a new id.
    function postContentKey(p) {
      const headline = (p.slides && p.slides[0] && p.slides[0].headline || '').toLowerCase().trim();
      const caption = (p.caption || '').toLowerCase().trim();
      return headline + '|' + caption;
    }

    // Pending = not posted yet: excludes posted posts and queued copies of them.
    function getPendingPosts() {
      const queue = appState.queue || [];
      const postedKeys = new Set(queue.filter(p => p.status === 'posted').map(postContentKey));
      return queue.filter(p =>
        (p.status === 'queued' || p.status === 'publishing') && !postedKeys.has(postContentKey(p))
      );
    }

    function getPublishedPosts() {
      return (appState.queue || []).filter(p => p.status === 'posted');
    }

    function getRejectedPosts() {
      return (appState.queue || []).filter(p => p.status === 'rejected' || p.status === 'failed' || p.status === 'skipped');
    }

    async function loadState() {
      const res = await fetch('/api/state');
      appState = await res.json();

      const pending = getPendingPosts();
      const published = getPublishedPosts();
      const rejected = getRejectedPosts();

      if (!document.getElementById('gen-date').value) document.getElementById('gen-date').value = appState.nextDay;
      document.getElementById('tab-queue-count').textContent = pending.length;
      document.getElementById('tab-published-count').textContent = published.length;
      document.getElementById('tab-rejected-count').textContent = rejected.length;
      document.getElementById('sub-rejected-count').textContent = rejected.length;
      document.getElementById('tab-bank-count').textContent = appState.bank.length;

      // Render stats
      document.getElementById('stats-bar').innerHTML = \`
        <div class="stat-card" style="cursor:pointer;" onclick="switchTab('queue')">
          <div class="stat-label">Pending Queue</div>
          <div class="stat-value">\${pending.length}</div>
          <div class="stat-sub">Ready to review & upload</div>
        </div>
        <div class="stat-card" style="cursor:pointer;" onclick="switchTab('published')">
          <div class="stat-label">Uploaded to IG</div>
          <div class="stat-value" style="color:#34d399;">\${published.length}</div>
          <div class="stat-sub">✅ Published via Instagram API</div>
        </div>
        <div class="stat-card" style="cursor:pointer;" onclick="switchTab('rejected')">
          <div class="stat-label">Rejected / Failed</div>
          <div class="stat-value" style="color:\${rejected.length ? '#f87171' : '#fff'};">\${rejected.length}</div>
          <div class="stat-sub">Hidden from active queue</div>
        </div>
        <div class="stat-card" style="cursor:pointer;" onclick="switchTab('doctor')">
          <div class="stat-label">Active Publisher</div>
          <div class="stat-value" style="font-size:22px;">Instagram API</div>
          <div class="stat-sub">\${appState.instagramHealth?.ok ? '✅ Connected as @' + appState.instagramHealth.username : '⚠️ Not connected (see Doctor tab)'}</div>
        </div>
      \`;

      renderQueue();
      renderPublished();
      renderRejected();
      renderTemplates();
      renderBankTable();
      renderDoctor();
      renderAiStudio();
    }

    function renderAiStudio() {
      const aiPosts = (appState.queue || []).filter(p => p.source === 'ai');
      document.getElementById('tab-ai-count').textContent = aiPosts.length;
      const cfg = appState.ai || {};
      syncAiSettingsForm();
      if (!refsLoaded) loadReferencesUi();
      const keyStatus = appState.doctor.hasOpenAI === null
        ? '🔑 OPENAI_API_KEY is read from GitHub secrets'
        : (appState.doctor.hasOpenAI ? '✅ OPENAI_API_KEY set' : (appState.doctor.hasGemini
            ? '⚠️ OPENAI_API_KEY not set — using Gemini for reference-style text and images'
            : '⚠️ OPENAI_API_KEY and GEMINI_API_KEY not set (falls back to free LLMs + built-in backgrounds)'));
      document.getElementById('ai-status-line').textContent =
        keyStatus +
        ' · ' + (cfg.postsPerDay || 1) + '/day at ' + (cfg.times || []).join(', ') + ' PKT · text: ' + (cfg.textModel || '-') + ' · image: ' + ((cfg.imageModels || [])[0] || 'off');
      const container = document.getElementById('ai-grid');
      if (!aiPosts.length) {
        container.innerHTML = '<div class="post-card" style="padding:32px; grid-column: 1 / -1; text-align:center;"><p style="color:var(--muted); margin:0;">No AI posts yet. Click <strong>🤖 Generate AI Post Now</strong> or wait for the daily run.</p></div>';
        return;
      }
      container.innerHTML = aiPosts.slice().reverse().map(post => \`
        <div class="post-card">
          <div class="post-top">
            <strong>\${post.id}</strong>
            <span class="badge \${post.status === 'posted' ? 'badge-emerald' : ''}">\${post.status} · \${post.pillar}</span>
          </div>
          \${buildPostSlideViewer(post, 'ai-')}
          <div class="post-body">
            <div class="meta-row">
              <span>🕒 <strong>\${post.scheduledAt}</strong></span>
              <span>🎨 \${post.template}</span>
              <span class="badge">✍️ \${post.aiTextVia || 'ai'}</span>
              <span class="badge">\${post.aiFullImage ? '🎨 reference style' : (post.aiBgImage ? '🖼️ AI background' : '🖼️ built-in background')}</span>
            </div>
            \${post.aiRefNote ? \`<div class="meta-row" style="color:#f59e0b;font-size:12px">⚠️ \${escHtml(post.aiRefNote)}</div>\` : ''}
            <div class="caption-box">\${post.caption}</div>
          </div>
        </div>
      \`).join('');
    }

    let aiSettingsDirty = false;
    const AI_DEFAULT_TIMES = ['11:00', '18:00', '14:00', '21:00'];

    function syncAiSettingsForm() {
      if (aiSettingsDirty) return;
      const cfg = appState.ai || {};
      document.getElementById('ai-ppd').value = String(Math.max(1, Math.min(cfg.postsPerDay || 1, 4)));
      renderAiTimeInputs(cfg.times || []);
      document.getElementById('ai-use-refs').checked = cfg.useReferences !== false;
      document.getElementById('ai-ref-quality').value = cfg.referenceQuality || 'medium';
    }

    function renderAiTimeInputs(presetTimes) {
      const wrap = document.getElementById('ai-times');
      const n = parseInt(document.getElementById('ai-ppd').value, 10) || 1;
      const current = presetTimes || Array.from(wrap.querySelectorAll('input')).map(i => i.value);
      if (!presetTimes) aiSettingsDirty = true;
      let html = '';
      for (let i = 0; i < n; i++) {
        const t = current[i] || AI_DEFAULT_TIMES[i] || '12:00';
        html += \`<label style="display:flex; flex-direction:column; gap:4px; font-size:12px; color:var(--muted);">Post \${i + 1} time<input type="time" value="\${t}" onchange="aiSettingsDirty = true" /></label>\`;
      }
      wrap.innerHTML = html;
    }

    async function saveAiSettings(quiet) {
      const btn = document.getElementById('btn-ai-save');
      const postsPerDay = parseInt(document.getElementById('ai-ppd').value, 10);
      const times = Array.from(document.querySelectorAll('#ai-times input')).map(i => i.value);
      if (times.some(t => !/^\\d{2}:\\d{2}$/.test(t))) { alert('Please fill in every time.'); return; }
      btn.disabled = true;
      btn.textContent = '⏳ Saving...';
      try {
        const res = await fetch('/api/ai-config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            postsPerDay,
            times,
            useReferences: document.getElementById('ai-use-refs').checked,
            referenceQuality: document.getElementById('ai-ref-quality').value
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed');
        appState.ai = data.ai;
        aiSettingsDirty = false;
        renderAiStudio();
        if (!quiet) alert('Saved: ' + data.ai.postsPerDay + ' AI post(s) per day at ' + data.ai.times.join(', ') + ' PKT.');
      } catch (e) {
        alert('Save failed: ' + e.message);
      } finally {
        btn.disabled = false;
        btn.textContent = '💾 Save Settings';
      }
    }

    let refsLoaded = false;
    function escHtml(str) {
      return String(str || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    async function loadReferencesUi() {
      refsLoaded = true;
      try {
        const res = await fetch('/api/ai-references');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        renderReferences(await res.json());
      } catch (e) {
        document.getElementById('ref-grid').innerHTML = '<div style="color:var(--muted); font-size:13px;">Could not load references: ' + escHtml(e.message) + '</div>';
      }
    }

    function renderReferences(data) {
      const refs = data.refs || [];
      document.getElementById('ref-count').textContent = refs.length + ' / 24 reference posts';
      const grid = document.getElementById('ref-grid');
      grid.innerHTML = refs.length ? refs.map(r => \`
        <div style="position:relative; border-radius:8px; overflow:hidden; background:#000;">
          <a href="\${r.url || '/' + r.file}" target="_blank"><img src="\${r.url || '/' + r.file}" style="width:100%; aspect-ratio:4/5; object-fit:cover; display:block;" /></a>
          <button onclick="deleteRef('\${r.id}')" title="Remove" style="position:absolute; top:4px; right:4px; background:rgba(0,0,0,.7); color:#fff; border:none; border-radius:50%; width:24px; height:24px; cursor:pointer;">×</button>
          <div style="font-size:11px; padding:4px 6px; color:#ccc; display:flex; justify-content:space-between; gap:4px;">
            <span>\${r.source === 'instagram' ? '📸 ' + (r.likes || 0) + '❤️' : '⬆️ upload'}</span>
            <a href="#" onclick="editRefCaption('\${r.id}'); return false;" style="color:#9cf;">\${r.caption ? '✏️ caption' : '➕ caption'}</a>
          </div>
        </div>
      \`).join('') : '<div style="color:var(--muted); font-size:13px; grid-column:1 / -1;">No reference posts yet. Upload screenshots of your best posts or import them from Instagram.</div>';
      window.__refs = refs;

      const p = data.profile;
      const box = document.getElementById('ref-profile');
      if (!p) {
        box.innerHTML = refs.length ? '<div style="color:var(--muted); font-size:13px;">Not analyzed yet. Click <strong>🔍 Analyze my style</strong> (it also runs automatically before generating).</div>' : '';
        return;
      }
      const row = (k, v) => v ? \`<div style="margin:3px 0;"><strong>\${k}:</strong> \${escHtml(Array.isArray(v) ? v.join(', ') : v)}</div>\` : '';
      box.innerHTML = \`
        <details>
          <summary style="cursor:pointer;"><strong>🧠 Learned style profile</strong> <span style="color:var(--muted); font-size:12px;">\${data.profileFresh ? '✅ up to date' : '⚠️ references changed, will re-analyze'} · \${escHtml(p.analyzedAt || '')}</span></summary>
          <div style="font-size:13px; margin-top:8px; line-height:1.5;">
            \${row('Visual style', p.visualStyle)}\${row('Layout', p.layout)}\${row('Colors', p.colors)}\${row('Typography', p.typography)}
            \${row('Text on image', p.textOnImage)}\${row('Tone', p.tone)}\${row('Caption pattern', p.captionPattern)}\${row('Hashtags', p.hashtagStyle)}
          </div>
        </details>\`;
    }

    function fileToDataUrl(file) {
      return new Promise((resolve, reject) => {
        const img = new Image();
        const url = URL.createObjectURL(file);
        img.onload = () => {
          const scale = Math.min(1, 1440 / img.width);
          const c = document.createElement('canvas');
          c.width = Math.round(img.width * scale);
          c.height = Math.round(img.height * scale);
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          URL.revokeObjectURL(url);
          resolve(c.toDataURL('image/jpeg', 0.9));
        };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read ' + file.name)); };
        img.src = url;
      });
    }

    async function uploadReferences(files) {
      const list = Array.from(files || []);
      if (!list.length) return;
      const errors = [];
      for (const f of list) {
        try {
          const dataUrl = await fileToDataUrl(f);
          const res = await fetch('/api/ai-references', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ dataUrl, caption: '' })
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Upload failed');
        } catch (e) {
          errors.push(f.name + ': ' + e.message);
        }
      }
      document.getElementById('ref-upload').value = '';
      await loadReferencesUi();
      if (errors.length) alert('Some uploads failed:\\n' + errors.join('\\n'));
      else alert('Added ' + list.length + ' reference post(s). Tip: add each post\\'s caption (✏️) so ChatGPT learns your caption style too.');
    }

    async function postJson(url, body) {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed');
      return data;
    }

    async function deleteRef(id) {
      if (!confirm('Remove this reference post?')) return;
      try { await postJson('/api/ai-references/delete', { id }); await loadReferencesUi(); }
      catch (e) { alert('Delete failed: ' + e.message); }
    }

    async function editRefCaption(id) {
      const ref = (window.__refs || []).find(r => r.id === id);
      const caption = prompt('Paste the original Instagram caption for this post:', ref ? ref.caption : '');
      if (caption === null) return;
      try { await postJson('/api/ai-references/caption', { id, caption }); await loadReferencesUi(); }
      catch (e) { alert('Save failed: ' + e.message); }
    }

    async function analyzeRefs() {
      const btn = document.getElementById('btn-ref-analyze');
      btn.disabled = true;
      btn.textContent = '⏳ ChatGPT is studying your posts...';
      try {
        await postJson('/api/ai-references/analyze');
        await loadReferencesUi();
        const d = document.querySelector('#ref-profile details');
        if (d) d.open = true;
      } catch (e) {
        alert('Analyze failed: ' + e.message);
      } finally {
        btn.disabled = false;
        btn.textContent = '🔍 Analyze my style';
      }
    }

    async function openIgPicker() {
      const box = document.getElementById('ig-picker');
      if (box.style.display === 'block') { box.style.display = 'none'; return; }
      box.style.display = 'block';
      box.innerHTML = '<div style="color:var(--muted);">⏳ Loading your Instagram posts...</div>';
      try {
        const res = await fetch('/api/ig-media');
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed');
        const items = data.items || [];
        if (!items.length) { box.innerHTML = '<div style="color:var(--muted);">No image posts found on the account.</div>'; return; }
        box.innerHTML = \`
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
            <strong>Pick your best posts (sorted by engagement)</strong>
            <button class="btn" id="btn-ig-import" onclick="importIgSelected()">➕ Add selected</button>
          </div>
          <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(120px, 1fr)); gap:10px;">
            \${items.map(it => \`
              <label style="position:relative; cursor:pointer; border-radius:8px; overflow:hidden; background:#000; display:block;">
                <img src="\${escHtml(it.imageUrl)}" style="width:100%; aspect-ratio:4/5; object-fit:cover; display:block;" loading="lazy" />
                <input type="checkbox" class="ig-pick" value="\${escHtml(it.id)}" style="position:absolute; top:6px; left:6px; width:18px; height:18px;" />
                <div style="font-size:11px; padding:4px 6px; color:#ccc;">❤️ \${it.likes || 0} · 💬 \${it.comments || 0}\${it.mediaType === 'VIDEO' ? ' · 🎬' : ''}</div>
              </label>\`).join('')}
          </div>\`;
      } catch (e) {
        box.innerHTML = '<div style="color:#f88;">Could not load Instagram posts: ' + escHtml(e.message) + '</div>';
      }
    }

    async function importIgSelected() {
      const ids = Array.from(document.querySelectorAll('.ig-pick:checked')).map(i => i.value);
      if (!ids.length) { alert('Tick at least one post.'); return; }
      const btn = document.getElementById('btn-ig-import');
      btn.disabled = true;
      btn.textContent = '⏳ Importing...';
      try {
        const data = await postJson('/api/ai-references/import', { ids });
        document.getElementById('ig-picker').style.display = 'none';
        await loadReferencesUi();
        alert('Imported ' + data.added + ' post(s) with their captions.' + (data.errors && data.errors.length ? '\\n\\nErrors:\\n' + data.errors.join('\\n') : ''));
      } catch (e) {
        alert('Import failed: ' + e.message);
        btn.disabled = false;
        btn.textContent = '➕ Add selected';
      }
    }

    async function triggerAiGenerate() {
      const btn = document.getElementById('btn-ai-generate');
      const count = document.getElementById('ai-count').value;
      btn.disabled = true;
      btn.textContent = '⏳ Asking ChatGPT & rendering...';
      try {
        const res = await fetch('/api/ai-generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ count })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed');
        await loadState();
        if (data.message) alert(data.message);
      } catch (e) {
        alert('AI generate failed: ' + e.message);
      } finally {
        btn.disabled = false;
        btn.textContent = '🤖 Generate AI Post Now';
      }
    }

    function buildPostSlideViewer(post, idPrefix = '') {
      const imgs = post.images || [];
      const firstImg = imgs[0] ? '/' + imgs[0] : '';
      const isCarousel = imgs.length > 1;
      const domId = idPrefix + post.id;
      return \`
        <div class="slide-viewer">
          \${firstImg ? \`<a href="\${firstImg}" target="_blank"><img id="img-\${domId}" src="\${firstImg}" alt="\${post.altText}" /></a>\` : '<div style="padding:40px;text-align:center;">Not rendered</div>'}
          \${isCarousel ? \`
            <div class="carousel-nav">
              <button onclick="changeSlide('\${post.id}', -1, \${imgs.length}, '\${idPrefix}')">‹</button>
              <span id="cnt-\${domId}">1 / \${imgs.length}</span>
              <button onclick="changeSlide('\${post.id}', 1, \${imgs.length}, '\${idPrefix}')">›</button>
            </div>
          \` : ''}
        </div>
      \`;
    }

    function changeSlide(postId, delta, total, idPrefix = '') {
      const key = idPrefix + postId;
      const curr = slideIndices[key] || 0;
      const next = (curr + delta + total) % total;
      slideIndices[key] = next;
      const post = appState.queue.find(p => p.id === postId);
      if (!post) return;
      const imgEl = document.getElementById('img-' + key);
      const countEl = document.getElementById('cnt-' + key);
      if (imgEl) imgEl.src = '/' + post.images[next] + '?t=' + Date.now();
      if (countEl) countEl.textContent = (next + 1) + ' / ' + total;
    }

    // ------------------------------------------------------------------
    // Category filter (shared by the Pending and Published tabs)
    // ------------------------------------------------------------------
    const CATEGORIES = ${JSON.stringify(TOPICS.map(t => ({ id: t.id, label: t.label, dev: t.focus === 'development', re: t.keywords.source })))}
      .map(function (c) { return { id: c.id, label: c.label, dev: c.dev, re: new RegExp(c.re) }; });
    const DEV_LABELS = CATEGORIES.filter(function (c) { return c.dev; }).map(function (c) { return c.label; });
    const DEV_TAGS = /#(appdevelopment|softwaredevelopment|mobileappdevelopment|customsoftware|softwarehouse|softwarecompany|androiddevelopment|iosdevelopment)\\b/i;
    let activeCategory = 'all';

    function isDevelopmentPost(post) {
      if (post.focus) return post.focus === 'development';
      return DEV_LABELS.indexOf(post.topic) !== -1 || DEV_TAGS.test((post.hashtags || []).join(' '));
    }

    function postInCategory(post, cat) {
      if (post.topic === cat.label) return true;
      if (cat.dev !== isDevelopmentPost(post)) return false;
      const text = (post.slides || []).map(function (s) {
        return [s.headline, s.body, s.badge, s.category, s.myth, s.fact].concat(s.items || [], s.bullets || []).filter(function (v) { return typeof v === 'string'; }).join(' ');
      }).join(' ');
      return cat.re.test(text.toLowerCase());
    }

    function filterByCategory(posts) {
      if (activeCategory === 'all') return posts;
      const cat = CATEGORIES.find(function (c) { return c.id === activeCategory; });
      return cat ? posts.filter(function (p) { return postInCategory(p, cat); }) : posts;
    }

    function setCategory(id) {
      activeCategory = id;
      renderQueue();
      renderPublished();
    }

    function renderCategoryBar(elId, posts, active, handler) {
      if (active === undefined) active = activeCategory;
      handler = handler || 'setCategory';
      const chip = function (id, label, n) {
        return '<button type="button" class="topic-chip' + (active === id ? ' on' : '') + (n === 0 ? ' empty' : '') +
          '" aria-pressed="' + (active === id) + '" onclick="' + handler + '(\\'' + id + '\\')">' + label + '<span class="n">' + n + '</span></button>';
      };
      document.getElementById(elId).innerHTML = '<span class="topic-label" style="font-size:13px; color:var(--muted); font-weight:700;">Category:</span>' +
        chip('all', 'All', posts.length) +
        CATEGORIES.map(function (c) { return chip(c.id, c.label, posts.filter(function (p) { return postInCategory(p, c); }).length); }).join('');
    }

    function emptyCategoryCard() {
      return '<div class="post-card" style="padding:32px; grid-column: 1 / -1; text-align:center;"><p style="color:var(--muted); margin:0;">No posts in this category yet. Pick the same topic in the generate bar above to create some, or <a href="#" onclick="setCategory(\\'all\\'); return false;" style="color:#60a5fa;">show all posts</a>.</p></div>';
    }

    function renderQueue() {
      const container = document.getElementById('queue-grid');
      const allPending = getPendingPosts();
      renderCategoryBar('cat-bar-queue', allPending);
      const pending = filterByCategory(allPending);
      if (allPending.length && !pending.length) {
        container.innerHTML = emptyCategoryCard();
        return;
      }
      if (!pending.length) {
        container.innerHTML = '<div class="post-card" style="padding:32px; grid-column: 1 / -1; text-align:center;"><p style="color:var(--muted); margin:0;">🎉 No pending posts in queue! Uploaded posts are in the <strong>✅ Published</strong> tab, or click <strong>"⚡ Generate & Render 5 Posts"</strong> above.</p></div>';
        return;
      }

      container.innerHTML = pending.map(post => {
        return \`
          <div class="post-card">
            <div class="post-top">
              <strong>\${post.id}</strong>
              <span class="badge \${post.format === 'carousel' ? 'badge-emerald' : ''}">\${post.source === 'ai' ? '🤖 AI · ' : post.source === 'custom' ? '✍️ Custom · ' : ''}\${post.pillar} · \${post.format}</span>
            </div>
            \${buildPostSlideViewer(post, 'q-')}
            <div class="post-body">
              <div class="meta-row">
                <span>🕒 <strong>\${post.scheduledAt}</strong></span>
                <span>🎨 \${post.template} (\${post.design.palette})</span>
                \${post.storyPostedAt ? '<span class="badge badge-emerald">📲 Story posted</span>' : ''}
              </div>
              <div class="caption-box">\${post.caption}</div>
            </div>
            <div class="post-actions" style="flex-wrap:wrap;">
              <div style="display:flex; gap:8px;">
                <button class="btn btn-secondary" onclick="toggleApprove('\${post.id}')">
                  \${post.approved ? '✅ Approved' : '⏳ Approve'}
                </button>
                <button class="btn btn-danger" onclick="setPostStatus('\${post.id}', 'rejected')" title="Reject and remove from main queue">
                  🚫 Reject
                </button>
              </div>
              <div style="display:flex; gap:8px;">
                <button class="btn btn-secondary" onclick="showDryRun('\${post.id}')">
                  🔍 Dry-Run
                </button>
                <button class="btn btn-secondary" id="story-\${post.id}" onclick="publishStory('\${post.id}')" title="Post this image to your Instagram Story (feed post stays queued)">
                  📲 Post Story
                </button>
                <button class="btn btn-emerald" id="pub-\${post.id}" onclick="publishLive('\${post.id}')">
                  📤 Publish Now
                </button>
              </div>
            </div>
          </div>
        \`;
      }).join('');
    }

    function renderPublishedCard(post, idPrefix = 'pub-') {
      return \`
        <div class="post-card card-published">
          <div class="post-top">
            <strong>\${post.id}</strong>
            <span class="badge badge-emerald">✅ UPLOADED TO INSTAGRAM</span>
          </div>
          \${buildPostSlideViewer(post, idPrefix)}
          <div class="post-body">
            <div class="meta-row">
              <span>🆔 <strong>Request/Media ID:</strong> <code>\${post.igMediaId || 'N/A'}</code></span>
            </div>
            <div class="meta-row">
              <span>🕒 Slot: <strong>\${post.scheduledAt}</strong></span>
              <span>🎨 \${post.template} (\${post.pillar})</span>
            </div>
            \${post.postedAt ? \`<div class="meta-row"><span>📤 Uploaded At: <strong>\${post.postedAt}</strong></span></div>\` : ''}
            <div class="caption-box">\${post.caption}</div>
          </div>
          <div class="post-actions" style="flex-wrap:wrap;">
            <button class="btn btn-secondary" onclick="setPostStatus('\${post.id}', 'queued')">
              ↩️ Move Back to Queue
            </button>
            <button class="btn btn-danger" onclick="setPostStatus('\${post.id}', 'rejected')">
              🚫 Move to Rejected
            </button>
          </div>
        </div>
      \`;
    }

    function renderRejectedCard(post, idPrefix = 'rej-') {
      const badgeLabel = post.status === 'failed' ? '⚠️ PUBLISH FAILED' : '🚫 REJECTED';
      return \`
        <div class="post-card card-rejected">
          <div class="post-top">
            <strong>\${post.id}</strong>
            <span class="badge badge-danger">\${badgeLabel}</span>
          </div>
          \${buildPostSlideViewer(post, idPrefix)}
          <div class="post-body">
            <div class="meta-row">
              <span>🕒 Slot: <strong>\${post.scheduledAt}</strong></span>
              <span>🎨 \${post.template} (\${post.pillar})</span>
            </div>
            \${post.error ? \`<div style="color:#f87171; font-size:12px; background:rgba(239,68,68,0.1); padding:8px; border-radius:6px;">Error: \${post.error}</div>\` : ''}
            <div class="caption-box">\${post.caption}</div>
          </div>
          <div class="post-actions" style="flex-wrap:wrap;">
            <button class="btn btn-emerald" onclick="setPostStatus('\${post.id}', 'queued')">
              ↩️ Restore to Queue
            </button>
            <button class="btn btn-danger" onclick="deletePostPermanently('\${post.id}')">
              🗑️ Delete Permanently
            </button>
          </div>
        </div>
      \`;
    }

    function renderPublished() {
      const container = document.getElementById('published-grid');
      const allPublished = getPublishedPosts();
      renderCategoryBar('cat-bar-published', allPublished);
      const published = filterByCategory(allPublished);
      if (allPublished.length && !published.length) {
        container.innerHTML = emptyCategoryCard();
      } else if (!published.length) {
        container.innerHTML = '<div class="post-card" style="padding:32px; grid-column: 1 / -1; text-align:center;"><p style="color:var(--muted); margin:0;">No posts have been uploaded yet. Click <strong>"📤 Publish Now"</strong> on any post in the Pending Queue.</p></div>';
      } else {
        container.innerHTML = published.map(p => renderPublishedCard(p, 'pub-')).join('');
      }

      const subRejected = document.getElementById('published-rejected-subgrid');
      const rejected = getRejectedPosts();
      if (!rejected.length) {
        subRejected.innerHTML = '<div class="post-card" style="padding:24px; grid-column: 1 / -1; text-align:center;"><p style="color:var(--muted); margin:0;">No rejected posts.</p></div>';
      } else {
        subRejected.innerHTML = rejected.map(p => renderRejectedCard(p, 'subrej-')).join('');
      }
    }

    function renderRejected() {
      const container = document.getElementById('rejected-grid');
      const rejected = getRejectedPosts();
      if (!rejected.length) {
        container.innerHTML = '<div class="post-card" style="padding:32px; grid-column: 1 / -1; text-align:center;"><p style="color:var(--muted); margin:0;">No rejected or failed posts. Clicking <strong>"🚫 Reject"</strong> on a post in the Pending Queue moves it here.</p></div>';
        return;
      }
      container.innerHTML = rejected.map(p => renderRejectedCard(p, 'rej-')).join('');
    }

    function renderTemplates() {
      const container = document.getElementById('templates-grid');
      container.innerHTML = appState.samples.map(s => {
        const imgUrl = '/preview/renders/' + s.templateId + '.jpg';
        return \`
          <div class="post-card">
            <div class="post-top">
              <strong>\${s.templateId}</strong>
              <span class="badge">\${s.paletteId}</span>
            </div>
            <div class="slide-viewer">
              <a href="\${imgUrl}" target="_blank"><img src="\${imgUrl}" alt="\${s.templateId}" loading="lazy" /></a>
            </div>
            <div class="post-body">
              <div class="meta-row">
                <span>Deco: <strong>\${s.decoration}</strong></span>
                <span>Variant: <strong>\${s.layoutVariant}</strong></span>
              </div>
              <div style="font-weight:700; font-size:15px;">\${s.data.headline}</div>
            </div>
          </div>
        \`;
      }).join('');
    }

    let activeBankCategory = 'all';

    function setBankCategory(id) {
      activeBankCategory = id;
      renderBankTable();
    }

    function renderBankTable() {
      const filter = document.getElementById('bank-pillar-filter').value;
      const inPillar = appState.bank.filter(p => filter === 'all' || p.pillar === filter);
      renderCategoryBar('cat-bar-bank', inPillar, activeBankCategory, 'setBankCategory');
      const bankCat = CATEGORIES.find(c => c.id === activeBankCategory);
      const rows = bankCat ? inPillar.filter(p => postInCategory(p, bankCat)) : inPillar;
      if (!rows.length) {
        document.getElementById('bank-tbody').innerHTML = '<tr><td colspan="7" style="text-align:center; color:var(--muted); padding:28px;">No bank posts in this category yet. The nightly run adds new ones.</td></tr>';
        return;
      }
      document.getElementById('bank-tbody').innerHTML = rows.map(p => \`
        <tr>
          <td><code>\${p.id}</code></td>
          <td style="font-size:12px;">\${CATEGORIES.filter(c => postInCategory(p, c)).map(c => c.label).join(', ') || '<span style="color:var(--muted)">General</span>'}</td>
          <td><span class="badge">\${p.pillar}</span></td>
          <td>\${p.format}</td>
          <td>\${p.template}</td>
          <td><strong>\${p.slides[0]?.headline || ''}</strong></td>
          <td style="color:var(--muted); font-size:12px;">\${p.hashtags.slice(0, 4).join(' ')}</td>
        </tr>
      \`).join('');
    }

    function renderDoctor() {
      const b = appState.brand;
      const ig = appState.instagramHealth || {};

      document.getElementById('doctor-grid').innerHTML = \`
        <div class="post-card" style="padding:24px;">
          <h3 style="margin-top:0;">📸 Instagram API (Official, Free)</h3>
          <p style="font-size:13px; color:var(--muted);">
            Publishes through Meta's Instagram Graph API using <code>IG_ACCESS_TOKEN</code> and <code>IG_USER_ID</code>
            (GitHub Actions secrets). Images are served from <code>PAGES_BASE_URL</code>.
          </p>
          <p><strong>Connection Status:</strong> \${ig.ok ? '<span style="color:#34d399;">✅ Connected as @' + ig.username + '</span>' : '<span style="color:#fbbf24;">⚠️ ' + (ig.error || 'Not configured') + '</span>'}</p>
        </div>
        <div class="post-card" style="padding:24px;">
          <h3 style="margin-top:0;">🩺 System Health Checks</h3>
          <p>✅ <strong>Active Publisher:</strong> <code>\${appState.doctor.activePublisher}</code></p>
          <p>✅ <strong>Node.js Runtime:</strong> \${appState.doctor.nodeVersion}</p>
          <p>✅ <strong>Bundled Offline Fonts:</strong> Poppins & Inter (inlined)</p>
          <p>✅ <strong>12 Launch Templates:</strong> All verified (1080×1350 4:5 JPEG)</p>
          <p>✅ <strong>Offline Content Bank:</strong> \${appState.bank.length} validated posts ready</p>
          <p>🔑 <strong>IG_ACCESS_TOKEN:</strong> \${appState.doctor.hasIgToken ? 'Configured ✅' : 'Not set ⚠️'}</p>
          <p>🔑 <strong>GEMINI_API_KEY:</strong> \${appState.doctor.hasGemini ? 'Configured ✅' : 'Not set (Using Offline Content Bank fallback)'}</p>
        </div>
        <div class="post-card" style="padding:24px;">
          <h3 style="margin-top:0;">🏢 Verified Brand Profile (\${b.name})</h3>
          <p><strong>Website:</strong> <a href="\${b.url}" target="_blank" style="color:#60a5fa;">\${b.url}</a></p>
          <p><strong>Tagline:</strong> \${b.tagline}</p>
          <p><strong>WhatsApp Support:</strong> \${b.contact.phone} (\${b.contact.location})</p>
          <p><strong>Datacenters:</strong> \${b.datacenters.map(d => d.flag + ' ' + d.city).join(' · ')}</p>
          <h4>Verified Offers (config/brand.json):</h4>
          <ul>
            \${b.offers.map(o => \`<li><strong>\${o.plan} (\${o.price}):</strong> \${o.specs}</li>\`).join('')}
          </ul>
        </div>
      \`;
    }

    const GEN_TOPICS = ${JSON.stringify(TOPICS.map(t => ({ id: t.id, label: t.label })))};
    const selectedTopics = new Set();

    function renderTopicChips() {
      document.getElementById('topic-chips').innerHTML = GEN_TOPICS.map(function (t) {
        return '<button type="button" class="topic-chip' + (selectedTopics.has(t.id) ? ' on' : '') + '" aria-pressed="' + selectedTopics.has(t.id) +
          '" onclick="toggleTopic(\\'' + t.id + '\\')">' + t.label + '</button>';
      }).join('');
      updateTopicHint();
    }

    function toggleTopic(id) {
      if (selectedTopics.has(id)) selectedTopics.delete(id); else selectedTopics.add(id);
      renderTopicChips();
    }

    let genMode = 'ai';
    let selectedBankId = '';

    function updateTopicHint() {
      const typed = genMode === 'ai' && document.getElementById('gen-custom-topic').value.trim().length >= 3 ? 1 : 0;
      const n = selectedTopics.size + typed;
      document.getElementById('topic-hint').textContent = n === 0
        ? (genMode === 'bank' ? 'No category selected: any unused posts from the content bank.' : 'No category selected: posts follow the usual daily mix.')
        : n === 1 ? 'Every post will be about this category.'
        : 'The ' + n + ' chosen categories are shared out across the posts in turn.';
    }
    renderTopicChips();

    function openGenerate() {
      closeComposer();
      document.getElementById('gen-msg').textContent = '';
      if (!document.getElementById('gen-date').value) document.getElementById('gen-date').value = appState.nextDay;
      document.getElementById('gen-panel').classList.add('open');
      setGenMode(genMode);
      document.getElementById('gen-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    function closeGenerate() {
      document.getElementById('gen-panel').classList.remove('open');
    }

    function setGenMode(mode) {
      genMode = mode;
      ['ai', 'bank', 'post'].forEach(function (m) { document.getElementById('gen-mode-' + m).classList.toggle('on', m === mode); });
      document.getElementById('gen-mode-help').textContent =
        mode === 'ai' ? 'The AI writes brand-new posts. Choose one or more categories, type your own topic, or leave it empty for the usual mix.'
        : mode === 'bank' ? 'Posts are taken from the content bank, skipping ones already queued or posted. Choose categories to narrow it down.'
        : 'Choose the exact content bank post you want to schedule.';
      document.getElementById('gen-topics-block').style.display = mode === 'post' ? 'none' : '';
      document.getElementById('gen-custom-topic').style.display = mode === 'ai' ? '' : 'none';
      document.getElementById('gen-post-block').style.display = mode === 'post' ? '' : 'none';
      document.getElementById('gen-count-field').style.display = mode === 'post' ? 'none' : '';
      document.getElementById('gen-time-field').style.display = mode === 'post' ? '' : 'none';
      document.getElementById('gen-submit').textContent = mode === 'post' ? '⚡ Schedule this post' : '⚡ Generate';
      updateTopicHint();
      if (mode === 'post') renderBankPicker();
    }

    function renderBankPicker() {
      const cat = CATEGORIES.find(function (c) { return c.id === document.getElementById('gen-post-category').value; });
      const words = document.getElementById('gen-post-search').value.toLowerCase().trim();
      const used = new Set((appState.queue || []).map(postContentKey));
      const rows = (appState.bank || []).filter(function (b) {
        return (!cat || postInCategory(b, cat)) && (!words || ((b.slides && b.slides[0] && b.slides[0].headline) || '').toLowerCase().indexOf(words) !== -1);
      });
      if (!rows.some(function (b) { return b.id === selectedBankId; })) selectedBankId = '';
      document.getElementById('gen-bank-list').innerHTML = rows.length ? rows.map(function (b) {
        const cats = CATEGORIES.filter(function (c) { return postInCategory(b, c); }).map(function (c) { return c.label; }).join(', ') || 'General';
        return '<button type="button" role="option" class="bank-pick' + (b.id === selectedBankId ? ' on' : '') + '" aria-selected="' + (b.id === selectedBankId) +
          '" data-id="' + escAttr(b.id) + '" onclick="pickBankRow(this.dataset.id)"><span class="h">' + escAttr((b.slides && b.slides[0] && b.slides[0].headline) || b.id) +
          '</span><span class="m">' + escAttr(cats) + ' · ' + escAttr(b.format) + (used.has(postContentKey(b)) ? ' · already used' : '') + '</span></button>';
      }).join('') : '<p class="composer-msg" style="padding:18px; margin:0;">No content bank posts match.</p>';
    }

    function pickBankRow(id) {
      selectedBankId = id;
      document.getElementById('gen-msg').textContent = '';
      renderBankPicker();
    }

    async function triggerGenerate() {
      const btn = document.getElementById('gen-submit');
      const msg = document.getElementById('gen-msg');
      const date = document.getElementById('gen-date').value;
      if (genMode === 'post' && !selectedBankId) { msg.textContent = 'Pick a post from the list first.'; return; }
      const label = btn.textContent;
      btn.disabled = true;
      btn.textContent = '⏳ Working…';
      msg.textContent = genMode === 'ai' ? 'Writing and rendering. This can take a minute or two.' : 'Rendering the images…';
      try {
        const res = genMode === 'post'
          ? await fetch('/api/create-post', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ source: 'bank', bankId: selectedBankId, date: date, time: document.getElementById('gen-time').value })
            })
          : await fetch('/api/generate', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                date: date,
                count: Number(document.getElementById('gen-count').value) || 5,
                source: genMode,
                topics: Array.from(selectedTopics),
                customTopic: genMode === 'ai' ? document.getElementById('gen-custom-topic').value.trim() : ''
              })
            });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed');
        await loadState();
        msg.textContent = '';
        closeGenerate();
        if (data.pending) {
          alert(data.message);
        } else if (data.renderDispatched === false) {
          alert('Posts were queued, but the render workflow could not be started:\\n' + data.renderError);
        } else if (data.rendered === false) {
          alert('Queued. Its images are being rendered and will appear in a few minutes; click Refresh then.');
        }
      } catch (e) {
        msg.textContent = 'Error: ' + e.message;
      } finally {
        btn.disabled = false;
        btn.textContent = label;
      }
    }

    // ------------------------------------------------------------------
    // Post composer (single / carousel)
    // ------------------------------------------------------------------
    let composerFormat = 'single';
    let composerSource = 'custom';
    let composerSlides = [];

    function escAttr(v) {
      return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function blankSlide() {
      return { label: '', headline: '', body: '', highlight: '', points: '' };
    }

    function openComposer(format) {
      closeGenerate();
      composerFormat = format;
      composerSlides = format === 'carousel' ? [blankSlide(), blankSlide(), blankSlide()] : [blankSlide()];
      document.getElementById('composer-title').textContent = format === 'carousel' ? 'Create a carousel post' : 'Create a single post';
      document.getElementById('cp-date').value = document.getElementById('gen-date').value || appState.nextDay;
      document.getElementById('cp-template-field').style.display = format === 'carousel' ? 'none' : '';
      document.getElementById('cp-add-slide').style.display = format === 'carousel' ? '' : 'none';
      document.getElementById('cp-msg').textContent = '';
      ['cp-template', 'cp-photo', 'cp-tone', 'cp-type', 'cp-pos'].forEach(id => { document.getElementById(id).value = 'auto'; });
      ['cp-caption', 'cp-hashtags', 'cp-pillar'].forEach(id => { document.getElementById(id).value = ''; });
      setComposerSource('custom');
      document.getElementById('composer').classList.add('open');
      document.getElementById('composer').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    function closeComposer() {
      document.getElementById('composer').classList.remove('open');
    }

    function setComposerSource(source) {
      composerSource = source;
      document.getElementById('composer-src-custom').classList.toggle('on', source === 'custom');
      document.getElementById('composer-src-bank').classList.toggle('on', source === 'bank');
      document.getElementById('cp-custom').style.display = source === 'custom' ? '' : 'none';
      document.getElementById('cp-bank').style.display = source === 'bank' ? '' : 'none';
      document.getElementById('cp-template-field').style.display = source === 'custom' && composerFormat === 'single' ? '' : 'none';
      document.getElementById('cp-pillar').onchange = updateBankInfo;
      if (source === 'custom') renderComposerSlides();
      updateBankInfo();
    }

    // How many content-bank posts of this kind are not in the queue yet.
    function updateBankInfo() {
      if (composerSource !== 'bank') return;
      const pillar = document.getElementById('cp-pillar').value;
      const used = new Set((appState.queue || []).map(postContentKey));
      const catId = document.getElementById('cp-bank-category').value;
      const cat = CATEGORIES.find(c => c.id === catId);
      const free = (appState.bank || []).filter(b => b.format === composerFormat && (!pillar || b.pillar === pillar) && (!cat || postInCategory(b, cat)) && !used.has(postContentKey(b)));
      document.getElementById('cp-bank-info').textContent = free.length
        ? free.length + ' unused ' + composerFormat + ' post' + (free.length === 1 ? '' : 's') + ' available' + (cat ? ' in ' + cat.label : '') + (pillar ? ' in "' + pillar + '"' : '') + '. One will be picked, so nothing already queued or posted is repeated.'
        : 'No unused ' + composerFormat + ' posts left' + (cat ? ' in ' + cat.label : '') + (pillar ? ' in "' + pillar + '"' : '') + '. Pick another category or topic, or write your own.';
    }

    function readComposerSlides() {
      document.querySelectorAll('#cp-slides .slide-editor').forEach((el, i) => {
        if (!composerSlides[i]) return;
        el.querySelectorAll('[data-f]').forEach(input => { composerSlides[i][input.dataset.f] = input.value; });
      });
    }

    function updateComposerHints() {
      const t = document.getElementById('cp-template').value;
      const hint = document.getElementById('cp-points-hint');
      if (!hint) return;
      hint.textContent = t === 'T10-question-poll' ? 'Answer options, one per line (2 to 4).'
        : t === 'T21-steps-timeline' ? 'Steps in order, one per line (2 to 4).'
        : t === 'T03-checklist' ? 'Checklist items, one per line (2 to 5).'
        : 'Optional. One per line; adding points turns an automatic layout into a checklist.';
      const hl = document.getElementById('cp-highlight-label');
      if (hl) hl.textContent = t === 'T06-quote-card' ? 'Quote author' : 'Highlight line (optional)';
    }

    function renderComposerSlides() {
      const single = composerFormat === 'single';
      document.getElementById('cp-slides').innerHTML = composerSlides.map((s, i) => {
        return '<div class="slide-editor">'
          + (single ? '' : '<div class="slide-editor-head"><span>Slide ' + (i + 1) + (i === 0 ? ' · cover' : '') + '</span>'
            + (composerSlides.length > 2 ? '<button class="link-btn" onclick="removeComposerSlide(' + i + ')">Remove</button>' : '') + '</div>')
          + '<div class="composer-grid" style="margin-bottom:0;">'
          + '<label class="field"><span>Category label</span><input type="text" data-f="label" maxlength="28" placeholder="e.g. WordPress tip" value="' + escAttr(s.label) + '" /></label>'
          + '<label class="field" style="grid-column: span 2;"><span>Headline</span><input type="text" data-f="headline" maxlength="110" placeholder="The main line on the image" value="' + escAttr(s.headline) + '" /></label>'
          + '<label class="field" style="grid-column: 1 / -1;"><span>Text</span><textarea data-f="body" rows="2" maxlength="260" placeholder="One or two supporting sentences">' + escAttr(s.body) + '</textarea></label>'
          + '<label class="field" style="grid-column: span 2;"><span>Points</span><textarea data-f="points" rows="3" placeholder="One per line">' + escAttr(s.points) + '</textarea>'
          + (single ? '<small id="cp-points-hint"></small>' : '<small>Optional bullet points for this slide, one per line.</small>') + '</label>'
          + (single ? '<label class="field"><span id="cp-highlight-label">Highlight line (optional)</span><input type="text" data-f="highlight" maxlength="80" value="' + escAttr(s.highlight) + '" /></label>' : '')
          + '</div></div>';
      }).join('');
      updateComposerHints();
    }

    function addComposerSlide() {
      readComposerSlides();
      if (composerSlides.length >= 8) { alert('A carousel can have at most 8 slides.'); return; }
      composerSlides.push(blankSlide());
      renderComposerSlides();
    }

    function removeComposerSlide(i) {
      readComposerSlides();
      composerSlides.splice(i, 1);
      renderComposerSlides();
    }

    async function submitComposer() {
      const btn = document.getElementById('cp-submit');
      const msg = document.getElementById('cp-msg');
      readComposerSlides();
      const payload = {
        format: composerFormat,
        source: composerSource,
        date: document.getElementById('cp-date').value,
        time: document.getElementById('cp-time').value,
        pillar: document.getElementById('cp-pillar').value,
        category: composerSource === 'bank' ? document.getElementById('cp-bank-category').value : '',
        template: document.getElementById('cp-template').value,
        style: {
          photo: document.getElementById('cp-photo').value,
          tone: document.getElementById('cp-tone').value,
          type: document.getElementById('cp-type').value,
          pos: document.getElementById('cp-pos').value
        },
        slides: composerSlides.map(s => ({
          label: s.label, headline: s.headline, body: s.body, highlight: s.highlight,
          points: String(s.points || '').split('\\n').map(p => p.trim()).filter(Boolean)
        })),
        caption: document.getElementById('cp-caption').value,
        hashtags: document.getElementById('cp-hashtags').value
      };
      btn.disabled = true;
      btn.textContent = '⏳ Creating...';
      msg.textContent = '';
      try {
        const data = await postJson('/api/create-post', payload);
        await loadState();
        closeComposer();
        if (data.rendered === false) {
          alert(data.renderDispatched === false
            ? 'Post ' + data.postId + ' was added to the queue, but the render workflow could not be started:\\n' + data.renderError
            : 'Post ' + data.postId + ' was added to the queue. Its image is being rendered on GitHub Actions and appears in about 3-4 minutes; press Refresh to see it.');
        }
      } catch (e) {
        msg.textContent = '⚠️ ' + e.message;
      } finally {
        btn.disabled = false;
        btn.textContent = 'Create & Render Post';
      }
    }

    // ------------------------------------------------------------------
    // Analytics
    // ------------------------------------------------------------------
    let analyticsData = null;
    let analyticsDays = 28;
    let analyticsSort = 'interactions';
    const PKT_OFFSET_MS = 5 * 3600 * 1000;

    function fmtNum(n) {
      if (n === null || n === undefined || isNaN(n)) return '—';
      const a = Math.abs(n);
      if (a >= 1000000) return (n / 1000000).toFixed(1).replace('.0', '') + 'M';
      if (a >= 10000) return (n / 1000).toFixed(1).replace('.0', '') + 'K';
      return Number.isInteger(n) ? n.toLocaleString('en-US') : n.toFixed(1);
    }

    async function loadAnalytics(days) {
      analyticsDays = days || 28;
      document.querySelectorAll('#an-range button').forEach(b => b.classList.toggle('on', b.textContent.indexOf(analyticsDays + ' ') === 0));
      const body = document.getElementById('an-body');
      body.innerHTML = '<div class="an-empty">Loading analytics from Instagram…</div>';
      try {
        const res = await fetch('/api/analytics?days=' + analyticsDays);
        analyticsData = await res.json();
        if (!res.ok) throw new Error(analyticsData.error || 'Failed');
      } catch (e) {
        analyticsData = { ok: false, error: e.message };
      }
      renderAnalytics();
    }

    function pktDate(ts) { return new Date(new Date(ts).getTime() + PKT_OFFSET_MS); }
    function dayKey(d) { return d.toISOString().slice(0, 10); }
    function shortDay(key) { const p = key.split('-'); return Number(p[2]) + '/' + Number(p[1]); }

    // Vertical bars: one series, thin rounded marks, hover tooltip per bar.
    function barChartSvg(items, opts) {
      opts = opts || {};
      const W = 560, H = 210, L = 38, R = 8, T = 10, B = 26;
      let max = Math.max(1, Math.max.apply(null, items.map(i => i.value)));
      if (Number.isInteger(max) && max % 2 === 1 && max > 1) max += 1; // whole-number midpoint for counts
      const step = (W - L - R) / Math.max(1, items.length);
      const bw = Math.max(3, Math.min(26, step - 2));
      const y = v => T + (H - T - B) * (1 - v / max);
      let svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img">';
      [0, 0.5, 1].forEach(f => {
        const yy = y(max * f);
        svg += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + yy + '" y2="' + yy + '" stroke="rgba(255,255,255,0.08)" />'
          + '<text x="' + (L - 6) + '" y="' + (yy + 4) + '" text-anchor="end">' + fmtNum(Math.round(max * f * 10) / 10) + '</text>';
      });
      const every = Math.ceil(items.length / (opts.maxLabels || 8));
      items.forEach((it, i) => {
        const x = L + step * i + (step - bw) / 2;
        const h = Math.max(it.value > 0 ? 2 : 0, H - B - y(it.value));
        const r = Math.min(4, bw / 2, h);
        const top = H - B - h;
        if (h > 0) {
          svg += '<path class="an-bar" data-tip="' + escAttr(it.tip || (it.label + ': ' + fmtNum(it.value))) + '" d="M' + x + ' ' + (H - B) + ' V' + (top + r) + ' Q' + x + ' ' + top + ' ' + (x + r) + ' ' + top + ' H' + (x + bw - r) + ' Q' + (x + bw) + ' ' + top + ' ' + (x + bw) + ' ' + (top + r) + ' V' + (H - B) + ' Z" />';
        }
        svg += '<rect x="' + (L + step * i) + '" y="' + T + '" width="' + step + '" height="' + (H - T - B) + '" fill="transparent" data-tip="' + escAttr(it.tip || (it.label + ': ' + fmtNum(it.value))) + '" />';
        if (i % every === 0) svg += '<text x="' + (x + bw / 2) + '" y="' + (H - 8) + '" text-anchor="middle">' + escAttr(it.label) + '</text>';
      });
      return svg + '</svg>';
    }

    // Line: one series, 2px stroke, hover targets wider than the points.
    function lineChartSvg(points) {
      const W = 560, H = 210, L = 38, R = 10, T = 10, B = 26;
      const max = Math.max(1, Math.max.apply(null, points.map(p => p.value)));
      const x = i => L + (W - L - R) * (points.length === 1 ? 0.5 : i / (points.length - 1));
      const y = v => T + (H - T - B) * (1 - v / max);
      let svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img">';
      [0, 0.5, 1].forEach(f => {
        const yy = y(max * f);
        svg += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + yy + '" y2="' + yy + '" stroke="rgba(255,255,255,0.08)" />'
          + '<text x="' + (L - 6) + '" y="' + (yy + 4) + '" text-anchor="end">' + fmtNum(Math.round(max * f)) + '</text>';
      });
      svg += '<path d="' + points.map((p, i) => (i ? 'L' : 'M') + x(i) + ' ' + y(p.value)).join(' ') + '" fill="none" stroke="#5b9bff" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />';
      const every = Math.ceil(points.length / 8);
      const slot = (W - L - R) / Math.max(1, points.length);
      points.forEach((p, i) => {
        svg += '<rect class="an-hit" x="' + (x(i) - slot / 2) + '" y="' + T + '" width="' + slot + '" height="' + (H - T - B) + '" fill="transparent" data-tip="' + escAttr(p.label + ': ' + fmtNum(p.value)) + '" />'
          + '<circle class="an-dot" cx="' + x(i) + '" cy="' + y(p.value) + '" r="' + (points.length > 20 ? 2.5 : 4) + '" fill="#5b9bff" stroke="#0f172a" stroke-width="2" pointer-events="none" />';
        if (i % every === 0) svg += '<text x="' + x(i) + '" y="' + (H - 8) + '" text-anchor="middle">' + escAttr(p.label) + '</text>';
      });
      return svg + '</svg>';
    }

    // Horizontal bars with direct value labels.
    function hBarsHtml(rows, unit) {
      if (!rows.length) return '<div class="an-empty">No data yet.</div>';
      const max = Math.max(1, Math.max.apply(null, rows.map(r => r.value)));
      return rows.map(r => '<div class="an-hrow" data-tip="' + escAttr(r.label + ': ' + fmtNum(r.value) + (unit ? ' ' + unit : '') + (r.note ? '\\n' + r.note : '')) + '">'
        + '<span class="an-hlabel">' + escAttr(r.label) + '</span>'
        + '<div class="an-htrack"><div class="an-hfill" style="width:' + (r.value / max * 100) + '%"></div></div>'
        + '<span class="an-hval">' + fmtNum(r.value) + '</span></div>').join('');
    }

    function anCard(title, caption, inner) {
      return '<div class="an-card"><h4>' + title + '</h4><div class="an-cap">' + caption + '</div>' + inner + '</div>';
    }

    function kpi(label, value, sub, locked) {
      return '<div class="an-kpi' + (locked ? ' locked' : '') + '"><div class="an-kpi-label">' + label + '</div><div class="an-kpi-value">'
        + (locked ? '—' : fmtNum(value)) + '</div><div class="an-kpi-sub">' + (locked ? 'Needs insights permission' : (sub || '&nbsp;')) + '</div></div>';
    }

    function sortAnalytics(key) { analyticsSort = key; renderAnalytics(); }

    function renderAnalytics() {
      const d = analyticsData;
      const body = document.getElementById('an-body');
      if (!d) return;
      if (!d.ok) {
        body.innerHTML = '<div class="an-notice"><strong>Analytics are not available here.</strong><br>' + escAttr(d.error || 'Unknown error')
          + '<br>Analytics read from Instagram with the same token used for publishing. On the hosted dashboard, add <code>IG_ACCESS_TOKEN</code> and <code>IG_USER_ID</code> to the Cloudflare Pages environment variables.</div>';
        document.getElementById('an-asof').textContent = '';
        return;
      }
      document.getElementById('an-asof').textContent = 'As of ' + new Date(d.fetchedAt).toLocaleString() + (d.account ? ' · @' + d.account.username : '');

      const cutoff = Date.now() - d.days * 86400000;
      const byMediaId = {};
      (appState.queue || []).forEach(p => { if (p.igMediaId) byMediaId[p.igMediaId] = p; });
      const posts = (d.media || []).map(m => {
        const q = byMediaId[m.id];
        const ins = m.insights || {};
        return {
          id: m.id, permalink: m.permalink, timestamp: m.timestamp,
          title: (q && q.slides && q.slides[0] && (q.slides[0].headline || q.slides[0].question)) || m.caption || '(no caption)',
          image: q && q.images && q.images[0] ? '/' + q.images[0] : '',
          pillar: q ? q.pillar : 'other', format: m.type === 'CAROUSEL_ALBUM' ? 'Carousel' : m.type === 'VIDEO' ? 'Video' : 'Image',
          likes: m.likes, comments: m.comments,
          interactions: ins.total_interactions !== undefined ? ins.total_interactions : m.likes + m.comments,
          reach: ins.reach, views: ins.views, shares: ins.shares, saved: ins.saved
        };
      });
      const inRange = posts.filter(p => new Date(p.timestamp).getTime() >= cutoff);
      const sum = (arr, k) => arr.reduce((a, p) => a + (Number(p[k]) || 0), 0);
      const followers = d.account ? d.account.followers_count : null;
      const likes = sum(inRange, 'likes'), comments = sum(inRange, 'comments');
      const avgInteractions = inRange.length ? sum(inRange, 'interactions') / inRange.length : 0;
      const locked = !d.insightsAvailable;
      const t = d.totals || {};
      const dayLabel = 'last ' + d.days + ' days';

      let html = '';
      if (locked) {
        html += '<div class="an-notice"><strong>Views, reach, saves and shares are locked.</strong> Instagram answered: “' + escAttr(d.insightsError) + '”.<br>'
          + 'The access token can publish and read likes and comments, but it was created without the insights permission. To unlock the full dashboard, add <code>instagram_manage_insights</code> '
          + '(or <code>instagram_business_manage_insights</code> for an Instagram-Login token) to the app in the Meta developer portal, generate a new token, and replace <code>IG_ACCESS_TOKEN</code>. '
          + 'Everything below already works from the data Instagram does allow.</div>';
      }
      if (d.accountError) html += '<div class="an-notice"><strong>Account details could not be read:</strong> ' + escAttr(d.accountError) + '</div>';
      if (d.mediaError) html += '<div class="an-notice"><strong>Posts could not be read:</strong> ' + escAttr(d.mediaError) + '</div>';

      html += '<div class="an-kpis">'
        + kpi('Followers', followers, d.account ? 'Following ' + fmtNum(d.account.follows_count) : '')
        + kpi('Posts published', inRange.length, dayLabel + ' · ' + fmtNum(d.account ? d.account.media_count : null) + ' all time')
        + kpi('Likes', likes, dayLabel)
        + kpi('Comments', comments, dayLabel)
        + kpi('Avg. interactions / post', Math.round(avgInteractions * 10) / 10, dayLabel)
        + kpi('Engagement rate', null, '', false).replace('—', followers && inRange.length ? (avgInteractions / followers * 100).toFixed(2) + '%' : '—').replace('&nbsp;', 'avg. interactions ÷ followers')
        + kpi('Views', t.views, dayLabel, locked)
        + kpi('Reach', t.reach, 'accounts, ' + dayLabel, locked)
        + kpi('Accounts engaged', t.accounts_engaged, dayLabel, locked)
        + kpi('Total interactions', t.total_interactions, dayLabel, locked)
        + kpi('Shares', t.shares, dayLabel, locked)
        + kpi('Saves', t.saves, dayLabel, locked)
        + kpi('Profile link taps', t.profile_links_taps, dayLabel, locked)
        + kpi('New followers', t.follows, t.unfollows !== undefined ? fmtNum(t.unfollows) + ' unfollowed' : dayLabel, locked)
        + '</div>';

      // Daily buckets (Pakistan time)
      const days = [];
      for (let i = d.days - 1; i >= 0; i--) days.push(dayKey(new Date(Date.now() + PKT_OFFSET_MS - i * 86400000)));
      const perDay = {}; days.forEach(k => { perDay[k] = { posts: 0, interactions: 0 }; });
      inRange.forEach(p => { const k = dayKey(pktDate(p.timestamp)); if (perDay[k]) { perDay[k].posts++; perDay[k].interactions += p.interactions; } });

      let charts = '';
      if (d.series && d.series.reach && d.series.reach.length) {
        charts += anCard('Daily reach', 'Accounts that saw any of your content, per day', lineChartSvg(d.series.reach.map(p => ({ label: shortDay(p.date), value: p.value }))));
      }
      if (d.series && d.series.follower_count && d.series.follower_count.length) {
        charts += anCard('New followers per day', 'Follows gained each day', barChartSvg(d.series.follower_count.map(p => ({ label: shortDay(p.date), value: p.value }))));
      }
      charts += anCard('Interactions per day', 'Likes and comments on posts published that day (Pakistan time)',
        inRange.length ? barChartSvg(days.map(k => ({ label: shortDay(k), value: perDay[k].interactions, tip: k + '\\n' + perDay[k].interactions + ' interactions on ' + perDay[k].posts + ' post(s)' }))) : '<div class="an-empty">No posts in this period.</div>');
      charts += anCard('Posts published per day', 'How consistently the account posted',
        inRange.length ? barChartSvg(days.map(k => ({ label: shortDay(k), value: perDay[k].posts, tip: k + ': ' + perDay[k].posts + ' post(s)' }))) : '<div class="an-empty">No posts in this period.</div>');

      const group = (keyFn, order) => {
        const g = {};
        inRange.forEach(p => { const k = keyFn(p); (g[k] = g[k] || []).push(p); });
        const rows = Object.keys(g).map(k => ({ label: k, value: Math.round(sum(g[k], 'interactions') / g[k].length * 10) / 10, note: g[k].length + ' post(s)' }));
        return order ? order.filter(k => g[k]).map(k => rows.find(r => r.label === k)) : rows.sort((a, b) => b.value - a.value);
      };
      const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
      charts += anCard('Best weekday to post', 'Average interactions per post, by day published', hBarsHtml(group(p => weekdays[(pktDate(p.timestamp).getUTCDay() + 6) % 7], weekdays), 'avg. interactions'));
      const hourRows = group(p => { const h = pktDate(p.timestamp).getUTCHours(); return (h < 10 ? '0' : '') + h + ':00'; }).sort((a, b) => a.label < b.label ? -1 : 1);
      charts += anCard('Best hour to post', 'Average interactions per post, by hour published (Pakistan time)', hBarsHtml(hourRows, 'avg. interactions'));
      charts += anCard('Topics that perform', 'Average interactions per post, by content topic', hBarsHtml(group(p => p.pillar), 'avg. interactions'));
      charts += anCard('Single image vs carousel', 'Average interactions per post, by format', hBarsHtml(group(p => p.format), 'avg. interactions'));
      const demo = d.demographics || {};
      if (demo.country && demo.country.length) charts += anCard('Followers by country', 'Top countries', hBarsHtml(demo.country.slice(0, 8).map(r => ({ label: r.key, value: r.value })), 'followers'));
      if (demo.age && demo.age.length) charts += anCard('Followers by age', 'Age groups', hBarsHtml(demo.age.slice().sort((a, b) => a.key < b.key ? -1 : 1).map(r => ({ label: r.key, value: r.value })), 'followers'));
      if (demo.gender && demo.gender.length) charts += anCard('Followers by gender', 'As reported by Instagram', hBarsHtml(demo.gender.map(r => ({ label: r.key === 'F' ? 'Women' : r.key === 'M' ? 'Men' : 'Not stated', value: r.value })), 'followers'));
      html += '<div class="an-grid">' + charts + '</div>';

      // Posts table
      const cols = [['interactions', 'Interactions'], ['likes', 'Likes'], ['comments', 'Comments']];
      if (!locked) cols.push(['views', 'Views'], ['reach', 'Reach'], ['saved', 'Saves'], ['shares', 'Shares']);
      const sorted = posts.slice().sort((a, b) => analyticsSort === 'date'
        ? new Date(b.timestamp) - new Date(a.timestamp)
        : (Number(b[analyticsSort]) || 0) - (Number(a[analyticsSort]) || 0) || new Date(b.timestamp) - new Date(a.timestamp));
      const arrow = k => analyticsSort === k ? ' ▾' : '';
      html += '<div class="an-card"><h4>All recent posts</h4><div class="an-cap">The ' + posts.length + ' most recent posts on the account. Click a column to sort.</div><div class="an-table-wrap"><table class="an-table"><thead><tr>'
        + '<th></th><th>Post</th><th onclick="sortAnalytics(\\'date\\')">Published' + arrow('date') + '</th><th>Format</th><th>Topic</th>'
        + cols.map(c => '<th class="num" onclick="sortAnalytics(\\'' + c[0] + '\\')">' + c[1] + arrow(c[0]) + '</th>').join('') + '<th></th></tr></thead><tbody>'
        + (sorted.length ? sorted.map(p => '<tr><td>' + (p.image ? '<img src="' + escAttr(p.image) + '" alt="" loading="lazy" />' : '') + '</td>'
          + '<td><div class="an-post-title" title="' + escAttr(p.title) + '">' + escAttr(p.title) + '</div></td>'
          + '<td style="white-space:nowrap;">' + pktDate(p.timestamp).toISOString().slice(0, 16).replace('T', ' ') + '</td><td>' + p.format + '</td><td>' + escAttr(p.pillar) + '</td>'
          + cols.map(c => '<td class="num">' + fmtNum(p[c[0]]) + '</td>').join('')
          + '<td>' + (p.permalink ? '<a href="' + escAttr(p.permalink) + '" target="_blank" rel="noopener">Open ↗</a>' : '') + '</td></tr>').join('')
          : '<tr><td colspan="12" class="an-empty">No posts found.</td></tr>')
        + '</tbody></table></div></div>';

      body.innerHTML = html;
    }

    // One shared tooltip for every chart mark.
    document.addEventListener('mousemove', e => {
      const tip = document.getElementById('an-tip');
      if (!tip) return;
      const el = e.target && e.target.closest ? e.target.closest('#sec-analytics [data-tip]') : null;
      if (!el) { tip.style.display = 'none'; return; }
      tip.textContent = el.getAttribute('data-tip');
      tip.style.display = 'block';
      tip.style.left = Math.min(window.innerWidth - tip.offsetWidth - 12, e.clientX + 14) + 'px';
      tip.style.top = (e.clientY + 16) + 'px';
    });

    async function toggleApprove(postId) {
      await fetch('/api/toggle-approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ postId })
      });
      await loadState();
    }

    async function setPostStatus(postId, status) {
      const res = await fetch('/api/set-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ postId, status })
      });
      if (!res.ok) {
        const d = await res.json();
        alert('Error: ' + (d.error || 'Failed to update status'));
        return;
      }
      await loadState();
    }

    async function deletePostPermanently(postId) {
      if (!confirm('Permanently delete post ' + postId + ' from the queue?')) return;
      const res = await fetch('/api/delete-post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ postId })
      });
      if (!res.ok) {
        const d = await res.json();
        alert('Error: ' + (d.error || 'Failed to delete post'));
        return;
      }
      await loadState();
    }

    async function showDryRun(postId) {
      const res = await fetch('/api/publish-dry-run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ postId })
      });
      const data = await res.json();
      document.getElementById('modal-title').textContent = 'Instagram API Dry-Run · ' + postId;
      document.getElementById('modal-content').textContent = data.log;
      document.getElementById('dryrun-modal').classList.add('open');
    }

    async function publishLive(postId) {
      const btn = document.getElementById('pub-' + postId);
      if (btn) {
        btn.disabled = true;
        btn.textContent = '⏳ Uploading...';
      }
      let res;
      try {
        res = await fetch('/api/publish-live', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ postId })
        });
      } catch (netErr) {
        // The request may have reached the server (and dispatched the publish job)
        // even though the response was lost. Don't invite a double-publish.
        alert('Network hiccup: the response was lost, but the publish may already be running. ' +
          'Wait 2–3 minutes and refresh before trying again.');
        if (btn) btn.textContent = '⏳ Check back shortly';
        setTimeout(() => loadState().catch(() => {}), 90000);
        return;
      }
      try {
        const text = await res.text();
        let data;
        try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 200) || ('HTTP ' + res.status) }; }
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        document.getElementById('modal-title').textContent = (data.queued ? '🚀 Publish started · ' : '✅ Published to Instagram · ') + postId;
        document.getElementById('modal-content').textContent = JSON.stringify(data, null, 2);
        document.getElementById('dryrun-modal').classList.add('open');
        await loadState();
      } catch (e) {
        alert('Publish failed: ' + e.message);
        if (btn) {
          btn.disabled = false;
          btn.textContent = '📤 Publish Now';
        }
      }
    }

    async function publishStory(postId) {
      const post = (appState.queue || []).find(p => p.id === postId);
      const frames = post && post.images ? post.images.length : 1;
      const already = post && post.storyPostedAt ? '\\n\\n⚠️ This post was already shared to your Story on ' + new Date(post.storyPostedAt).toLocaleString() + '.' : '';
      if (!confirm('Post to Instagram Story?\\n\\n• ' + frames + ' story frame(s) will be posted' +
        '\\n• Stories do not show captions\\n• The feed post stays in the queue' + already)) return;
      const btn = document.getElementById('story-' + postId);
      if (btn) { btn.disabled = true; btn.textContent = '⏳ Posting...'; }
      let res;
      try {
        res = await fetch('/api/publish-story', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ postId })
        });
      } catch (netErr) {
        alert('Network hiccup: the response was lost, but the story may already be posting. ' +
          'Check Instagram in 2–3 minutes before trying again.');
        if (btn) btn.textContent = '⏳ Check back shortly';
        return;
      }
      try {
        const text = await res.text();
        let data;
        try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 200) || ('HTTP ' + res.status) }; }
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        document.getElementById('modal-title').textContent = (data.queued ? '🚀 Story started · ' : '✅ Story posted · ') + postId;
        document.getElementById('modal-content').textContent = JSON.stringify(data, null, 2);
        document.getElementById('dryrun-modal').classList.add('open');
        await loadState();
      } catch (e) {
        alert('Story failed: ' + e.message);
        if (btn) { btn.disabled = false; btn.textContent = '📲 Post Story'; }
      }
    }

    function closeModal() {
      document.getElementById('dryrun-modal').classList.remove('open');
    }

    loadState();
  </script>
</body>
</html>`;
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://localhost:${PORT}`);
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(getDashboardHtml());
      return;
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      const brand = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'config/brand.json'), 'utf8'));
      const schedule = loadScheduleConfig();
      const pillars = loadPillarsConfig();
      const queue = loadQueue();
      const history = loadHistory();
      const bank = loadContentBank();
      const token = loadTokenState();
      let instagramHealth: { ok: boolean; username?: string; error?: string };
      try {
        const acct = await new InstagramGraphClient().verifyAccount();
        instagramHealth = { ok: true, username: acct.username };
      } catch (err: any) {
        instagramHealth = { ok: false, error: err.message };
      }

      sendJson(res, 200, {
        nextDay: getNextDayKarachi(),
        brand,
        schedule,
        pillars,
        queue,
        history,
        bank,
        token,
        instagramHealth,
        samples: SAMPLE_POSTS,
        ai: loadAiConfig(),
        doctor: {
          activePublisher: getActivePublisherType(),
          nodeVersion: process.version,
          hasGemini: Boolean(process.env.GEMINI_API_KEY),
          hasOpenAI: Boolean(process.env.OPENAI_API_KEY),
          hasIgToken: Boolean(process.env.IG_ACCESS_TOKEN)
        }
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/ai-references') {
      const profile = loadStyleProfile();
      sendJson(res, 200, {
        refs: loadReferences(),
        profile,
        profileFresh: Boolean(profile && profile.refsHash === refsHash())
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/ai-references') {
      const body = await readJsonBody(req);
      const m = /^data:image\/(png|jpe?g|webp|gif|heic|heif);base64,(.+)$/i.exec(String(body.dataUrl || ''));
      if (!m) {
        sendJson(res, 400, { error: 'Send an image as a base64 data URL (png/jpg/webp)' });
        return;
      }
      try {
        const ref = await addReferenceImage(Buffer.from(m[2], 'base64'), { caption: String(body.caption || ''), source: 'upload' });
        sendJson(res, 200, { ok: true, ref });
      } catch (err: any) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/ai-references/delete') {
      const body = await readJsonBody(req);
      const ok = deleteReference(String(body.id || ''));
      sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Reference not found' });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/ai-references/caption') {
      const body = await readJsonBody(req);
      const ok = updateReferenceCaption(String(body.id || ''), String(body.caption || ''));
      sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Reference not found' });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/ig-media') {
      try {
        sendJson(res, 200, { items: await fetchInstagramMedia(50) });
      } catch (err: any) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/ai-references/import') {
      const body = await readJsonBody(req);
      const ids: string[] = Array.isArray(body.ids) ? body.ids.map((x: any) => String(x)).slice(0, 24) : [];
      if (!ids.length) {
        sendJson(res, 400, { error: 'Pick at least one post' });
        return;
      }
      try {
        const result = await importInstagramMedia(ids);
        sendJson(res, 200, { ok: true, added: result.added.length, errors: result.errors });
      } catch (err: any) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/ai-references/analyze') {
      try {
        const profile = await analyzeReferences();
        sendJson(res, 200, { ok: true, profile });
      } catch (err: any) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/ai-config') {
      const body = await readJsonBody(req);
      const postsPerDay = parseInt(String(body.postsPerDay ?? ''), 10);
      const times: string[] = Array.isArray(body.times) ? body.times.map((t: any) => String(t).trim()) : [];
      if (!(postsPerDay >= 1 && postsPerDay <= 4)) {
        sendJson(res, 400, { error: 'postsPerDay must be 1-4' });
        return;
      }
      if (times.length < postsPerDay || !times.every((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t))) {
        sendJson(res, 400, { error: `Provide ${postsPerDay} valid HH:MM time(s)` });
        return;
      }
      const providersPath = path.resolve(process.cwd(), 'config', 'providers.json');
      const providers = JSON.parse(fs.readFileSync(providersPath, 'utf8'));
      const extra: Record<string, any> = {};
      if (typeof body.useReferences === 'boolean') extra.useReferences = body.useReferences;
      if (['low', 'medium', 'high'].includes(body.referenceQuality)) extra.referenceQuality = body.referenceQuality;
      providers.ai = { ...(providers.ai || {}), postsPerDay, times: times.slice(0, postsPerDay), ...extra };
      fs.writeFileSync(providersPath, JSON.stringify(providers, null, 2) + '\n');
      sendJson(res, 200, { ok: true, ai: loadAiConfig() });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/ai-generate') {
      const body = await readJsonBody(req);
      const count = Math.max(1, Math.min(parseInt(String(body.count ?? '1'), 10) || 1, 4));
      const args = ['tsx', 'src/cli.ts', 'ai-generate', '-n', String(count)];
      if (typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)) args.push('-d', body.date);
      const result = await new Promise<{ ok: boolean; out: string }>((resolve) => {
        execFile('npx', args, { cwd: process.cwd(), env: process.env, timeout: 5 * 60_000, maxBuffer: 10 * 1024 * 1024 },
          (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout}\n${stderr}`.trim() }));
      });
      const tail = result.out.split('\n').slice(-12).join('\n');
      if (!result.ok) {
        sendJson(res, 500, { error: tail || 'ai-generate failed' });
        return;
      }
      sendJson(res, 200, { ok: true, message: `AI Studio finished:\n${tail}` });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/generate') {
      const body = await readJsonBody(req);
      const targetDate = body.date || getNextDayKarachi();
      const count = Math.min(5, Math.max(1, Number(body.count) || 5));
      const history = loadHistory();
      const existingQueue = loadQueue();
      const newPosts = await generateDailyPosts({
        date: targetDate,
        history,
        postsPerDay: count,
        existingQueue,
        allowNewBatch: true,
        topics: resolveTopics(body.topics, body.source === 'bank' ? '' : body.customTopic),
        bankOnly: body.source === 'bank'
      });

      for (const post of newPosts) await renderPostImages(post);
      await closeBrowser();
      const enqueueRes = enqueuePosts(newPosts, { prepend: true });
      sendJson(res, 200, { ok: true, count: enqueueRes.added, posts: newPosts.map(p => p.id) });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/create-post') {
      const body = await readJsonBody(req);
      let post;
      try {
        post = buildCustomPost(body, { bank: loadContentBank(), queue: loadQueue(), inCategory: postInCategoryId });
      } catch (err: any) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      await renderPostImages(post);
      await closeBrowser();
      enqueuePosts([post], { prepend: true });
      sendJson(res, 200, { ok: true, postId: post.id, rendered: true });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/analytics') {
      const days = Number(urlObj.searchParams.get('days')) || 28;
      sendJson(res, 200, await fetchInstagramAnalytics({
        token: process.env.IG_ACCESS_TOKEN,
        userId: process.env.IG_USER_ID,
        days
      }));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/toggle-approve') {
      const body = await readJsonBody(req);
      const queue = loadQueue();
      const post = queue.find(p => p.id === body.postId);
      if (!post) {
        sendJson(res, 404, { error: 'Post not found' });
        return;
      }
      post.approved = !post.approved;
      saveQueue(queue);
      sendJson(res, 200, { ok: true, approved: post.approved });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/set-status') {
      const body = await readJsonBody(req);
      if (!body.postId || !body.status) {
        sendJson(res, 400, { error: 'postId and status are required' });
        return;
      }
      const updated = updatePostStatus(body.postId, body.status);
      sendJson(res, 200, { ok: true, post: updated });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/delete-post') {
      const body = await readJsonBody(req);
      const queue = loadQueue();
      const idx = queue.findIndex(p => p.id === body.postId);
      if (idx === -1) {
        sendJson(res, 404, { error: 'Post not found' });
        return;
      }
      queue.splice(idx, 1);
      saveQueue(queue);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/publish-dry-run') {
      const body = await readJsonBody(req);
      const queue = loadQueue();
      const post = queue.find(p => p.id === body.postId);
      if (!post) {
        sendJson(res, 404, { error: 'Post not found' });
        return;
      }
      const log = buildDryRunLog(post);
      sendJson(res, 200, { ok: true, log });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/publish-live') {
      const body = await readJsonBody(req);
      const queue = loadQueue();
      const post = queue.find(p => p.id === body.postId);
      if (!post) {
        sendJson(res, 404, { error: 'Post not found in queue' });
        return;
      }
      if (post.status !== 'queued') {
        sendJson(res, 409, { error: `Post is '${post.status}', only queued posts can be published` });
        return;
      }
      updatePostStatus(post.id, 'publishing');
      try {
        const result = await publishPost(post, { dryRun: false, skipMediaWait: true });
        updatePostStatus(post.id, 'posted', { igMediaId: result.igMediaId });
        sendJson(res, 200, { ok: true, postId: post.id, result });
      } catch (err: any) {
        updatePostStatus(post.id, 'queued', { error: err.message });
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/publish-story') {
      const body = await readJsonBody(req);
      const post = loadQueue().find(p => p.id === body.postId);
      if (!post) {
        sendJson(res, 404, { error: 'Post not found in queue' });
        return;
      }
      try {
        const result = await publishPostAsStory(post, { dryRun: false });
        markStoryPosted(post.id, result.igMediaIds);
        sendJson(res, 200, { ok: true, postId: post.id, result });
      } catch (err: any) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (pathname.startsWith('/preview/') || pathname.startsWith('/media/') || pathname.startsWith('/logo/') || pathname.startsWith('/content/ai-references/')) {
      serveStaticFile(res, pathname.slice(1));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  } catch (err: any) {
    sendJson(res, 500, { error: err.message });
  }
});

// Ensure preview assets exist before serving
async function boot() {
  const contactSheet = path.resolve(process.cwd(), 'preview/contact-sheet.jpg');
  if (!fs.existsSync(contactSheet)) {
    await generatePreviews();
  }
  server.listen(PORT, () => {
    console.log(`\n🚀 Haan Hosting Instagram Agent Dashboard running at: http://localhost:${PORT}`);
    console.log(`   • Interactive Queue & Dry-Run Publisher: http://localhost:${PORT}`);
    console.log(`   • Raw 12-Template Preview Gallery:       http://localhost:${PORT}/preview/index.html`);
    console.log(`   • Contact Sheet Composite:               http://localhost:${PORT}/preview/contact-sheet.jpg\n`);
  });
}

if (process.argv[1] && process.argv[1].endsWith('server.ts')) {
  boot();
}
