// Social Media Assistant: orchestration. Every exported function re-checks that the caller is an admin (owner), on top of the router-level guard.
import { config, DEPARTMENTS } from '../config.js';
import { HttpError } from '../middleware/auth.js';
import { SocialPost, SocialDailyPlan, SocialMediaAsset, SocialPublishLog, SocialBrandProfile, SocialSettings, SocialPerformance } from '../models/social.js';
import { generateStructured, AiError } from './ai.js';
import { storage } from './websiteStorage.js';
import { normalizeLink } from './settings.js';
import { dateKey, addDays, weekStartKey } from './time.js';
import { isAdmin, PLATFORMS, FORMATS, POST_STATUSES, PLATFORM_LABEL, PLATFORM_OPEN_URL, CATEGORIES, BRAND_NAMES, SCHEDULE_CHOICES, SOURCE_LABEL, isDateKey, focusFor, weekDates, choosePlatforms, sanitizeContent, cleanStr, cleanHashtags, statusPatch, dimensionsFor, mentionsOtherBrand, flattenText, DEFAULT_BRANDS } from './socialCore.js';
import { buildOutlinePrompt, buildSpecPrompt, buildCaptionPrompt, parseOutline, parseSpec, parseCaption, parseJson, allowedText } from './socialPrompts.js';
import { timezone, getSettings, ownerSchedule, focusOn, ensureBrands, loadBrand, outreachSnapshot, recentContext } from './socialContext.js';
import { capabilities, generateImage, sniffImage } from './socialMedia.js';

