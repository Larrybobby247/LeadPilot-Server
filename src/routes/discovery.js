import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { DEPARTMENTS } from '../config.js';
import { IntegrationSetting, UsageRecord } from '../models/index.js';
import { HttpError, wrap, requireAuth, hasDept } from '../middleware/auth.js';
import { decrypt } from '../utils/crypto.js';
import { buildTextQuery, searchPlaces, placeToRecord, isOpen, regionCode, PlacesError } from '../services/places.js';
import { parseResultsText } from '../services/pasteParser.js';
import { log } from '../services/activity.js';
import { canonicalState, resolveState, territoryCheck, citiesOf } from '../data/nigeria.js';

const r = Router(); r.use(requireAuth);
const month = () => new Date().toISOString().slice(0, 7);
const lim = rateLimit({ windowMs: 60e3, limit: 10, keyGenerator: (req) => String(req.user?._id || req.ip), validate: false, message: { message: 'Too many searches. Wait a minute and try again.' } });
const usageOf = async () => (await UsageRecord.findOne({ integration: 'google_places', month: month() })) || { units: 0 };

r.get('/status', wrap(async (req, res) => { const s = await IntegrationSetting.findOne({ key: 'google_places' }); const u = await usageOf();
  res.json({ places: { ready: !!(s?.enabled && s?.verified && s?.monthlyLimit), enabled: !!s?.enabled, verified: !!s?.verified, monthlyLimit: s?.monthlyLimit || null, used: u.units, remaining: s?.monthlyLimit ? Math.max(0, s.monthlyLimit - u.units) : null }, canConfigure: req.user.role === 'owner' }); }));

