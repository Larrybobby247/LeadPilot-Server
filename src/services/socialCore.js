// Social Media Assistant: pure helpers (constants, day-focus resolution, validation, safety checks). No database, no network.
import { DEPARTMENTS } from '../config.js';
import { DEFAULT_WEEK, goalsForWeekday } from './goals.js';
import { weekdayOf, addDays } from './time.js';

export const PLATFORMS = ['instagram', 'facebook', 'linkedin', 'tiktok']; // WhatsApp is deliberately not part of this module
export const PLATFORM_LABEL = { instagram: 'Instagram', facebook: 'Facebook', linkedin: 'LinkedIn', tiktok: 'TikTok' };
export const PLATFORM_OPEN_URL = { instagram: 'https://www.instagram.com/', facebook: 'https://www.facebook.com/', linkedin: 'https://www.linkedin.com/feed/', tiktok: 'https://www.tiktok.com/upload' };
export const FORMATS = ['image', 'video', 'carousel', 'text'];
export const POST_STATUSES = ['recommended', 'draft', 'approved', 'scheduled', 'published', 'archived'];
export const CATEGORIES = { educational: 'Educational', product_demo: 'Product demonstration', promotional: 'Promotional', business_tip: 'Business tip', problem_solution: 'Problem and solution', industry_insight: 'Industry insight', brand_awareness: 'Brand awareness', customer_success: 'Customer success story', engagement: 'Engagement and discussion', behind_the_scenes: 'Behind the scenes' };
export const BRAND_NAMES = { ordarly: 'Ordarly', keykonnec: 'KeyKonnec', website: 'Larry Web Solutions' };
export const SCHEDULE_CHOICES = [...DEPARTMENTS, 'general', 'rest'];
// The one definition of "admin": LeadPilot's existing `owner` role. Used by the router guard and again inside every service function.
export const isAdmin = (u) => !!u && u.role === 'owner' && u.active !== false;
export const MIN_OUTREACH = 5; // fewer confirmed contacts than this in the window counts as "not enough data"
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const isDateKey = (s) => typeof s === 'string' && DATE_RE.test(s) && !Number.isNaN(Date.parse(s + 'T12:00:00Z')) && new Date(s + 'T12:00:00Z').toISOString().slice(0, 10) === s;

export const DEFAULT_BRANDS = {
  ordarly: { name: 'Ordarly', industry: 'Restaurant technology / online ordering SaaS', audience: 'Restaurant owners, food vendors and restaurant managers', objective: 'Acquire restaurants as customers',
    messaging: ['Online ordering', 'Restaurant efficiency', 'Easier order management', 'Digital restaurant growth'], tone: 'Friendly, practical and confident. Speaks to busy restaurant owners in plain language.',
    productInfo: 'Ordarly gives a restaurant its own online ordering platform. Customers browse the restaurant menu and place orders online, and the restaurant receives and manages those orders from a dashboard.', pricing: '',
    sellingPoints: ['Customers can browse the menu and order online', 'A restaurant dashboard to receive and manage orders', 'A restaurant gets its own online ordering platform'], websiteUrl: '', cta: 'Discover Ordarly', colors: { primary: '#159B69', secondary: '#FFFFFF', accent: '#172033' } },
  keykonnec: { name: 'KeyKonnec', industry: 'Hotel and shortlet management technology', audience: 'Hotel owners, hotel managers, shortlet operators and hospitality businesses', objective: 'Acquire hotels and shortlet businesses as customers',
    messaging: ['Reservation management', 'Direct bookings', 'Room management', 'Operational efficiency', 'Hospitality growth'], tone: 'Professional, warm and reassuring. Speaks to hospitality operators about saving time and winning direct bookings.',
    productInfo: 'KeyKonnec is hotel and shortlet management technology with a booking and management dashboard for reservations, room management and direct bookings.', pricing: '',
    sellingPoints: ['Reservation management', 'Direct bookings', 'Room management', 'A booking and management dashboard'], websiteUrl: '', cta: 'Discover KeyKonnec', colors: { primary: '#0F9D9A', secondary: '#FFFFFF', accent: '#172033' } },
  website: { name: 'Larry Web Solutions', industry: 'Website design and development', audience: 'SMEs, companies, entrepreneurs and businesses requiring professional websites', objective: 'Acquire website development and maintenance clients',
    messaging: ['Professional websites', 'Business visibility', 'E-commerce', 'Business growth', 'Digital presence'], tone: 'Confident, clear and helpful. Explains websites in business terms, not technical jargon.',
    productInfo: 'Larry Web Solutions designs, develops and maintains professional websites, including e-commerce websites, for SMEs and other businesses.', pricing: '',
    sellingPoints: ['Professional website design and development', 'Website maintenance', 'E-commerce websites', 'Better business visibility and digital presence'], websiteUrl: '', cta: 'Get a professional website for your business', colors: { primary: '#3157D5', secondary: '#FFFFFF', accent: '#172033' } },
};

