import express, { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config, DEPARTMENTS } from '../config.js';
import { HttpError, wrap, requireAuth } from '../middleware/auth.js';
import { log } from '../services/activity.js';
import { isAdmin, FORMATS, PLATFORMS, POST_STATUSES, SCHEDULE_CHOICES, DATE_RE } from '../services/socialCore.js';
import { capabilities } from '../services/socialMedia.js';
import * as S from '../services/socialService.js';

// ADMIN ONLY. The guard is applied to the whole router, so every endpoint below (and any added later) requires a signed-in owner.
// Each service function also calls assertAdmin(), so the check does not depend on routing alone.
export const adminOnly = (req, _res, next) => (isAdmin(req.user) ? next() : next(new HttpError(403, 'Administrator access required')));
const r = Router(); r.use(requireAuth, adminOnly);
const aiLimit = rateLimit({ windowMs: 60e3, limit: 12, keyGenerator: (req) => String(req.user?._id || req.ip), standardHeaders: true, legacyHeaders: false, validate: false, message: { message: 'Too many AI requests. Wait a minute and try again.' } });
const raw = express.raw({ type: () => true, limit: config.social.uploadMaxBytes });
const date = z.string().regex(DATE_RE); const brandKey = z.enum(DEPARTMENTS); const fmt = z.enum(FORMATS); const plat = z.enum(PLATFORMS);
const brandParam = (req) => brandKey.parse(req.params.brand);

r.get('/capabilities', (_q, res) => res.json(capabilities()));
r.get('/dashboard', wrap(async (req, res) => res.json(await S.dashboard(req.user))));

r.get('/settings', wrap(async (req, res) => res.json(await S.getSocialSettings(req.user))));
r.put('/settings', wrap(async (req, res) => {
  const b = z.object({ schedule: z.array(z.object({ day: z.number().int().min(0).max(6), brand: z.enum(SCHEDULE_CHOICES) })).max(7).optional(), postsPerDay: z.number().int().min(1).max(5).optional(), weekPostsPerDay: z.number().int().min(1).max(3).optional(),
    outreachLookbackDays: z.number().int().min(1).max(30).optional(), platforms: z.array(plat).min(1).optional() }).parse(req.body);
  const out = await S.updateSocialSettings(req.user, b); await log(req, 'social.settings_updated', 'SocialSettings', undefined, { keys: Object.keys(b) }); res.json(out);
}));

r.get('/brands', wrap(async (req, res) => res.json(await S.listBrands(req.user))));
r.put('/brands/:brand', wrap(async (req, res) => {
  const b = z.object({ name: z.string().max(120).optional(), industry: z.string().max(200).optional(), audience: z.string().max(400).optional(), objective: z.string().max(300).optional(), tone: z.string().max(400).optional(), productInfo: z.string().max(2000).optional(), pricing: z.string().max(1000).optional(),
    cta: z.string().max(150).optional(), websiteUrl: z.string().max(300).optional(), messaging: z.array(z.string().max(200)).max(12).optional(), sellingPoints: z.array(z.string().max(200)).max(12).optional(),
    colors: z.object({ primary: z.string().optional(), secondary: z.string().optional(), accent: z.string().optional() }).optional(), socials: z.object({ instagram: z.string().max(200).optional(), facebook: z.string().max(200).optional(), linkedin: z.string().max(200).optional(), tiktok: z.string().max(200).optional() }).optional() }).parse(req.body);
  const out = await S.updateBrand(req.user, brandParam(req), b); await log(req, 'social.brand_updated', 'SocialBrandProfile', undefined, { brand: req.params.brand, keys: Object.keys(b) }, req.params.brand); res.json(out);
}));
r.post('/brands/:brand/logo', raw, wrap(async (req, res) => { const out = await S.setLogo(req.user, brandParam(req), req.body); await log(req, 'social.logo_updated', 'SocialBrandProfile', undefined, { brand: req.params.brand }, req.params.brand); res.json(out); }));
r.delete('/brands/:brand/logo', wrap(async (req, res) => res.json(await S.removeLogo(req.user, brandParam(req)))));
const sendFile = (req, res, f) => { res.set({ 'Content-Type': f.mime || 'application/octet-stream', 'Cache-Control': 'private, max-age=300', 'Content-Disposition': `${req.query.download ? 'attachment' : 'inline'}; filename="${String(f.filename || 'file').replace(/[^\w.-]/g, '_')}"` }); res.send(f.buffer); };
r.get('/brands/:brand/logo', wrap(async (req, res) => sendFile(req, res, await S.logoFile(req.user, brandParam(req)))));

