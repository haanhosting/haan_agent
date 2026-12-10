import fs from 'fs';
import path from 'path';
import { chromium, Browser, Page } from 'playwright';
import sharp from 'sharp';
import { compileTemplate } from './templateCompiler.js';
import { TEXT_FIT_SCRIPT } from './textFit.js';
import { Palette, getPaletteById, generatePalette, formatCssVariables } from './palette.js';

let sharedBrowser: Browser | null = null;
let cachedBundledCss: string | null = null;
let cachedLogoDataUri: string | null = null;
const cachedBgDataUris: Record<string, string> = {};

const LEGACY_BG_NAMES = [
  'bg-datacenter',
  'bg-globe-network',
  'bg-forex-chart',
  'bg-cyber-shield',
  'bg-cloud-matrix'
];

function getLogoDataUri(): string {
  if (cachedLogoDataUri) return cachedLogoDataUri;
  const circleLogoPath = path.resolve(process.cwd(), 'templates/_shared/logo-circle.png');
  const mainLogoPath = path.resolve(process.cwd(), 'logo/logo.png');
  const fallbackLogoPath = path.resolve(process.cwd(), 'templates/_shared/logo.png');

  const chosen = fs.existsSync(circleLogoPath)
    ? circleLogoPath
    : fs.existsSync(mainLogoPath)
      ? mainLogoPath
      : fallbackLogoPath;

  if (fs.existsSync(chosen)) {
    cachedLogoDataUri = `data:image/png;base64,${fs.readFileSync(chosen).toString('base64')}`;
  } else {
    cachedLogoDataUri = '';
  }
  return cachedLogoDataUri;
}