// ---- Which brand does a given day promote? ----
// Priority: the admin's own social schedule override > the admin's LeadPilot outreach schedule (User.goals.schedule) > LeadPilot's default week.
export function focusFor(key, { settings, ownerSchedule } = {}) {
  const wd = weekdayOf(key); const ov = (settings?.schedule || []).find((e) => e.day === wd && e.brand);
  if (ov) { if (DEPARTMENTS.includes(ov.brand)) return { kind: 'brand', brand: ov.brand, source: 'social_schedule' }; return { kind: ov.brand === 'general' ? 'general' : 'rest', brand: null, source: 'social_schedule' }; }
  const own = (ownerSchedule || []).length ? ownerSchedule : null; const sched = own || DEFAULT_WEEK; const source = own ? 'outreach_schedule' : 'default_week';
  const e = own ? goalsForWeekday(own, wd)[0] : DEFAULT_WEEK.find((x) => x.day === wd); // default-week entries carry no target, so they are looked up directly
  if (e && DEPARTMENTS.includes(e.campaign)) return { kind: 'brand', brand: e.campaign, source };
  return { kind: 'rest', brand: null, source };
}
export const SOURCE_LABEL = { social_schedule: 'Your social content schedule', outreach_schedule: 'Your LeadPilot outreach schedule', default_week: 'LeadPilot default outreach week', manual: 'Chosen manually' };
export const weekDates = (startKey) => Array.from({ length: 7 }, (_, i) => addDays(startKey, i));

// ---- Brand facts ----
export function effectiveBrand(key, profile, product = {}) { // profile = saved SocialBrandProfile (or null), product = existing Setting.products[key]
  const d = DEFAULT_BRANDS[key]; const p = profile?.toObject ? profile.toObject() : profile || {};
  const pick = (f) => (p[f] !== undefined && p[f] !== null && p[f] !== '' && !(Array.isArray(p[f]) && !p[f].length) ? p[f] : d[f]);
  return { key, name: pick('name'), industry: pick('industry'), audience: pick('audience'), objective: pick('objective'), messaging: pick('messaging'), tone: pick('tone'), sellingPoints: pick('sellingPoints'),
    productInfo: p.productInfo || product.description || d.productInfo, pricing: p.pricing || product.pricing || d.pricing, websiteUrl: p.websiteUrl || '', cta: pick('cta'), colors: { ...d.colors, ...(p.colors || {}) }, socials: p.socials || {}, hasLogo: !!p.logo?.fileId };
}
export const brandFacts = (b) => { const c = stripWhatsApp; const l = (a) => (a || []).map(c).filter(Boolean).join('; '); return [`Brand: ${b.name}`, `Industry: ${c(b.industry)}`, `Target audience: ${c(b.audience)}`, `Main objective: ${c(b.objective)}`, `Brand messaging: ${l(b.messaging)}`, `Brand tone: ${c(b.tone)}`,
  `Product / service information: ${c(b.productInfo) || 'NOT PROVIDED'}`, `Key selling points: ${l(b.sellingPoints) || 'NOT PROVIDED'}`, `Pricing: ${c(b.pricing) || 'NOT PROVIDED (never state or hint at a price)'}`,
  `Website: ${b.websiteUrl || 'NOT PROVIDED'}`, `Preferred call to action: ${c(b.cta)}`, `Brand colours: primary ${b.colors.primary}, secondary ${b.colors.secondary}, accent ${b.colors.accent}`,
  `Social accounts: ${Object.entries(b.socials || {}).filter(([k, v]) => v && PLATFORMS.includes(k)).map(([k, v]) => `${k} ${v}`).join('; ') || 'NOT PROVIDED'}`].join('\n'); };

// ---- Safety checks on AI output ----
const OTHER = { ordarly: /ordarly/i, keykonnec: /key\s?konnec/i, website: /larry\s+web(\s+solutions)?/i };
export const mentionsOtherBrand = (text, brandKey) => Object.entries(OTHER).filter(([k, re]) => k !== brandKey && re.test(String(text || ''))).map(([k]) => BRAND_NAMES[k]);
// Removes every sentence that mentions WhatsApp. Used on everything sent to the AI and on everything it returns, so WhatsApp can neither be suggested nor cause a failure.
export const stripWhatsApp = (t) => String(t ?? '').split(/(?<=[.!?])\s+|\n/).filter((x) => !/whats\s?app/i.test(x)).join(' ').replace(/\s{2,}/g, ' ').trim();
export function scrubDeep(v) { // same, for any nested JSON value; empty strings left behind are dropped from lists
  if (typeof v === 'string') return stripWhatsApp(v); if (Array.isArray(v)) return v.map(scrubDeep).filter((x) => x !== ''); if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubDeep(x)])); return v;
}
export const mentionsWhatsApp = (text) => /whats\s?app/i.test(String(text || ''));
const CLAIMS = [/\d+(?:\.\d+)?\s?%/g, /(?:₦|\bngn\b|\$|€|£)\s?\d[\d,.]*\s?(?:[kmb]\b)?/gi, /\b\d[\d,]*\+?\s+(?:active\s+)?(?:restaurants|hotels|shortlets|customers|clients|businesses|users|orders|bookings|websites)\b/gi, /\b(?:testimonial|case study from)\b/gi];
// Numbers and customer claims that appear neither in the brand profile nor in LeadPilot's own outreach figures. Flagged for the admin, never silently accepted.
export function findUnverifiedClaims(text, allowed = '') {
  const hay = String(allowed).toLowerCase().replace(/\s+/g, ' '); const out = new Set();
  for (const re of CLAIMS) for (const m of String(text || '').matchAll(re)) { const c = m[0].trim(); if (!hay.includes(c.toLowerCase().replace(/\s+/g, ' '))) out.add(c); }
  return [...out].slice(0, 8);
}
export const flattenText = (v) => (typeof v === 'string' ? v : Array.isArray(v) ? v.map(flattenText).join('\n') : v && typeof v === 'object' ? Object.values(v).map(flattenText).join('\n') : '');