// ---- AI generation (cached per day and brand; "regenerate" is always an explicit request) ----
r.post('/generate/day', aiLimit, wrap(async (req, res) => {
  const b = z.object({ date: date.optional(), brand: brandKey.optional(), mode: z.enum(['daily', 'outreach']).default('daily'), regenerate: z.boolean().optional(), count: z.number().int().min(1).max(5).optional() }).parse(req.body || {});
  const out = await S.generateDay(req.user, b); if (!out.cached) await log(req, 'social.generated', 'SocialDailyPlan', out.plan.id, { mode: b.mode, regenerate: !!b.regenerate, posts: out.posts.length }, out.plan.brand); res.json(out);
}));
r.post('/generate/week', aiLimit, wrap(async (req, res) => {
  const b = z.object({ weekStart: date.optional(), regenerate: z.boolean().optional() }).parse(req.body || {}); const out = await S.generateWeek(req.user, b); await log(req, 'social.week_generated', 'SocialDailyPlan', undefined, { weekStart: out.weekStart, created: out.created }); res.json(out);
}));
r.post('/generate/custom', aiLimit, wrap(async (req, res) => {
  const b = z.object({ brand: brandKey, date: date.optional(), idea: z.string().trim().min(5).max(500), format: fmt.optional() }).parse(req.body); const out = await S.generateCustom(req.user, b); await log(req, 'social.generated', 'SocialPost', out.post.id, { mode: 'custom' }, b.brand); res.status(201).json(out);
}));

// ---- posts ----
r.get('/calendar', wrap(async (req, res) => {
  const q = z.object({ from: date, to: date, brand: brandKey.optional(), status: z.enum(POST_STATUSES).optional() }).parse(req.query); res.json(await S.calendar(req.user, q));
}));
r.get('/posts', wrap(async (req, res) => {
  const q = z.object({ from: date.optional(), to: date.optional(), status: z.enum(POST_STATUSES).optional(), brand: brandKey.optional(), q: z.string().max(80).optional(), limit: z.coerce.number().int().min(1).max(500).optional() }).parse(req.query); res.json(await S.listPosts(req.user, q));
}));
r.get('/posts/:id', wrap(async (req, res) => res.json(await S.getPost(req.user, req.params.id))));
r.patch('/posts/:id', wrap(async (req, res) => {
  const b = z.object({ topic: z.string().max(160).optional(), notes: z.string().max(2000).optional(), date: date.optional(), platforms: z.array(plat).max(4).optional(), content: z.record(z.any()).optional(), captions: z.record(z.any()).optional() }).parse(req.body); res.json(await S.updatePost(req.user, req.params.id, b));
}));
r.delete('/posts/:id', wrap(async (req, res) => { const out = await S.deletePost(req.user, req.params.id); await log(req, 'social.post_deleted', 'SocialPost', req.params.id); res.json(out); }));
r.post('/posts/:id/status', wrap(async (req, res) => {
  const b = z.object({ status: z.enum(POST_STATUSES), savedForLater: z.boolean().optional(), rejected: z.boolean().optional(), note: z.string().max(300).optional() }).parse(req.body); const out = await S.setStatus(req.user, req.params.id, b);
  await log(req, 'social.status', 'SocialPost', req.params.id, { status: b.status, rejected: !!b.rejected }, out.brand); res.json(out);
}));
r.post('/posts/:id/published', wrap(async (req, res) => {
  const b = z.object({ platforms: z.array(plat).max(4).default([]), url: z.string().max(500).optional() }).parse(req.body || {}); const out = await S.markPublished(req.user, req.params.id, b);
  await log(req, 'social.published', 'SocialPost', req.params.id, { platforms: b.platforms }, out.brand); res.json(out);
}));
r.post('/posts/:id/assist', wrap(async (req, res) => { // assisted publishing trail: copy, download, open platform
  const b = z.object({ action: z.enum(['copied_caption', 'copied_hashtags', 'downloaded_media', 'opened_platform']), platform: plat.optional() }).parse(req.body); res.json(await S.logAssist(req.user, req.params.id, b));
}));
r.post('/posts/:id/regenerate', aiLimit, wrap(async (req, res) => {
  const b = z.object({ instructions: z.string().max(500).optional(), newIdea: z.boolean().optional(), format: fmt.optional() }).parse(req.body || {}); res.json(await S.regeneratePost(req.user, req.params.id, b));
}));
r.post('/posts/:id/captions/:platform/regenerate', aiLimit, wrap(async (req, res) => {
  const b = z.object({ instructions: z.string().max(400).optional() }).parse(req.body || {}); res.json(await S.regenerateCaption(req.user, req.params.id, plat.parse(req.params.platform), b.instructions));
}));
r.post('/posts/:id/image/generate', aiLimit, wrap(async (req, res) => { const b = z.object({ prompt: z.string().max(2000).optional() }).parse(req.body || {}); res.json(await S.generatePostImage(req.user, req.params.id, b)); }));
r.post('/posts/:id/image/upload', raw, wrap(async (req, res) => res.json(await S.uploadPostImage(req.user, req.params.id, req.body))));
r.post('/posts/:id/primary-asset', wrap(async (req, res) => { const b = z.object({ assetId: z.string().min(12).max(40) }).parse(req.body); res.json(await S.setPrimaryAsset(req.user, req.params.id, b.assetId)); }));
r.get('/assets/:id/file', wrap(async (req, res) => sendFile(req, res, await S.assetFile(req.user, req.params.id))));
r.delete('/assets/:id', wrap(async (req, res) => res.json(await S.deleteAsset(req.user, req.params.id))));
export default r;