export const assertAdmin = (user) => { if (!isAdmin(user)) throw new HttpError(403, 'Administrator access required'); };
export const aiErr = (e) => (e instanceof AiError ? new HttpError(e.status, e.message, { code: e.kind }) : e);
const weekdayName = (key) => new Date(key + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
const clamp = (n, a, b) => Math.max(a, Math.min(b, Math.round(+n) || a));
const push = (post, user, action, extra = {}) => { post.history.push({ at: new Date(), by: user._id, action, ...extra }); if (post.history.length > 60) post.history.splice(0, post.history.length - 60); };

// ---------- views ----------
export const summary = (p) => ({ id: p._id, brand: p.brand, brandName: BRAND_NAMES[p.brand], date: p.date, status: p.status, format: p.format, platforms: p.platforms, topic: p.topic, category: p.category, categoryLabel: CATEGORIES[p.category] || p.category,
  rationale: p.rationale, basis: p.basis, specStatus: p.specStatus, specError: p.specError, savedForLater: p.savedForLater, rejected: p.rejected, hasMedia: !!p.primaryAsset, warnings: (p.warnings || []).length, publishedAt: p.publishedAt, updatedAt: p.updatedAt });
const planInfo = (pl) => pl && ({ id: pl._id, date: pl.date, brand: pl.brand, mode: pl.mode, usedOutreach: pl.usedOutreach, notice: pl.notice, focusSource: pl.focusSource, focusLabel: SOURCE_LABEL[pl.focusSource], generatedAt: pl.generatedAt });
async function planView(pl, extra = {}) { const posts = await SocialPost.find({ _id: { $in: pl.posts } }).sort('createdAt'); return { plan: planInfo(pl), posts: posts.map(summary), ...extra }; }
const openLinks = (brand, platforms) => Object.fromEntries(platforms.map((p) => { const s = brand.socials?.[p]; return [p, /^https?:\/\//i.test(s || '') ? s : PLATFORM_OPEN_URL[p]]; }));
export function suggestedImagePrompt(post, brand) {
  const c = post.content || {}; const base = c.imagePrompt || c.cover?.visual || c.scenes?.[0]?.visual || '';
  return base ? `${base}\nBrand palette: primary ${brand.colors.primary}, secondary ${brand.colors.secondary}, accent ${brand.colors.accent}.` : '';
}
async function detail(p) {
  const { brand } = await loadBrand(p.brand); const [assets, logs] = await Promise.all([SocialMediaAsset.find({ post: p._id }).sort('-createdAt'), SocialPublishLog.find({ post: p._id }).sort('-at').limit(30)]);
  return { ...summary(p), evidence: p.evidence, assumptions: p.assumptions, warnings: p.warnings, content: p.content, captions: p.captions, edited: p.edited, notes: p.notes, publishedOn: p.publishedOn, history: [...p.history].reverse().slice(0, 30), archivedAt: p.archivedAt,
    assets: assets.map((a) => ({ id: a._id, source: a.source, prompt: a.prompt, mime: a.mime, size: a.size, filename: a.filename, createdAt: a.createdAt, primary: String(p.primaryAsset) === String(a._id) })),
    publishLog: logs.map((l) => ({ action: l.action, platform: l.platform, url: l.url, at: l.at })), imagePromptDefault: suggestedImagePrompt(p, brand), dimensions: p.format === 'text' ? null : dimensionsFor(p.format, p.platforms),
    brandInfo: { name: brand.name, colors: brand.colors, cta: brand.cta, websiteUrl: brand.websiteUrl, hasLogo: brand.hasLogo, socials: brand.socials }, openLinks: openLinks(brand, p.platforms), platformLabels: PLATFORM_LABEL, capabilities: capabilities() };
}
const getPostDoc = async (id) => { const p = await SocialPost.findById(id); if (!p) throw new HttpError(404, 'Post not found'); return p; };

// ---------- background spec generation ----------
const inflight = new Set();
export async function fillSpec(id, { instructions } = {}) {
  const key = String(id); if (inflight.has(key)) return; inflight.add(key);
  try {
    const post = await SocialPost.findById(id); if (!post) return; const { brand } = await loadBrand(post.brand); const hadContent = !!Object.keys(post.content || {}).length;
    const plan = post.plan ? await SocialDailyPlan.findById(post.plan).select('outreach') : null; const outreach = post.basis === 'outreach' ? plan?.outreach || null : null;
    const outline = { topic: post.topic, format: post.format, platforms: post.platforms, category: post.category, rationale: post.rationale, basis: post.basis }; let last;
    for (let i = 0; i < 2; i++) {
      try {
        const r = await generateStructured({ ...buildSpecPrompt({ brand, outline, outreach, instructions }), maxTokens: 8192, timeoutMs: 90000, temperature: 0.8 });
        const parsed = parseSpec(r.text, { format: post.format, platforms: post.platforms, brand, allowed: allowedText(brand, outreach) });
        await SocialPost.updateOne({ _id: id }, { $set: { content: parsed.content, captions: parsed.captions, warnings: parsed.warnings, specStatus: 'ready', edited: false, aiModel: config.geminiModel }, $unset: { specError: '' }, $inc: { specAttempts: 1 } }); return;
      } catch (e) { last = e; if (!(e instanceof AiError && e.kind === 'parse')) break; }
    }
    const msg = last instanceof AiError ? last.message : 'Generation failed. Try again.';
    await SocialPost.updateOne({ _id: id }, hadContent ? { $set: { specStatus: 'ready' }, $push: { warnings: `Regeneration failed (${msg}). Your earlier content is unchanged.` }, $inc: { specAttempts: 1 } } : { $set: { specStatus: 'failed', specError: msg }, $inc: { specAttempts: 1 } });
  } catch (e) { console.error('social spec error', e.message); try { await SocialPost.updateOne({ _id: id, specStatus: 'pending' }, { $set: { specStatus: 'failed', specError: 'Generation failed. Try again.' } }); } catch { /* ignore */ } }
  finally { inflight.delete(key); }
}
export function queueSpecs(ids, opts) { // two at a time keeps us inside the free-tier rate limit; the request that created the posts returns immediately
  const q = [...ids]; const worker = async () => { while (q.length) await fillSpec(q.shift(), opts); };
  setImmediate(() => { Promise.all([worker(), worker()]).catch((e) => console.error('social queue', e.message)); });
}
async function sweepStale() { // a restart can interrupt a background job; never leave a post "generating" forever
  const stale = await SocialPost.find({ specStatus: 'pending', updatedAt: { $lt: new Date(Date.now() - 10 * 60e3) } }).select('_id');
  for (const s of stale) if (!inflight.has(String(s._id))) await SocialPost.updateOne({ _id: s._id, specStatus: 'pending' }, { $set: { specStatus: 'failed', specError: 'Generation was interrupted. Press Regenerate to try again.' } });
}

// ---------- recommendation engine ----------
async function runOutline(args, parse) {
  let last; for (let i = 0; i < 2; i++) { try { const r = await generateStructured({ ...buildOutlinePrompt(args), maxTokens: 4096, timeoutMs: 60000 }); return { items: parseOutline(r.text, parse), tokens: r.tokens }; } catch (e) { last = e; if (!(e instanceof AiError && e.kind === 'parse')) throw aiErr(e); } }
  throw aiErr(last);
}
async function dropUntouched(plan) { // regenerate replaces recommendations nobody has touched; drafts, approved and published posts are never deleted
  const old = await SocialPost.find({ _id: { $in: plan.posts }, status: 'recommended', edited: false, savedForLater: false }); if (!old.length) return;
  for (const p of old) await removePost(p);
  plan.posts = plan.posts.filter((id) => !old.some((o) => String(o._id) === String(id)));
}
const createPosts = (user, plan, brandKey, items, date, sufficient, mode) => Promise.all(items.map((it) => SocialPost.create({ brand: brandKey, date: it.date || date, plan: plan?._id, status: 'recommended', format: it.format, platforms: it.platforms, topic: it.topic, category: it.category, rationale: it.rationale,
  basis: sufficient ? it.basis : 'brand', evidence: sufficient ? it.evidence : '', assumptions: it.assumptions, specStatus: 'pending', aiModel: config.geminiModel, createdBy: user._id, history: [{ at: new Date(), by: user._id, action: 'created', note: mode }] })));

export async function generateDay(user, { date, brand: brandParam, mode = 'daily', regenerate = false, count } = {}) {
  assertAdmin(user); const settings = await getSettings(); const tz = await timezone(); const today = dateKey(new Date(), tz); date ||= today;
  if (!isDateKey(date)) throw new HttpError(400, 'Invalid date'); if (date < today) throw new HttpError(400, 'Choose today or a future date'); if (date > addDays(today, 90)) throw new HttpError(400, 'Choose a date within the next 90 days');
  if (brandParam && !DEPARTMENTS.includes(brandParam)) throw new HttpError(400, 'Unknown brand'); const focus = await focusOn(user, date, settings); const brandKey = brandParam || focus.brand;
  if (!brandKey) throw new HttpError(409, 'This is a rest or review day. Choose a brand to create optional content.', { code: 'REST_DAY' });
  const source = brandParam && brandParam !== focus.brand ? 'manual' : focus.source; const existing = await SocialDailyPlan.findOne({ date, brand: brandKey, mode });
  if (existing && !regenerate) return planView(existing, { cached: true });
  const { brand } = await loadBrand(brandKey); const days = mode === 'outreach' ? 1 : settings.outreachLookbackDays; const outreach = await outreachSnapshot(brandKey, date > today ? today : date, tz, days);
  const ctx = await recentContext(brandKey, date); const n = clamp(count || settings.postsPerDay, 1, 5);
  const { items, tokens } = await runOutline({ brand, date, weekday: weekdayName(date), count: n, mode, outreach, ...ctx, platforms: settings.platforms, focusNote: SOURCE_LABEL[source] }, { platforms: settings.platforms, limit: n });
  const notice = outreach.sufficient ? undefined : `Only ${outreach.contacted} business(es) were contacted in the last ${days} day(s) and at least ${outreach.minRequired} are needed, so these ideas use the ${brand.name} brand profile and today's business focus instead of outreach data.`;
  let plan = existing; const fields = { focusSource: source, usedOutreach: false, notice, outreach, model: config.geminiModel, generatedAt: new Date() };
  if (plan) { await dropUntouched(plan); plan.set({ ...fields, tokens: (plan.tokens || 0) + tokens }); }
  else { try { plan = await SocialDailyPlan.create({ date, brand: brandKey, mode, ...fields, tokens, createdBy: user._id, posts: [] }); } catch (e) { if (e.code === 11000) return planView(await SocialDailyPlan.findOne({ date, brand: brandKey, mode }), { cached: true }); throw e; } }
  const posts = await createPosts(user, plan, brandKey, items, date, outreach.sufficient, mode); plan.usedOutreach = outreach.sufficient && posts.some((p) => p.basis === 'outreach'); plan.posts.push(...posts.map((p) => p._id)); await plan.save();
  queueSpecs(posts.map((p) => p._id)); return planView(plan, { cached: false });
}

export async function generateWeek(user, { weekStart, regenerate = false } = {}) {
  assertAdmin(user); const settings = await getSettings(); const tz = await timezone(); const today = dateKey(new Date(), tz); const ws = weekStart || weekStartKey(today);
  if (!isDateKey(ws)) throw new HttpError(400, 'Invalid week'); const sched = await ownerSchedule(user); const result = []; const byBrand = {};
  for (const d of weekDates(ws)) { if (d < today) { result.push({ date: d, status: 'past' }); continue; } const f = focusFor(d, { settings, ownerSchedule: sched });
    if (!f.brand) { result.push({ date: d, status: 'rest' }); continue; } const have = await SocialDailyPlan.findOne({ date: d, brand: f.brand, mode: 'week' });
    if (have && !regenerate) { result.push({ date: d, brand: f.brand, status: 'cached' }); continue; } (byBrand[f.brand] ||= []).push({ date: d, source: f.source, have }); }
  const ids = [];
  for (const [brandKey, days] of Object.entries(byBrand)) { // one request per brand keeps the brands apart and gives variety across that brand's days
    const { brand } = await loadBrand(brandKey); const dates = days.map((x) => x.date); const outreach = await outreachSnapshot(brandKey, today, tz, settings.outreachLookbackDays); const ctx = await recentContext(brandKey, today); const per = settings.weekPostsPerDay;
    const { items, tokens } = await runOutline({ brand, dates, perDay: per, mode: 'week', outreach, ...ctx, platforms: settings.platforms, focusNote: 'weekly plan' }, { platforms: settings.platforms, dates, limit: dates.length * per });
    for (const day of days) { const mine = items.filter((i) => i.date === day.date).slice(0, per); if (!mine.length) { result.push({ date: day.date, brand: brandKey, status: 'no_ideas' }); continue; }
      let plan = day.have; const fields = { focusSource: day.source, usedOutreach: false, notice: outreach.sufficient ? undefined : `Not enough outreach data (${outreach.contacted} contacted); this plan uses the ${brand.name} brand profile.`, outreach, model: config.geminiModel, generatedAt: new Date() };
      if (plan) { await dropUntouched(plan); plan.set({ ...fields, tokens: (plan.tokens || 0) + Math.round(tokens / dates.length) }); } else { try { plan = await SocialDailyPlan.create({ date: day.date, brand: brandKey, mode: 'week', ...fields, tokens: Math.round(tokens / dates.length), createdBy: user._id, posts: [] }); } catch (e) { if (e.code === 11000) continue; throw e; } }
      const posts = await createPosts(user, plan, brandKey, mine, day.date, outreach.sufficient, 'week'); plan.usedOutreach = outreach.sufficient && posts.some((p) => p.basis === 'outreach'); plan.posts.push(...posts.map((p) => p._id)); await plan.save(); ids.push(...posts.map((p) => p._id)); result.push({ date: day.date, brand: brandKey, status: 'planned', posts: posts.length }); } }
  queueSpecs(ids); return { weekStart: ws, days: result.sort((a, b) => a.date.localeCompare(b.date)), created: ids.length };
}

export async function generateCustom(user, { brand: brandKey, date, idea, format }) { // the "quick generator": the admin supplies the idea, the AI decides format and platforms unless one is given
  assertAdmin(user); if (!DEPARTMENTS.includes(brandKey)) throw new HttpError(400, 'Choose a brand'); const settings = await getSettings(); const tz = await timezone(); const today = dateKey(new Date(), tz); date ||= today;
  if (!isDateKey(date) || date < today) throw new HttpError(400, 'Choose today or a future date'); const { brand } = await loadBrand(brandKey); const ctx = await recentContext(brandKey, date);
  const adminIdea = `${idea}${format ? `\nPreferred format: ${format}.` : ''}`;
  const { items } = await runOutline({ brand, date, weekday: weekdayName(date), count: 1, mode: 'daily', adminIdea, outreach: null, ...ctx, platforms: settings.platforms, focusNote: 'admin request' }, { platforms: settings.platforms, limit: 1 });
  const it = format ? { ...items[0], format, platforms: choosePlatforms(format, items[0].platforms, settings.platforms) } : items[0];
  const [post] = await createPosts(user, null, brandKey, [{ ...it, basis: 'brand', evidence: '' }], date, false, 'custom'); queueSpecs([post._id]); return { post: summary(post) };
}

export async function regeneratePost(user, id, { instructions, newIdea = false, format } = {}) {
  assertAdmin(user); const post = await getPostDoc(id); if (post.specStatus === 'pending' && inflight.has(String(id))) throw new HttpError(409, 'This post is already being generated');
  if (post.status === 'published') throw new HttpError(409, 'Published posts cannot be regenerated. Duplicate the idea in a new post instead.');
  const settings = await getSettings();
  if (newIdea) { const { brand } = await loadBrand(post.brand); const ctx = await recentContext(post.brand, post.date); ctx.recent.unshift({ topic: post.topic, category: post.category, format: post.format, status: 'rejected idea' });
    const { items } = await runOutline({ brand, date: post.date, weekday: weekdayName(post.date), count: 1, mode: 'daily', adminIdea: instructions, outreach: null, ...ctx, platforms: settings.platforms, focusNote: 'regeneration' }, { platforms: settings.platforms, limit: 1 });
    const it = items[0]; Object.assign(post, { topic: it.topic, format: format || it.format, platforms: choosePlatforms(format || it.format, it.platforms, settings.platforms), category: it.category, rationale: it.rationale, basis: 'brand', evidence: '', assumptions: it.assumptions }); post.content = {}; post.captions = {}; }
  else if (format && format !== post.format) { post.format = format; post.platforms = choosePlatforms(format, post.platforms, settings.platforms); post.content = {}; post.captions = {}; }
  post.specStatus = 'pending'; post.specError = undefined; push(post, user, 'regenerated', { note: newIdea ? 'new idea' : instructions ? 'with instructions' : '' }); await post.save(); queueSpecs([post._id], { instructions: newIdea ? undefined : instructions }); return summary(post);
}
export async function regenerateCaption(user, id, platform, instructions) {
  assertAdmin(user); if (!PLATFORMS.includes(platform)) throw new HttpError(400, 'Unknown platform'); const post = await getPostDoc(id); const { brand } = await loadBrand(post.brand);
  if (!Object.keys(post.content || {}).length && !post.topic) throw new HttpError(409, 'Generate the content first');
  let cap; try { const r = await generateStructured({ ...buildCaptionPrompt({ brand, post, platform, instructions }), maxTokens: 2000, timeoutMs: 45000, temperature: 0.8 }); cap = parseCaption(parseJson(r.text)); } catch (e) { throw aiErr(e); }
  if (!cap) throw new HttpError(502, 'The AI returned an empty caption. Try again.', { code: 'parse' });
  const other = mentionsOtherBrand(flattenText(cap), post.brand); if (other.length) throw new HttpError(502, `The AI mentioned another brand (${other.join(', ')}). Try again.`, { code: 'parse' });
  post.captions = { ...(post.captions || {}), [platform]: cap }; if (!post.platforms.includes(platform) && choosePlatforms(post.format, [platform]).includes(platform)) post.platforms.push(platform);
  post.markModified('captions'); push(post, user, 'caption_regenerated', { note: platform }); await post.save(); return { platform, caption: cap, platforms: post.platforms };
}

// ---------- posts ----------
export async function listPosts(user, { from, to, status, brand, q, limit = 300 } = {}) {
  assertAdmin(user); await sweepStale(); const f = {}; if (from || to) f.date = { ...(from && { $gte: from }), ...(to && { $lte: to }) }; if (status) f.status = status; if (brand) f.brand = brand;
  if (q) f.topic = { $regex: String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 80), $options: 'i' };
  const posts = await SocialPost.find(f).sort('date createdAt').limit(clamp(limit, 1, 500)); return { items: posts.map(summary) };
}
export async function getPost(user, id) { assertAdmin(user); await sweepStale(); return detail(await getPostDoc(id)); }

const capIn = (c) => ({ headline: cleanStr(c?.headline, 200), hook: cleanStr(c?.hook, 300), caption: cleanStr(c?.caption, 3000), hashtags: cleanHashtags(c?.hashtags), cta: cleanStr(c?.cta, 300) });
export async function updatePost(user, id, b) {
  assertAdmin(user); const post = await getPostDoc(id); const settings = await getSettings();
  if (b.topic !== undefined) post.topic = cleanStr(b.topic, 160) || post.topic;
  if (b.notes !== undefined) post.notes = cleanStr(b.notes, 2000);
  if (b.date !== undefined) { if (!isDateKey(b.date)) throw new HttpError(400, 'Invalid date'); if (b.date !== post.date) { push(post, user, 'moved', { from: post.date, to: b.date }); post.date = b.date; } }
  if (b.platforms) post.platforms = choosePlatforms(post.format, b.platforms, PLATFORMS.filter((p) => settings.platforms.includes(p) || post.platforms.includes(p)));
  if (b.content) { const c = sanitizeContent(b.content); if (!c || typeof c !== 'object' || Array.isArray(c)) throw new HttpError(400, 'Invalid content'); if (flattenText(c).length > 40000) throw new HttpError(400, 'Content is too long'); post.content = c; post.markModified('content'); post.edited = true; if (post.specStatus === 'failed') post.specStatus = 'ready'; }
  if (b.captions) { const next = { ...(post.captions || {}) }; for (const [p, c] of Object.entries(b.captions)) if (PLATFORMS.includes(p)) next[p] = capIn(c); post.captions = next; post.markModified('captions'); post.edited = true; }
  if (b.content || b.captions) push(post, user, 'edited'); await post.save(); return detail(post);
}
export async function setStatus(user, id, { status, savedForLater, rejected, note }) {
  assertAdmin(user); const post = await getPostDoc(id); if (!POST_STATUSES.includes(status)) throw new HttpError(400, 'Unknown status');
  if (['approved', 'scheduled'].includes(status) && post.specStatus !== 'ready') throw new HttpError(409, post.specStatus === 'pending' ? 'This post is still being generated' : 'This post has no content yet. Regenerate it first.');
  const was = post.status; const patch = statusPatch(post, status); post.set(patch.set); for (const k of Object.keys(patch.unset)) post.set(k, undefined);
  if (status === 'draft' && savedForLater) post.savedForLater = true; if (status === 'archived' && rejected) post.rejected = true;
  if (status === 'published' && was !== 'published') await SocialPublishLog.create({ post: post._id, brand: post.brand, user: user._id, action: 'marked_published' });
  if (was === 'published' && status !== 'published') { post.publishedOn = []; await SocialPublishLog.create({ post: post._id, brand: post.brand, user: user._id, action: 'unmarked_published' }); }
  push(post, user, rejected ? 'rejected' : savedForLater ? 'saved_for_later' : 'status', { from: was, to: status, note: cleanStr(note, 300) || undefined }); await post.save(); return detail(post);
}
export async function markPublished(user, id, { platforms = [], url }) {
  assertAdmin(user); const post = await getPostDoc(id); const link = url ? normalizeLink(url) : ''; if (url && link === null) throw new HttpError(400, 'Enter a valid link to the published post');
  const ps = [...new Set(platforms.filter((p) => PLATFORMS.includes(p)))]; const now = new Date(); const was = post.status;
  post.set(statusPatch(post, 'published', now).set); post.set('archivedAt', undefined); for (const p of ps) { post.publishedOn = post.publishedOn.filter((x) => x.platform !== p); post.publishedOn.push({ platform: p, at: now, url: link || undefined }); }
  await SocialPublishLog.insertMany((ps.length ? ps : [undefined]).map((p) => ({ post: post._id, brand: post.brand, user: user._id, action: 'marked_published', platform: p, url: link || undefined, at: now })));
  push(post, user, 'published', { from: was, to: 'published', note: ps.join(', ') || undefined }); await post.save(); return detail(post);
}
export async function logAssist(user, id, { action, platform }) {
  assertAdmin(user); const post = await getPostDoc(id); await SocialPublishLog.create({ post: post._id, brand: post.brand, user: user._id, action, platform: PLATFORMS.includes(platform) ? platform : undefined }); return { ok: true };
}
async function removeAsset(a) { await storage.remove(a.fileId).catch(() => {}); await SocialMediaAsset.deleteOne({ _id: a._id }); }
async function removePost(p) {
  for (const a of await SocialMediaAsset.find({ post: p._id })) await removeAsset(a); await Promise.all([SocialPublishLog.deleteMany({ post: p._id }), SocialPerformance.deleteMany({ post: p._id }), SocialPost.deleteOne({ _id: p._id }), p.plan ? SocialDailyPlan.updateOne({ _id: p.plan }, { $pull: { posts: p._id } }) : null]);
}
export async function deletePost(user, id) { assertAdmin(user); await removePost(await getPostDoc(id)); return { ok: true }; }

// ---------- media ----------
const MAX_VERSIONS = 10;
async function attach(post, user, { buffer, mime, ext, source, prompt, model }) {
  const filename = `${post.brand}-${post.date}-${String(post._id).slice(-6)}-${Date.now().toString(36)}.${ext}`; const fileId = await storage.put(buffer, filename);
  const asset = await SocialMediaAsset.create({ post: post._id, source, fileId, mime, size: buffer.length, filename, prompt, model, createdBy: user._id });
  post.assets.push(asset._id); post.primaryAsset = asset._id; const extra = post.assets.length - MAX_VERSIONS;
  if (extra > 0) for (const old of post.assets.splice(0, extra)) { const a = await SocialMediaAsset.findById(old); if (a) await removeAsset(a); }
  push(post, user, source === 'generated' ? 'image_generated' : 'image_uploaded'); post.markModified('assets'); await post.save(); return asset;
}
export async function generatePostImage(user, id, { prompt }) {
  assertAdmin(user); const post = await getPostDoc(id); const { brand } = await loadBrand(post.brand); const base = cleanStr(prompt, 2000) || suggestedImagePrompt(post, brand);
  if (base.length < 10) throw new HttpError(400, 'Write an image prompt first'); const full = /brand palette/i.test(base) ? base : `${base}\nBrand palette: primary ${brand.colors.primary}, secondary ${brand.colors.secondary}, accent ${brand.colors.accent}.`;
  const aspect = (dimensionsFor(post.format === 'text' ? 'image' : post.format, post.platforms)?.aspect) || '4:5'; let img; try { img = await generateImage({ prompt: full, aspect }); } catch (e) { throw aiErr(e); }
  if (post.format === 'image' && prompt) { post.content = { ...(post.content || {}), imagePrompt: cleanStr(prompt, 2000) }; post.markModified('content'); }
  const asset = await attach(post, user, { ...img, source: 'generated', prompt: full }); return { asset: { id: asset._id }, post: await detail(post) };
}
export async function uploadPostImage(user, id, buffer) {
  assertAdmin(user); const post = await getPostDoc(id); if (!Buffer.isBuffer(buffer) || !buffer.length) throw new HttpError(400, 'No file received'); if (buffer.length > config.social.uploadMaxBytes) throw new HttpError(413, `The image is too large (maximum ${Math.round(config.social.uploadMaxBytes / 1048576)} MB)`);
  const type = sniffImage(buffer); if (!type) throw new HttpError(415, 'Upload a PNG, JPG or WebP image'); await attach(post, user, { buffer, ...type, source: 'uploaded' }); return detail(post);
}
export async function setPrimaryAsset(user, postId, assetId) { assertAdmin(user); const post = await getPostDoc(postId); if (!post.assets.some((a) => String(a) === String(assetId))) throw new HttpError(404, 'Image not found'); post.primaryAsset = assetId; await post.save(); return detail(post); }
export async function deleteAsset(user, assetId) {
  assertAdmin(user); const a = await SocialMediaAsset.findById(assetId); if (!a) throw new HttpError(404, 'Image not found'); const post = await SocialPost.findById(a.post); await removeAsset(a);
  if (post) { post.assets = post.assets.filter((x) => String(x) !== String(assetId)); if (String(post.primaryAsset) === String(assetId)) post.primaryAsset = post.assets[post.assets.length - 1]; await post.save(); return detail(post); } return { ok: true };
}
export async function assetFile(user, assetId) { assertAdmin(user); const a = await SocialMediaAsset.findById(assetId); if (!a) throw new HttpError(404, 'Image not found'); return { buffer: await storage.get(a.fileId), mime: a.mime, filename: a.filename }; }

// ---------- brands and settings ----------
const brandView = (key, profile, eff) => ({ brand: key, name: eff.name, industry: eff.industry, audience: eff.audience, objective: eff.objective, messaging: eff.messaging, tone: eff.tone, productInfo: eff.productInfo, pricing: eff.pricing, sellingPoints: eff.sellingPoints,
  websiteUrl: eff.websiteUrl, cta: eff.cta, colors: eff.colors, socials: { instagram: '', facebook: '', linkedin: '', tiktok: '', ...(eff.socials || {}) }, hasLogo: eff.hasLogo, updatedAt: profile?.updatedAt, defaults: { colors: DEFAULT_BRANDS[key].colors } });
export async function listBrands(user) { assertAdmin(user); const out = []; for (const k of DEPARTMENTS) { const { profile, brand } = await loadBrand(k); out.push(brandView(k, profile, brand)); } return { items: out }; }
const hex = /^#[0-9a-f]{6}$/i; const lines = (v, n, m) => (Array.isArray(v) ? v.map((x) => cleanStr(x, m)).filter(Boolean).slice(0, n) : undefined);
export async function updateBrand(user, key, b) {
  assertAdmin(user); await loadBrand(key); const set = {}; const text = { name: 120, industry: 200, audience: 400, objective: 300, tone: 400, productInfo: 2000, pricing: 1000, cta: 150 };
  for (const [f, m] of Object.entries(text)) if (b[f] !== undefined) set[f] = cleanStr(b[f], m);
  if (set.name === '') throw new HttpError(400, 'The brand needs a name'); if (set.cta === '') throw new HttpError(400, 'The brand needs a call to action');
  for (const f of ['messaging', 'sellingPoints']) if (b[f] !== undefined) set[f] = lines(b[f], 12, 200) || [];
  if (b.websiteUrl !== undefined) { const u = normalizeLink(b.websiteUrl); if (u === null) throw new HttpError(400, 'Enter a valid website address, for example ordarly.com'); set.websiteUrl = u; }
  if (b.colors) for (const c of ['primary', 'secondary', 'accent']) if (b.colors[c] !== undefined) { if (!hex.test(b.colors[c])) throw new HttpError(400, `The ${c} colour must look like #159B69`); set[`colors.${c}`] = b.colors[c].toUpperCase(); }
  if (b.socials) for (const p of PLATFORMS) if (b.socials[p] !== undefined) set[`socials.${p}`] = cleanStr(b.socials[p], 200); set.updatedBy = user._id;
  await SocialBrandProfile.updateOne({ brand: key }, { $set: set }); return (await listBrands(user)).items.find((x) => x.brand === key);
}
export async function setLogo(user, key, buffer) {
  assertAdmin(user); const { profile } = await loadBrand(key); if (!Buffer.isBuffer(buffer) || !buffer.length) throw new HttpError(400, 'No file received'); if (buffer.length > 2 * 1048576) throw new HttpError(413, 'The logo is too large (maximum 2 MB)');
  const type = sniffImage(buffer); if (!type) throw new HttpError(415, 'Upload a PNG, JPG or WebP logo'); const fileId = await storage.put(buffer, `logo-${key}.${type.ext}`); const old = profile.logo?.fileId;
  profile.logo = { fileId, mime: type.mime, size: buffer.length, name: `${key}-logo.${type.ext}` }; profile.updatedBy = user._id; await profile.save(); if (old) await storage.remove(old).catch(() => {}); return (await listBrands(user)).items.find((x) => x.brand === key);
}
export async function removeLogo(user, key) { assertAdmin(user); const { profile } = await loadBrand(key); const old = profile.logo?.fileId; profile.logo = undefined; await profile.save(); if (old) await storage.remove(old).catch(() => {}); return (await listBrands(user)).items.find((x) => x.brand === key); }
export async function logoFile(user, key) { assertAdmin(user); const { profile } = await loadBrand(key); if (!profile.logo?.fileId) throw new HttpError(404, 'No logo uploaded'); return { buffer: await storage.get(profile.logo.fileId), mime: profile.logo.mime, filename: profile.logo.name }; }

export async function getSocialSettings(user) { assertAdmin(user); const s = await getSettings(); return { ...s, scheduleChoices: SCHEDULE_CHOICES, allPlatforms: PLATFORMS }; }
export async function updateSocialSettings(user, b) {
  assertAdmin(user); const set = { updatedBy: user._id };
  if (b.schedule) { const seen = new Set(); for (const e of b.schedule) { if (seen.has(e.day)) throw new HttpError(400, 'Each day can only appear once'); seen.add(e.day); if (!SCHEDULE_CHOICES.includes(e.brand)) throw new HttpError(400, 'Unknown brand in schedule'); } set.schedule = b.schedule; }
  if (b.postsPerDay !== undefined) set.postsPerDay = clamp(b.postsPerDay, 1, 5); if (b.weekPostsPerDay !== undefined) set.weekPostsPerDay = clamp(b.weekPostsPerDay, 1, 3); if (b.outreachLookbackDays !== undefined) set.outreachLookbackDays = clamp(b.outreachLookbackDays, 1, 30);
  if (b.platforms) { const ps = b.platforms.filter((p) => PLATFORMS.includes(p)); if (!ps.length) throw new HttpError(400, 'Keep at least one platform enabled'); set.platforms = [...new Set(ps)]; }
  await SocialSettings.updateOne({ key: 'global' }, { $set: set }, { upsert: true }); return getSocialSettings(user);
}

// ---------- dashboard ----------
export async function dashboard(user) {
  assertAdmin(user); await sweepStale(); await ensureBrands(); const settings = await getSettings(); const tz = await timezone(); const today = dateKey(new Date(), tz); const sched = await ownerSchedule(user);
  const ws = weekStartKey(today); const dates = weekDates(ws); const focus = focusFor(today, { settings, ownerSchedule: sched }); const fb = focus.brand;
  const [recommendedToday, drafts, approved, published, scheduledUpcoming, weekPosts, todayPosts, plans, snapToday, snapRange, brands] = await Promise.all([
    SocialPost.countDocuments({ date: today, status: 'recommended' }), SocialPost.countDocuments({ status: 'draft' }), SocialPost.countDocuments({ status: 'approved' }), SocialPost.countDocuments({ status: 'published' }), SocialPost.countDocuments({ status: 'scheduled', date: { $gte: today } }),
    SocialPost.find({ date: { $gte: dates[0], $lte: dates[6] } }).select('date status brand'), SocialPost.find({ date: today }).sort('createdAt'), SocialDailyPlan.find({ date: today }).select('brand mode usedOutreach notice generatedAt focusSource'),
    fb ? outreachSnapshot(fb, today, tz, 1) : null, fb ? outreachSnapshot(fb, today, tz, settings.outreachLookbackDays) : null, listBrands(user)]);
  const week = dates.map((d) => { const f = focusFor(d, { settings, ownerSchedule: sched }); const of = focusFor(d, { settings: null, ownerSchedule: sched }); const ps = weekPosts.filter((p) => p.date === d); const by = {}; for (const p of ps) by[p.status] = (by[p.status] || 0) + 1; return { date: d, weekday: weekdayName(d), isToday: d === today, focus: { ...f, brandName: f.brand ? BRAND_NAMES[f.brand] : null }, outreachFocus: of.brand, total: ps.length, byStatus: by }; });
  return { today: { date: today, weekday: weekdayName(today), timezone: tz, focus: { ...focus, brandName: fb ? BRAND_NAMES[fb] : null, sourceLabel: SOURCE_LABEL[focus.source] }, outreach: snapToday, outreachRange: snapRange, plans: plans.map(planInfo), posts: todayPosts.map(summary) },
    counts: { recommendedToday, totalToday: todayPosts.length, drafts, approved, published, scheduledUpcoming }, week: { start: ws, days: week }, brands: brands.items.map((b) => ({ key: b.brand, name: b.name, colors: b.colors, hasLogo: b.hasLogo })), capabilities: capabilities(), settings: { postsPerDay: settings.postsPerDay, platforms: settings.platforms } };
}

// ---------- calendar ----------
export async function calendar(user, { from, to, brand, status }) {
  assertAdmin(user); if (!isDateKey(from) || !isDateKey(to) || to < from) throw new HttpError(400, 'Invalid date range'); const span = (Date.parse(to) - Date.parse(from)) / 864e5; if (span > 45) throw new HttpError(400, 'Choose a range of 45 days or fewer');
  await sweepStale(); const settings = await getSettings(); const sched = await ownerSchedule(user); const f = { date: { $gte: from, $lte: to }, ...(brand && { brand }), ...(status && { status }) };
  const posts = await SocialPost.find(f).sort('date createdAt'); const days = []; for (let d = from; d <= to; d = addDays(d, 1)) { const fc = focusFor(d, { settings, ownerSchedule: sched }); days.push({ date: d, focus: { ...fc, brandName: fc.brand ? BRAND_NAMES[fc.brand] : null } }); }
  return { days, items: posts.map(summary) };
}
