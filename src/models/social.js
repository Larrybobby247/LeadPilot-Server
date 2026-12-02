// Social Media Assistant collections. Kept in their own file so the existing models/index.js is untouched.
import mongoose from 'mongoose';
import { DEPARTMENTS } from '../config.js';
import { PLATFORMS, FORMATS, POST_STATUSES, SCHEDULE_CHOICES } from '../services/socialCore.js';
const { Schema, model } = mongoose; const oid = Schema.Types.ObjectId; const opts = { timestamps: true };
const brand = { type: String, enum: DEPARTMENTS, required: true }; // the existing department keys are the brand keys: ordarly, keykonnec, website (Larry Web Solutions)

export const SocialBrandProfile = model('SocialBrandProfile', new Schema({
  brand: { ...brand, unique: true }, name: String, industry: String, audience: String, objective: String, messaging: [String], tone: String, productInfo: String, pricing: String, sellingPoints: [String],
  websiteUrl: String, cta: String, colors: { primary: String, secondary: String, accent: String }, socials: { instagram: String, facebook: String, linkedin: String, tiktok: String },
  logo: { fileId: String, mime: String, size: Number, name: String }, updatedBy: { type: oid, ref: 'User' },
}, opts));

export const SocialSettings = model('SocialSettings', new Schema({
  key: { type: String, unique: true, default: 'global' },
  schedule: { type: [{ _id: false, day: { type: Number, min: 0, max: 6 }, brand: { type: String, enum: SCHEDULE_CHOICES } }], default: [] }, // optional per-day overrides; a day with no entry follows the outreach schedule
  postsPerDay: { type: Number, default: 3, min: 1, max: 5 }, weekPostsPerDay: { type: Number, default: 1, min: 1, max: 3 }, outreachLookbackDays: { type: Number, default: 7, min: 1, max: 30 },
  platforms: { type: [{ type: String, enum: PLATFORMS }], default: PLATFORMS }, updatedBy: { type: oid, ref: 'User' },
}, opts));

// One cached recommendation run per (date, brand, mode). Regenerating replaces untouched recommendations; it never deletes drafts, approved or published posts.
export const SocialDailyPlan = model('SocialDailyPlan', new Schema({
  date: { type: String, required: true }, brand, mode: { type: String, enum: ['daily', 'outreach', 'week'], default: 'daily' }, focusSource: String, usedOutreach: { type: Boolean, default: false }, notice: String,
  outreach: Schema.Types.Mixed, posts: [{ type: oid, ref: 'SocialPost' }], model: String, tokens: { type: Number, default: 0 }, generatedAt: Date, createdBy: { type: oid, ref: 'User', required: true },
}, opts));
SocialDailyPlan.schema.index({ date: 1, brand: 1, mode: 1 }, { unique: true });

export const SocialPost = model('SocialPost', new Schema({
  brand, date: { type: String, required: true, index: true }, // planned publishing date (YYYY-MM-DD, in the LeadPilot reminder timezone)
  plan: { type: oid, ref: 'SocialDailyPlan' }, status: { type: String, enum: POST_STATUSES, default: 'recommended', index: true }, savedForLater: { type: Boolean, default: false }, rejected: { type: Boolean, default: false },
  format: { type: String, enum: FORMATS, required: true }, platforms: [{ type: String, enum: PLATFORMS }], topic: { type: String, required: true }, category: String, rationale: String,
  basis: { type: String, enum: ['outreach', 'brand'], default: 'brand' }, evidence: String, assumptions: [String], warnings: [String],
  specStatus: { type: String, enum: ['pending', 'ready', 'failed'], default: 'pending' }, specError: String, specAttempts: { type: Number, default: 0 },
  content: { type: Schema.Types.Mixed, default: {} }, captions: { type: Schema.Types.Mixed, default: {} }, edited: { type: Boolean, default: false },
  assets: [{ type: oid, ref: 'SocialMediaAsset' }], primaryAsset: { type: oid, ref: 'SocialMediaAsset' }, notes: String,
  publishedAt: Date, archivedAt: Date, publishedOn: [{ _id: false, platform: String, at: Date, url: String }],
  history: { type: [{ _id: false, at: Date, by: { type: oid, ref: 'User' }, action: String, from: String, to: String, note: String }], default: [] },
  aiModel: String, createdBy: { type: oid, ref: 'User', required: true },
}, opts));
SocialPost.schema.index({ brand: 1, date: 1 });

export const SocialMediaAsset = model('SocialMediaAsset', new Schema({
  post: { type: oid, ref: 'SocialPost', index: true }, kind: { type: String, enum: ['image'], default: 'image' }, source: { type: String, enum: ['generated', 'uploaded'], required: true },
  fileId: { type: String, required: true }, mime: String, size: Number, filename: String, prompt: String, model: String, createdBy: { type: oid, ref: 'User', required: true },
}, opts));

// Assisted-publishing trail: what the admin copied, opened and marked published.
export const SocialPublishLog = model('SocialPublishLog', new Schema({
  post: { type: oid, ref: 'SocialPost', required: true, index: true }, brand, platform: String, user: { type: oid, ref: 'User', required: true },
  action: { type: String, enum: ['copied_caption', 'copied_hashtags', 'downloaded_media', 'opened_platform', 'marked_published', 'unmarked_published'], required: true }, url: String, note: String, at: { type: Date, default: Date.now, index: true },
}));

// Reserved for the analytics phase (manual entry or official platform APIs). Nothing writes to it yet.
export const SocialPerformance = model('SocialPerformance', new Schema({
  post: { type: oid, ref: 'SocialPost', required: true, index: true }, brand, platform: { type: String, enum: PLATFORMS }, source: { type: String, enum: ['manual', 'api'], default: 'manual' },
  metrics: { impressions: Number, reach: Number, likes: Number, comments: Number, shares: Number, saves: Number, clicks: Number, views: Number }, recordedAt: { type: Date, default: Date.now }, createdBy: { type: oid, ref: 'User' },
}, opts));
