// Social Media Assistant: reads LeadPilot data (settings, schedule, outreach activity, earlier posts). Read-only apart from lazily seeding brand profiles.
import { DEPARTMENTS } from '../config.js';
import { Lead, OutreachEvent, ConversationEntry, FollowUp, Setting, User } from '../models/index.js';
import { SocialBrandProfile, SocialSettings, SocialPost } from '../models/social.js';
import { reminderSettings } from './goalsDb.js';
import { dateKey, dayStart, dayEnd, addDays } from './time.js';
import { DEFAULT_BRANDS, effectiveBrand, focusFor, MIN_OUTREACH, PLATFORMS } from './socialCore.js';
import { sanitizeProspectMessage } from './ai.js';

export const timezone = async () => (await reminderSettings()).timezone;
export const todayKey = async () => dateKey(new Date(), await timezone());

export async function getSettings() {
  const s = await SocialSettings.findOne({ key: 'global' }); const o = s?.toObject?.() || {};
  return { schedule: o.schedule || [], postsPerDay: o.postsPerDay || 3, weekPostsPerDay: o.weekPostsPerDay || 1, outreachLookbackDays: o.outreachLookbackDays || 7, platforms: o.platforms?.length ? o.platforms : PLATFORMS };
}
// The outreach schedule already configured in LeadPilot (Goals). The admin's own schedule is used when present; otherwise LeadPilot's default week applies (see focusFor).
export async function ownerSchedule(user) { const u = user?.goals ? user : await User.findById(user._id); return u?.goals?.schedule?.toObject?.() || u?.goals?.schedule || []; }
export async function focusOn(user, key, settings) { return focusFor(key, { settings: settings || (await getSettings()), ownerSchedule: await ownerSchedule(user) }); }

export async function ensureBrands() { // first use creates the three editable profiles from the defaults
  const have = new Set((await SocialBrandProfile.find().select('brand')).map((b) => b.brand));
  for (const k of DEPARTMENTS) if (!have.has(k)) { const { name, industry, audience, objective, messaging, tone, productInfo, pricing, sellingPoints, websiteUrl, cta, colors } = DEFAULT_BRANDS[k];
    try { await SocialBrandProfile.create({ brand: k, name, industry, audience, objective, messaging, tone, productInfo, pricing, sellingPoints, websiteUrl, cta, colors, socials: {} }); } catch (e) { if (e.code !== 11000) throw e; } }
}
export async function loadBrand(key) {
  if (!DEPARTMENTS.includes(key)) throw Object.assign(new Error('Unknown brand'), { status: 400 });
  await ensureBrands(); const [profile, s] = await Promise.all([SocialBrandProfile.findOne({ brand: key }), Setting.findOne({ key: 'global' })]);
  return { profile, brand: effectiveBrand(key, profile, s?.products?.[key] || {}) };
}

const EMAIL_PHONE = /([\w.+-]+@[\w-]+\.[\w.]+)|(\+?\d[\d\s().-]{7,}\d)/g;
const THEME_INTENTS = ['objection', 'more_info', 'pricing_request', 'demo_request', 'declined'];
// What LeadPilot's outreach actually recorded for one brand. Counts come straight from the database; nothing is estimated.
export async function outreachSnapshot(brandKey, key, tz, days = 1) {
  const from = dayStart(addDays(key, -(days - 1)), tz), to = dayEnd(key, tz); const range = { $gte: from, $lt: to }; const lf = { department: brandKey, archived: false };
  const [contacted, responded, interested, demoRequests, converted, convs, followUpsCompleted, cats, statuses] = await Promise.all([
    OutreachEvent.aggregate([{ $match: { department: brandKey, type: 'confirmed_sent', at: range } }, { $group: { _id: '$lead' } }, { $count: 'n' }]).then((x) => x[0]?.n || 0),
    Lead.countDocuments({ ...lf, respondedAt: range }), Lead.countDocuments({ ...lf, interestedAt: range }), Lead.countDocuments({ ...lf, demoRequestedAt: range }), Lead.countDocuments({ ...lf, convertedAt: range }),
    ConversationEntry.find({ department: brandKey, receivedAt: range }).select('analysis').limit(500),
    FollowUp.countDocuments({ department: brandKey, status: 'Completed', completedAt: range }),
    Lead.aggregate([{ $match: { ...lf, contactedAt: range } }, { $lookup: { from: 'businesses', localField: 'business', foreignField: '_id', as: 'b' } }, { $unwind: '$b' }, { $group: { _id: '$b.category', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 5 }]),
    Lead.aggregate([{ $match: { ...lf, updatedAt: range, status: { $in: ['Pricing Requested', 'Information Requested', 'Objection Raised', 'Not Interested', 'Follow-up Required'] } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  const intents = {}; const themes = new Set();
  for (const c of convs) { const i = c.analysis?.intent; if (!i || i === 'unclear') continue; intents[i] = (intents[i] || 0) + 1;
    if (THEME_INTENTS.includes(i) && c.analysis.explanation && themes.size < 8) themes.add(sanitizeProspectMessage(c.analysis.explanation).replace(EMAIL_PHONE, '').trim().slice(0, 160)); }
  return { brand: brandKey, days, from: dateKey(from, tz), to: key, contacted, responded, interested, demoRequests, converted, followUpsCompleted, intents, themes: [...themes].filter(Boolean),
    topCategories: cats.filter((c) => c._id).map((c) => ({ name: c._id, n: c.n })), statusChanges: Object.fromEntries(statuses.map((s) => [s._id, s.n])), sufficient: contacted >= MIN_OUTREACH, minRequired: MIN_OUTREACH };
}

export async function recentContext(brandKey, key) {
  const since = addDays(key, -60), soon = addDays(key, 7);
  const [recent, upcoming, all] = await Promise.all([
    SocialPost.find({ brand: brandKey, date: { $gte: since }, rejected: false }).sort('-date').limit(40).select('topic category format status'),
    SocialPost.find({ brand: brandKey, date: { $gt: key, $lte: soon }, status: { $in: ['approved', 'scheduled', 'draft'] } }).sort('date').limit(10).select('topic date'),
    SocialPost.find({ brand: brandKey, date: { $gte: addDays(key, -14) }, rejected: false }).select('category')]);
  const usage = {}; for (const p of all) if (p.category) usage[p.category] = (usage[p.category] || 0) + 1;
  return { recent: recent.map((p) => ({ topic: p.topic, category: p.category, format: p.format, status: p.status })), upcoming: upcoming.map((p) => ({ topic: p.topic, date: p.date })), categoryUsage: usage };
}