// ---- Sanitising ----
export const cleanStr = (v, max = 2000) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ').trim().slice(0, max) : '');
export function cleanHashtags(v, max = 15) {
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\s,]+/) : []; const seen = new Set(), out = [];
  for (const t of arr) { const h = String(t).replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '').slice(0, 40); if (h && !seen.has(h.toLowerCase())) { seen.add(h.toLowerCase()); out.push(h); } if (out.length >= max) break; }
  return out;
}
export function sanitizeContent(v, depth = 0) { // admin edits arrive as arbitrary JSON; keep plain values only
  if (depth > 4) return undefined; if (typeof v === 'string') return cleanStr(v, 6000); if (typeof v === 'number') return Number.isFinite(v) ? v : undefined; if (typeof v === 'boolean') return v;
  if (Array.isArray(v)) return v.slice(0, 40).map((x) => sanitizeContent(x, depth + 1)).filter((x) => x !== undefined);
  if (v && typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v).slice(0, 40)) { if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k)) continue; const c = sanitizeContent(x, depth + 1); if (c !== undefined) o[k] = c; } return o; }
  return undefined;
}

// ---- Formats, platforms, dimensions ----
export const DEFAULT_PLATFORMS = { video: ['instagram', 'facebook', 'tiktok'], image: ['instagram', 'facebook', 'linkedin'], carousel: ['instagram', 'linkedin'], text: ['linkedin', 'facebook'] };
export const platformFits = (format, platform) => PLATFORMS.includes(platform) && (platform !== 'tiktok' || format === 'video'); // TikTok posts in this module are videos
export function choosePlatforms(format, wanted, enabled = PLATFORMS) {
  const ok = [...new Set((Array.isArray(wanted) ? wanted : []).filter((p) => platformFits(format, p) && enabled.includes(p)))].slice(0, 4);
  return ok.length ? ok : DEFAULT_PLATFORMS[format].filter((p) => enabled.includes(p)).slice(0, 3);
}
const D = (aspect, w, h) => ({ aspect, size: `${w} x ${h} px`, width: w, height: h });
const DIM = {
  video: { instagram: D('9:16', 1080, 1920), tiktok: D('9:16', 1080, 1920), facebook: D('9:16', 1080, 1920), linkedin: D('4:5', 1080, 1350) },
  image: { instagram: D('4:5', 1080, 1350), facebook: D('4:5', 1080, 1350), linkedin: D('1.91:1', 1200, 627), tiktok: D('9:16', 1080, 1920) },
  carousel: { instagram: D('4:5', 1080, 1350), facebook: D('1:1', 1080, 1080), linkedin: D('4:5', 1080, 1350), tiktok: D('9:16', 1080, 1920) },
};
export function dimensionsFor(format, platforms = []) {
  if (format === 'text') return null; const per = {}; for (const p of platforms) per[p] = DIM[format][p]; const first = per[platforms[0]] || DIM[format].instagram;
  return { ...first, perPlatform: per };
}
export const IMAGE_ASPECTS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
export const nearestAspect = (a) => (IMAGE_ASPECTS.includes(a) ? a : a === '1.91:1' ? '16:9' : '4:5');

// ---- Status ----
export function statusPatch(post, to, now = new Date()) { // any manual move between statuses is allowed; nothing is ever changed automatically
  if (!POST_STATUSES.includes(to)) throw new Error('Unknown status');
  const set = { status: to }; const unset = {};
  if (to === 'published') set.publishedAt = post.publishedAt || now; else unset.publishedAt = '';
  if (to === 'archived') set.archivedAt = now; else { unset.archivedAt = ''; set.rejected = false; }
  if (to !== 'draft') set.savedForLater = false;
  return { set, unset, entry: { at: now, action: 'status', from: post.status, to } };
}