// Generate a lead list straight from a search (no extension). Nothing is saved: the records go to the normal review and duplicate check.
r.post('/generate', lim, wrap(async (req, res) => {
  const b = z.object({ department: z.enum(DEPARTMENTS), pastedUrl: z.string().max(2000).optional(), category: z.string().max(100).optional(), city: z.string().max(100).optional(), state: z.string().max(100).optional(), country: z.string().max(100).optional(), keywords: z.string().max(200).optional(), maxResults: z.number().int().min(1).max(100).default(20) }).parse(req.body);
  if (!hasDept(req.user, b.department)) throw new HttpError(403, 'No access to this workspace');
  const s = await IntegrationSetting.findOne({ key: 'google_places' }).select('+secretEnc');
  if (!s?.secretEnc || !s.enabled || !s.verified) throw new HttpError(422, req.user.role === 'owner' ? 'Google Places is not set up yet. Add and test your API key under Integrations, then enable it.' : 'Direct lead generation is not switched on yet. Ask the owner to set up Google Places under Integrations. You can still use the extension, CSV, manual entry or paste results.', { code: 'PLACES_NOT_CONFIGURED' });
  if (!s.monthlyLimit) throw new HttpError(422, 'Set a monthly request limit under Integrations first, so the search can never run up charges unexpectedly.', { code: 'NO_LIMIT' });
  const used = (await usageOf()).units; const needed = Math.ceil(Math.min(60, b.maxResults) / 20); if (used + needed > s.monthlyLimit) throw new HttpError(429, `This search could exceed the monthly limit of ${s.monthlyLimit} requests (${used} used). Raise the limit under Integrations or ask for fewer results.`, { code: 'LIMIT' });
  let textQuery; try { textQuery = buildTextQuery(b); } catch (e) { throw new HttpError(e.status || 400, e.message); }
  // Territory: the state being searched (from the pasted link, else the chosen state/city) must be one the user is assigned. Checked before any Google request is spent.
  const where = (b.pastedUrl?.trim() ? resolveState({ text: textQuery }) : null) || canonicalState(b.state) || resolveState({ city: b.city, text: textQuery });
  const terr = territoryCheck(req.user, where); if (!terr.ok) throw new HttpError(403, terr.reason, { code: 'OUTSIDE_TERRITORY' });
  // Google returns at most 60 results per search. For 61 to 100 we also search the state's other major cities, never beyond the monthly request limit.
  const apiKey = decrypt(s.secretEnc); const region = regionCode(b.country); const seen = new Set(); const found = []; let requests = 0; let note;
  const search = async (q, cityLabel, want) => {
    const pages = Math.min(3, s.monthlyLimit - used - requests); if (pages < 1) { note = 'Stopped early: the monthly Google request limit was reached.'; return false; }
    const { places: ps, requests: rq } = await searchPlaces({ apiKey, textQuery: q, maxResults: Math.min(want, 60), region, maxPages: pages }); requests += rq;
    for (const p of ps) if (p.id && !seen.has(p.id) && isOpen(p)) { seen.add(p.id); found.push({ p, city: cityLabel }); } return true;
  };
  try {
    await search(textQuery, b.city, b.maxResults);
    const extra = !b.pastedUrl?.trim() && where && b.maxResults > 60 ? citiesOf(where).filter((c) => c.toLowerCase() !== (b.city || '').toLowerCase()) : [];
    for (const c of extra.slice(0, 8)) { if (found.length >= b.maxResults) break; if (!(await search(buildTextQuery({ category: b.category, city: c, state: where, country: b.country, keywords: b.keywords }), c, b.maxResults - found.length))) break; }
    if (b.maxResults > 60 && !extra.length) note = 'Google returns at most 60 results for a single search, so this list is capped at 60. Choose a state (and no pasted link) to get up to 100.';
    else if (b.maxResults > 60 && found.length < b.maxResults && !note) note = `Found ${found.length}, which is everything Google listed for the major cities of ${where}.`;
  } catch (e) {
    if (!(e instanceof PlacesError)) throw e;
    await UsageRecord.updateOne({ integration: 'google_places', month: month() }, { $inc: { units: requests + 1 }, $push: { errors: { $each: [{ at: new Date(), message: e.message.slice(0, 200) }], $slice: -20 } } }, { upsert: true });
    if (!found.length) throw new HttpError(e.status === 429 ? 429 : 502, e.status === 429 ? 'Google is rate-limiting this key. Try again shortly.' : `Google rejected the search: ${e.message}`);
    note = 'Stopped early because Google returned an error. Showing what was found so far.'; requests = 0; // usage already recorded above
  }
  if (requests) await UsageRecord.updateOne({ integration: 'google_places', month: month() }, { $inc: { units: requests } }, { upsert: true });
  const records = found.slice(0, b.maxResults).map(({ p, city }) => placeToRecord(p, { category: b.category, city, state: where || undefined })).filter((x) => x.name);
  await log(req, 'discovery.generated', 'Discovery', undefined, { query: textQuery, found: records.length, requests }, b.department);
  res.json({ query: textQuery, count: records.length, records, requests, note, remaining: Math.max(0, s.monthlyLimit - used - requests) });
}));
// No API needed: copy a Google results page, paste it here, and get a reviewable list.
r.post('/parse-text', wrap(async (req, res) => {
  const b = z.object({ department: z.enum(DEPARTMENTS), text: z.string().min(10).max(200000), category: z.string().max(100).optional(), city: z.string().max(100).optional(), state: z.string().max(100).optional() }).parse(req.body);
  if (!hasDept(req.user, b.department)) throw new HttpError(403, 'No access to this workspace'); const st = canonicalState(b.state); if (st) { const t = territoryCheck(req.user, st); if (!t.ok) throw new HttpError(403, t.reason, { code: 'OUTSIDE_TERRITORY' }); }
  const records = parseResultsText(b.text, b).slice(0, 200).map((x) => ({ ...x, state: st || undefined }));
  if (!records.length) throw new HttpError(422, 'No results found in that text. Copy the whole Google results page (Ctrl+A, Ctrl+C) and paste it again.'); res.json({ count: records.length, records });
}));
export default r;