/** Cheap integer hash so one post seed yields several independent design choices. */
export function mixSeed(seed: number, salt: number): number {
  let x = ((seed >>> 0) ^ Math.imul(salt + 1, 0x9e3779b9)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

/**
 * Background photo library: templates/_shared/backgrounds/photos/<category>-<id>.jpg
 * Categories: work (desks, laptops), city (skylines, streets), light (abstract).
 * Drop more JPEGs in the folder with one of those prefixes to extend it.
 */
let cachedPhotoList: string[] | null = null;
function listBackgroundPhotos(): string[] {
  if (cachedPhotoList === null) {
    const dir = path.resolve(process.cwd(), 'templates/_shared/backgrounds/photos');
    cachedPhotoList = fs.existsSync(dir)
      ? fs.readdirSync(dir).filter(f => /\.(jpe?g|png|webp)$/i.test(f)).sort()
      : [];
  }
  return cachedPhotoList;
}

const CITY_TOPICS = /forex|trad|mt4|mt5|broker|latency|slippage|global|location|datacenter|data center|uptime|network|gbps|ddos|business|brand|grow|customer|shop|\brdp\b/;
const WORK_TOPICS = /wordpress|website|site|domain|dns|ssl|cpanel|php|code|developer|launch|backup|plugin|email|cms|server|vps|hosting|\bapps?\b|software|develop|mobile|android|\bios\b|design|startup/;

/** Picks a photo that suits the post's topic; the seed decides which one. */
export function pickBackgroundPhoto(topicText: string, seed: number, forcedCategory?: string): string | null {
  const photos = listBackgroundPhotos();
  if (!photos.length) return null;
  if (forcedCategory && photos.some(f => f.startsWith(`${forcedCategory}-`))) {
    const forced = photos.filter(f => f.startsWith(`${forcedCategory}-`));
    return forced[mixSeed(seed, 0) % forced.length];
  }
  const text = topicText.toLowerCase();
  const category = CITY_TOPICS.test(text) ? 'city' : WORK_TOPICS.test(text) ? 'work' : null;
  // Abstract "light" photos suit any topic, so they join every pool.
  const pool = category
    ? photos.filter(f => f.startsWith(`${category}-`) || f.startsWith('light-'))
    : photos;
  const list = pool.length ? pool : photos;
  return list[mixSeed(seed, 0) % list.length];
}

function getBgDataUri(topicText: string, seed = 1000, forcedCategory?: string): string {
  const photo = pickBackgroundPhoto(topicText, seed, forcedCategory);
  const bgPath = photo
    ? path.resolve(process.cwd(), 'templates/_shared/backgrounds/photos', photo)
    : path.resolve(
        process.cwd(),
        'templates/_shared/backgrounds',
        `${LEGACY_BG_NAMES[Math.abs(seed) % LEGACY_BG_NAMES.length]}.jpg`
      );
  if (cachedBgDataUris[bgPath]) return cachedBgDataUris[bgPath];
  const uri = fileToDataUri(bgPath);
  if (uri) cachedBgDataUris[bgPath] = uri;
  return uri || '';
}

function getBundledCss(): string {
  if (cachedBundledCss) return cachedBundledCss;

  const baseCssPath = path.resolve(process.cwd(), 'templates/_shared/base.css');
  const inlinedFontsPath = path.resolve(process.cwd(), 'templates/_shared/fonts/fonts-inlined.css');

  let baseCss = fs.readFileSync(baseCssPath, 'utf8');
  let fontsCss = '';
  if (fs.existsSync(inlinedFontsPath)) {
    fontsCss = fs.readFileSync(inlinedFontsPath, 'utf8');
  } else {
    const regularFontsPath = path.resolve(process.cwd(), 'templates/_shared/fonts/fonts.css');
    if (fs.existsSync(regularFontsPath)) {
      fontsCss = fs.readFileSync(regularFontsPath, 'utf8');
    }
  }

  baseCss = baseCss.replace(/@import\s+url\(['\"][^'\"]+fonts\.css['\"]\);?/, fontsCss);
  cachedBundledCss = baseCss;
  return cachedBundledCss;
}

let cachedCleanCss: string | null = null;
function getCleanThemeCss(): string {
  if (cachedCleanCss === null) {
    const p = path.resolve(process.cwd(), 'templates/_shared/clean-theme.css');
    cachedCleanCss = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  }
  return cachedCleanCss;
}

const BRAND_MARK_HTML = '<div class="brand-mark"><img src="{{logoDataUri}}" alt="" /><span>Haan Hosting</span></div>';

// Minimal chrome: a small signature and plain category text on top, the web
// address at the bottom. Which parts show where is decided by the hdr-* class.
const CLEAN_HEADER = `<div class="label">${BRAND_MARK_HTML}<span class="tag">{{label}}</span></div>`;
const CLEAN_FOOTER =
  '<div class="footer clean-footer">' +
  BRAND_MARK_HTML +
  '<span class="tag">{{label}}</span>' +
  '<span class="site">{{cta}}</span>' +
  '{{#if slideCounter}}<span class="counter">{{slideCounter}}</span>{{/if}}' +
  '</div>';

/**
 * Optional per-post overrides of the seed-derived design (set from the dashboard's
 * post composer). Anything left out keeps its automatic, seed-derived value.
 */
export interface DesignStyle {
  /** Colour tone 0-5 (see clean-theme.css). */
  tone?: number;
  /** Headline type style 0-2. */
  type?: number;
  /** Text position 0-2 (centre, bottom, top). */
  pos?: number;
  /** Header arrangement 0-2. */
  hdr?: number;
  /** Background photo category: work, city or light. */
  photo?: string;
}

function pickAxis(override: unknown, seed: number, salt: number, count: number): number {
  const n = Number(override);
  return override !== undefined && override !== null && override !== '' && Number.isInteger(n) && n >= 0 && n < count
    ? n
    : mixSeed(seed, salt) % count;
}

/** Design classes derived from the post seed, so consecutive posts don't share a frame. */
export function getDesignClasses(seed: number, style: DesignStyle = {}): string {
  return [
    'clean',
    `tone-${pickAxis(style.tone, seed, 1, 6)}`,
    `shade-${mixSeed(seed, 2) % 3}`,
    `hdr-${pickAxis(style.hdr, seed, 3, 3)}`,
    `type-${pickAxis(style.type, seed, 4, 3)}`,
    `pos-${pickAxis(style.pos, seed, 5, 3)}`
  ].join(' ');
}

export async function getBrowser(): Promise<Browser> {
  if (!sharedBrowser) {
    sharedBrowser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--font-render-hinting=none']
    });
  }
  return sharedBrowser;
}

export async function closeBrowser(): Promise<void> {
  if (sharedBrowser) {
    await sharedBrowser.close();
    sharedBrowser = null;
  }
}

export interface RenderOptions {
  templateId: string;
  paletteId?: string;
  seed?: number;
  decoration?: string;
  layoutVariant?: number;
  data: Record<string, any>;
  outputPath: string;
  /** Optional custom background (e.g. AI-generated), repo-relative or absolute path. */
  bgImagePath?: string | null;
  /** Optional overrides of the seed-derived design (tone, type, position, photo). */
  style?: DesignStyle | null;
}

function fileToDataUri(filePath: string): string | null {
  try {
    const abs = path.isAbsolute(filePath) ? filePath : path.resolve(process.cwd(), filePath);
    if (!fs.existsSync(abs)) return null;
    const ext = path.extname(abs).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    return `data:${mime};base64,${fs.readFileSync(abs).toString('base64')}`;
  } catch {
    return null;
  }
}

export async function renderSlide(options: RenderOptions): Promise<string> {
  const {
    templateId,
    paletteId = 'deep-violet',
    seed = 1000,
    decoration = 'none',
    layoutVariant = 0,
    data,
    outputPath,
    bgImagePath
  } = options;
  const style: DesignStyle = options.style || {};

  const templateDir = path.resolve(process.cwd(), 'templates', templateId);
  const templateHtmlPath = path.join(templateDir, 'template.html');

  if (!fs.existsSync(templateHtmlPath)) {
    throw new Error(`Template not found at ${templateHtmlPath}`);
  }

  let rawHtml = fs.readFileSync(templateHtmlPath, 'utf8');

  // Inline bundled base.css and fonts
  const bundledCss = getBundledCss();
  rawHtml = rawHtml.replace(
    /<link\s+rel=["']stylesheet["']\s+href=["'][^"']*base\.css["']\s*\/?>/i,
    `<style>\n${bundledCss}\n</style>`
  );

  // Inject low-opacity background image layer into templates that don't explicitly declare it
  if (!rawHtml.includes('class="bg-image-layer"')) {
    rawHtml = rawHtml.replace(
      /(<div\s+class=["'][^"']*canvas[^"']*["'][^>]*>)/i,
      `$1\n    <div class="bg-image-layer" style="{{bgImageStyle}}"></div>\n    <div class="bg-vignette-layer"></div>`
    );
  }

  // Minimal brand header and footer (replace each template's own label/footer)
  rawHtml = rawHtml.replace(/<div class="label">{{label}}<\/div>/g, CLEAN_HEADER);
  rawHtml = rawHtml.replace(
    /<div class="footer">[\s\S]*?<\/div>(?=\s*<\/div>\s*<\/body>)/,
    CLEAN_FOOTER
  );

  // Clean theme: design classes on the canvas, theme CSS after the template's own styles
  rawHtml = rawHtml.replace(
    /(<div\s+class=["'])([^"']*\bcanvas\b[^"']*)(["'][^>]*>)/i,
    `$1$2 ${getDesignClasses(seed, style)}$3`
  );
  rawHtml = rawHtml.replace(/<\/head>/i, `<style>\n${getCleanThemeCss()}\n</style>\n</head>`);

  // Resolve palette
  let palette: Palette;
  if (paletteId && paletteId.startsWith('dyn-')) {
    palette = generatePalette(seed);
  } else {
    palette = getPaletteById(paletteId);
  }

  // Resolve optional subtle flat decoration
  let decorationStyle = '';
  if (decoration && decoration !== 'none') {
    const shapePath = path.resolve(process.cwd(), 'templates/_shared/shapes', `${decoration}.svg`);
    if (fs.existsSync(shapePath)) {
      const svgBase64 = fs.readFileSync(shapePath).toString('base64');
      decorationStyle = `background-image: url('data:image/svg+xml;base64,${svgBase64}');`;
    }
  }

  const logoDataUri = getLogoDataUri();
  const topicText = [data.label, data.badge, data.category, data.headline, data.question].filter(Boolean).join(' ');
  const bgDataUri = (bgImagePath && fileToDataUri(bgImagePath)) || getBgDataUri(topicText, seed, style.photo);
  const bgImageStyle = bgDataUri ? `background-image: url('${bgDataUri}');` : '';

  // Normalize options array for T10 poll pills
  const pillOptions: string[] = Array.isArray(data.options)
    ? data.options.map((opt: any) => (typeof opt === 'string' ? opt : opt.text || `${opt.letter}. ${opt.text}`))
    : [];

  // Normalize bentoItems for T16
  const bentoItems: string[] = Array.isArray(data.bentoItems)
    ? data.bentoItems
    : Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.specs)
        ? data.specs.slice(0, 4)
        : [
            '10 Gbps Dedicated Port Speed',
            'Enterprise NVMe Gen4 Storage',
            'USA, UK LD4 & Singapore Nodes',
            '24/7 WhatsApp Support in PK'
          ];

  // Prepare template variables supporting all 24 templates
  const templateVars: Record<string, any> = {
    ...data,
    variantClass: `variant-${layoutVariant}`,
    cssVariables: formatCssVariables(palette),
    decorationStyle,
    logoDataUri,
    bgImageStyle,
    label: data.label || data.badge || data.category || 'Haan Hosting',
    subline: data.subline || data.body || '',
    question: data.question || data.headline || '',
    pillOptions,
    bentoItems,
    beforeText: data.beforeText || data.myth || 'Crowded shared CPUs, random downtime, and slow page loads during traffic spikes.',
    afterText: data.afterText || data.fact || 'Isolated NVMe Cloud VPS & Dedicated Windows RDP with 10 Gbps port speed and 99.9% SLA.',
    priceBadge: data.priceBadge || data.price || data.statNumber || 'Plans from $3.99/mo',
    cta: data.cta || 'haanhosting.store',
    slideCounter:
      Number(data.totalSlides) > 1
        ? `${String(data.slideIndex || 1).padStart(2, '0')} / ${String(data.totalSlides).padStart(2, '0')}`
        : '',
    badge: data.badge || data.label || 'Haan Hosting'
  };

  const compiledHtml = compileTemplate(rawHtml, templateVars);

  const browser = await getBrowser();
  const page: Page = await browser.newPage({
    viewport: { width: 1080, height: 1350 },
    deviceScaleFactor: 1
  });

  try {
    await page.setContent(compiledHtml, {
      waitUntil: 'load'
    });

    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(TEXT_FIT_SCRIPT);
    await page.waitForTimeout(40);

    const canvasElement = await page.$('.canvas, .post');
    if (!canvasElement) {
      throw new Error(`Could not find .canvas or .post element in template ${templateId}`);
    }

    const pngBuffer = await canvasElement.screenshot({
      type: 'png',
      omitBackground: false
    });

    const outDir = path.dirname(outputPath);
    if (!fs.existsSync(outDir)) {
      fs.mkdirSync(outDir, { recursive: true });
    }

    await sharp(pngBuffer)
      .resize(1080, 1350, { fit: 'cover' })
      .jpeg({
        quality: 88,
        mozjpeg: true
      })
      .toFile(outputPath);

    const stats = fs.statSync(outputPath);
    if (stats.size > 8 * 1024 * 1024) {
      throw new Error(`Rendered image exceeds 8MB limit: ${stats.size} bytes`);
    }

    return outputPath;
  } finally {
    await page.close();
  }
}
