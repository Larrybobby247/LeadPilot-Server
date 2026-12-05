import test from 'node:test';
import assert from 'node:assert/strict';
import { stripWhatsApp, scrubDeep, isAdmin, focusFor, weekDates, effectiveBrand, brandFacts, DEFAULT_BRANDS, PLATFORMS, CATEGORIES, mentionsOtherBrand, mentionsWhatsApp, findUnverifiedClaims, cleanHashtags, sanitizeContent, choosePlatforms, platformFits, dimensionsFor, statusPatch, isDateKey, POST_STATUSES } from '../src/services/socialCore.js';
import { buildOutlinePrompt, buildSpecPrompt, parseOutline, parseSpec, parseCaption, parseJson, outreachBlock } from '../src/services/socialPrompts.js';
import { sniffImage, capabilities, videoStatus } from '../src/services/socialMedia.js';
import { AiError } from '../src/services/ai.js';

const brand = (k) => effectiveBrand(k, null, {});
const week = weekDates('2026-11-30'); // Monday 30 Nov 2026

test('access: only an active owner is an admin', () => {
  assert.equal(isAdmin({ role: 'owner', active: true }), true); assert.equal(isAdmin({ role: 'owner' }), true);
  assert.equal(isAdmin({ role: 'member', active: true }), false); assert.equal(isAdmin({ role: 'owner', active: false }), false); assert.equal(isAdmin(null), false); assert.equal(isAdmin(undefined), false);
});
test('daily focus follows the existing weekly outreach schedule', () => {
  const f = week.map((d) => focusFor(d, {}).brand); assert.deepEqual(f, ['ordarly', 'keykonnec', 'ordarly', 'keykonnec', 'website', 'keykonnec', null]);
  assert.equal(focusFor(week[6], {}).kind, 'rest'); assert.equal(focusFor(week[0], {}).source, 'default_week');
});
test("the admin's own LeadPilot schedule beats the default week", () => {
  const sched = [{ day: 1, campaign: 'website', target: 10 }, { day: 2, campaign: 'rest', target: 0 }];
  assert.deepEqual(focusFor(week[0], { ownerSchedule: sched }), { kind: 'brand', brand: 'website', source: 'outreach_schedule' });
  assert.equal(focusFor(week[1], { ownerSchedule: sched }).kind, 'rest'); assert.equal(focusFor(week[2], { ownerSchedule: sched }).kind, 'rest'); // days not in their schedule are rest days
});
test('the social schedule can be edited independently and wins', () => {
  const settings = { schedule: [{ day: 1, brand: 'keykonnec' }, { day: 0, brand: 'general' }, { day: 6, brand: 'rest' }] };
  assert.deepEqual(focusFor(week[0], { settings }), { kind: 'brand', brand: 'keykonnec', source: 'social_schedule' }); assert.equal(focusFor(week[6], { settings }).kind, 'general'); assert.equal(focusFor(week[5], { settings }).kind, 'rest');
  assert.equal(focusFor(week[1], { settings }).brand, 'keykonnec'); assert.equal(focusFor(week[1], { settings }).source, 'default_week'); // no override for Tuesday: follows outreach
});
test('brand profiles are separate and complete', () => {
  for (const k of ['ordarly', 'keykonnec', 'website']) { const b = brand(k); assert.ok(b.name && b.industry && b.audience && b.objective && b.cta && b.colors.primary); assert.equal(b.pricing, ''); } // pricing is never invented
  assert.equal(brand('website').name, 'Larry Web Solutions'); assert.notEqual(brand('ordarly').colors.primary, brand('keykonnec').colors.primary);
  for (const [k, others] of [['ordarly', ['KeyKonnec', 'Larry']], ['keykonnec', ['Ordarly', 'Larry']], ['website', ['Ordarly', 'KeyKonnec']]]) for (const o of others) assert.ok(!brandFacts(brand(k)).includes(o), `${k} facts mention ${o}`);
});
test('saved profile and existing product settings override defaults, but only for the same brand', () => {
  const b = effectiveBrand('ordarly', { pricing: '', productInfo: '', cta: 'Book a demo', colors: { primary: '#112233' }, websiteUrl: 'https://ordarly.com' }, { pricing: 'From N5,000 a month', description: 'Existing product text' });
  assert.equal(b.cta, 'Book a demo'); assert.equal(b.colors.primary, '#112233'); assert.equal(b.colors.accent, DEFAULT_BRANDS.ordarly.colors.accent); assert.equal(b.pricing, 'From N5,000 a month'); assert.equal(b.productInfo, 'Existing product text');
});
test('prompts contain one brand only', () => {
  for (const k of ['ordarly', 'keykonnec', 'website']) {
    const p = buildOutlinePrompt({ brand: brand(k), date: '2026-12-02', weekday: 'Wednesday', count: 3, outreach: { sufficient: false, days: 7, contacted: 1 } }).prompt; const s = buildSpecPrompt({ brand: brand(k), outline: { topic: 't', format: 'text', platforms: ['linkedin'], category: 'educational', rationale: 'r', basis: 'brand' } }).prompt;
    for (const text of [p, s]) assert.deepEqual(mentionsOtherBrand(text, k), [], `${k} prompt leaks another brand`);
  }
});
test('prompts never offer WhatsApp as a platform and require the four allowed ones', () => {
  assert.deepEqual(PLATFORMS, ['instagram', 'facebook', 'linkedin', 'tiktok']); const p = buildOutlinePrompt({ brand: brand('ordarly'), date: '2026-12-02', count: 3 });
  assert.match(p.prompt, /ENABLED PLATFORMS: instagram, facebook, linkedin, tiktok/); assert.doesNotMatch(p.system + p.prompt, /whats\s?app/i); // the word is never put in front of the model
  assert.deepEqual(choosePlatforms('video', ['whatsapp', 'tiktok']), ['tiktok']); assert.deepEqual(choosePlatforms('image', ['whatsapp']), ['instagram', 'facebook', 'linkedin']);
});
test('outreach data is used only when there is enough of it, and is marked as data', () => {
  assert.match(outreachBlock({ sufficient: false, days: 7, contacted: 2 }), /not enough recorded outreach/);
  const b = outreachBlock({ sufficient: true, days: 7, contacted: 30, responded: 6, interested: 3, demoRequests: 2, converted: 0, followUpsCompleted: 4, intents: { more_info: 5 }, themes: ['asked how reservations are managed'], topCategories: [{ name: 'Hotel', n: 20 }] });
  assert.match(b, /Businesses contacted: 30/); assert.match(b, /<outreach_data>/); assert.match(b, /asked how reservations are managed/); assert.match(b, /Conversions: 0/);
  assert.match(outreachBlock(null), /none available/);
});
test('tiktok is video only; dimensions are canonical', () => {
  assert.equal(platformFits('image', 'tiktok'), false); assert.equal(platformFits('video', 'tiktok'), true); assert.equal(dimensionsFor('text', ['linkedin']), null);
  const v = dimensionsFor('video', ['instagram', 'tiktok']); assert.equal(v.aspect, '9:16'); assert.equal(v.size, '1080 x 1920 px'); const i = dimensionsFor('image', ['linkedin']); assert.equal(i.size, '1200 x 627 px');
});

const outlineJson = (extra = {}) => JSON.stringify({ posts: [{ topic: 'Why restaurants need their own ordering site', format: 'video', platforms: ['instagram', 'whatsapp', 'tiktok'], category: 'educational', rationale: 'Restaurant day', basis: 'outreach', evidence: '30 contacted', assumptions: ['Owners lose orders to missed calls'], ...extra }] });
test('outline parsing filters platforms, categories and formats', () => {
  const [o] = parseOutline(outlineJson()); assert.deepEqual(o.platforms, ['instagram', 'tiktok']); assert.equal(o.basis, 'outreach');
  assert.equal(parseOutline(outlineJson({ category: 'customer_success' }))[0].category, 'educational'); // no success stories without verified data
  assert.equal(parseOutline(outlineJson({ category: 'nonsense' }))[0].category, 'educational'); assert.deepEqual(parseOutline(outlineJson({ format: 'image', platforms: ['tiktok'] }))[0].platforms, ['instagram', 'facebook', 'linkedin']);
  assert.throws(() => parseOutline(outlineJson({ format: 'podcast' })), AiError); assert.throws(() => parseOutline('not json'), AiError); assert.throws(() => parseOutline('{"posts":[]}'), AiError);
  const dates = ['2026-12-02', '2026-12-04']; const w = parseOutline(JSON.stringify({ posts: [{ ...JSON.parse(outlineJson()).posts[0], date: '2026-12-02' }, { ...JSON.parse(outlineJson()).posts[0], date: '2026-12-25' }] }), { dates }); assert.equal(w.length, 1); assert.equal(w[0].date, '2026-12-02');
  assert.equal(parseJson('```json\n{"a":1}\n```').a, 1);
});

const cap = { headline: 'h', hook: 'Hook', caption: 'A caption', hashtags: ['#One', 'two words', 'One'], cta: 'Discover Ordarly' };
const videoSpec = (over = {}) => JSON.stringify({ content: { topic: 'T', objective: 'Get restaurants to try online ordering', durationSeconds: 30, hook: 'Still managing every food order manually?', script: 'Still managing every food order manually? Here is a smarter way to receive orders.', voiceoverInstructions: 'Upbeat', musicDirection: 'Light', closingMessage: 'Give your restaurant a smarter way.', cta: 'Discover Ordarly', videoPrompt: 'A busy kitchen',
  scenes: [{ start: 0, end: 3, label: 'Hook', visual: 'Chef with phone ringing', action: 'Orders pile up', voiceover: 'Still managing every food order manually?', onScreenText: 'Still manual?', transition: 'cut', videoPrompt: 'p1' }, { start: 3, end: 30, label: 'Demo', visual: 'Phone menu', action: 'Customer orders', voiceover: 'Order online', onScreenText: 'Order online', transition: 'swipe', videoPrompt: 'p2' }], ...over }, captions: { instagram: cap, tiktok: { ...cap, caption: 'Short' } } });
test('video spec: complete, normalised, platform captions kept separately', () => {
  const r = parseSpec(videoSpec(), { format: 'video', platforms: ['instagram', 'tiktok'], brand: brand('ordarly') }); assert.equal(r.content.scenes.length, 2); assert.equal(r.content.scenes[0].n, 1); assert.equal(r.content.dimensions.size, '1080 x 1920 px');
  assert.deepEqual(r.captions.instagram.hashtags, ['One', 'twowords']); assert.equal(r.captions.tiktok.caption, 'Short'); assert.deepEqual(r.warnings, []);
  assert.throws(() => parseSpec(videoSpec({ scenes: [{ visual: 'x' }] }), { format: 'video', platforms: ['instagram'], brand: brand('ordarly') }), AiError); assert.throws(() => parseSpec(videoSpec({ script: '' }), { format: 'video', platforms: ['instagram'], brand: brand('ordarly') }), AiError);
});
test('image, carousel and text specs', () => {
  const img = parseSpec(JSON.stringify({ content: { concept: 'A phone showing a menu', headline: 'Orders, sorted', supportingText: 's', layout: 'Headline top', logoPlacement: 'bottom right', imagePrompt: 'A phone on a restaurant counter, warm light', cta: 'c', brandColors: { primary: '#000' } }, captions: { instagram: cap } }), { format: 'image', platforms: ['instagram'], brand: brand('ordarly') });
  assert.equal(img.content.brandColors.primary, DEFAULT_BRANDS.ordarly.colors.primary); // colours come from the brand profile, not from the model
  const car = parseSpec(JSON.stringify({ content: { topic: 't', cover: { headline: 'c', text: '', visual: 'cover' }, slides: [1, 2, 3].map((n) => ({ headline: 'h' + n, text: 't', visual: 'v' })), finalSlide: { headline: 'f', text: '', visual: 'v' }, cta: 'c' }, captions: { instagram: { ...cap, cta: 'Discover KeyKonnec' } } }), { format: 'carousel', platforms: ['instagram'], brand: brand('keykonnec') }); assert.equal(car.content.slideCount, 5);
  const txt = parseSpec(JSON.stringify({ content: { hook: 'Hook line', body: 'A full LinkedIn post body that is long enough.', formatting: 'short paragraphs', cta: 'c' }, captions: {} }), { format: 'text', platforms: ['linkedin'], brand: brand('website') }); assert.ok(txt.warnings.some((w) => /No platform captions/.test(w)));
});
test('cross-brand, WhatsApp and invented figures are caught', () => {
  assert.throws(() => parseSpec(videoSpec({ closingMessage: 'Also try KeyKonnec!' }), { format: 'video', platforms: ['instagram'], brand: brand('ordarly') }), /another brand/);
  const r = parseSpec(videoSpec({ closingMessage: 'Join 500 restaurants and save 40% today' }), { format: 'video', platforms: ['instagram'], brand: brand('ordarly') }); assert.ok(r.warnings[0].includes('40%') && r.warnings[0].includes('500 restaurants'));
  assert.deepEqual(findUnverifiedClaims('Contacted 30 hotels this week', 'Businesses contacted: 30 hotels'), []); assert.deepEqual(findUnverifiedClaims('Contacted 30 hotels', ''), ['30 hotels']); assert.deepEqual(findUnverifiedClaims('We have a customer testimonial', ''), ['testimonial']);
  assert.deepEqual(mentionsOtherBrand('Try Larry Web Solutions', 'ordarly'), ['Larry Web Solutions']); 
});
test('captions and content sanitising', () => {
  assert.equal(parseCaption({ caption: '' }), null); assert.deepEqual(cleanHashtags('#a, b  #a'), ['a', 'b']); assert.equal(cleanHashtags(Array(40).fill('x').map((x, i) => x + i)).length, 15);
  const c = sanitizeContent({ hook: ' hi\u0000 ', 'bad key!': 1, nested: { a: [1, 'x', { b: true }] }, fn: () => 1 }); assert.deepEqual(c, { hook: 'hi', nested: { a: [1, 'x', { b: true }] } });
});
test('status changes are manual, reversible and never automatic', () => {
  assert.deepEqual(POST_STATUSES, ['recommended', 'draft', 'approved', 'scheduled', 'published', 'archived']); const now = new Date('2026-12-02T10:00:00Z');
  const p = statusPatch({ status: 'approved' }, 'published', now); assert.equal(p.set.publishedAt, now); assert.equal(p.entry.from, 'approved');
  const back = statusPatch({ status: 'published', publishedAt: now }, 'draft', now); assert.ok('publishedAt' in back.unset); assert.equal(back.set.publishedAt, undefined);
  assert.equal(statusPatch({ status: 'draft' }, 'archived', now).set.archivedAt, now); assert.throws(() => statusPatch({}, 'live')); assert.ok(isDateKey('2026-02-28') && !isDateKey('2026-02-30') && !isDateKey('2026-2-3'));
  // a past planned date does not change status: there is no code path that derives status from a date
});
test('media: real file types only, honest capabilities', () => {
  assert.equal(sniffImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0])).mime, 'image/png'); assert.equal(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null); assert.equal(sniffImage(Buffer.from('GIF89a......')), null);
  const v = videoStatus(); assert.equal(v.available, false); assert.match(v.reason, /No video-generation service/); const c = capabilities(); assert.equal(c.video.available, false); assert.ok('text' in c && 'image' in c);
});

test('WhatsApp never reaches the model and never makes generation fail', () => {
  assert.equal(stripWhatsApp('Order fast. Chat with us on WhatsApp! Pay online.'), 'Order fast. Pay online.'); assert.equal(stripWhatsApp('Message via whats app'), ''); assert.equal(stripWhatsApp('Online ordering'), 'Online ordering');
  assert.deepEqual(scrubDeep({ a: ['x', 'WhatsApp', 'Reach us on WhatsApp.'], b: { c: 'Fine. See our WhatsApp status.' } }), { a: ['x'], b: { c: 'Fine.' } });
  // profile text that mentions it is cleaned before it is sent
  const b = { ...effectiveBrand('ordarly', { productInfo: 'Ordarly takes online orders. Customers also reorder via WhatsApp.', sellingPoints: ['WhatsApp ordering', 'Menu browsing'], socials: { instagram: '@o' } }, {}) };
  const facts = brandFacts(b); assert.doesNotMatch(facts, /whats\s?app/i); assert.match(facts, /Menu browsing/);
  const o = buildOutlinePrompt({ brand: b, date: '2026-12-02', count: 2, outreach: { sufficient: true, days: 7, contacted: 9, responded: 1, interested: 0, demoRequests: 0, converted: 0, followUpsCompleted: 0, themes: ['Asked to continue on WhatsApp', 'Wants to see the dashboard'] }, adminIdea: 'Post about WhatsApp ordering. And dashboards.' });
  assert.doesNotMatch(o.system + o.prompt, /whats\s?app/i); assert.match(o.prompt, /Wants to see the dashboard/);
  // output: a stray mention is removed, the brief still succeeds, and the admin is told
  const r = parseSpec(videoSpec({ closingMessage: 'Smarter orders. Chat on WhatsApp.', cta: 'Discover Ordarly' }), { format: 'video', platforms: ['instagram', 'tiktok'], brand: brand('ordarly') });
  assert.equal(r.content.closingMessage, 'Smarter orders.'); assert.ok(r.warnings.some((w) => /removed automatically/.test(w)));
  const hashed = JSON.parse(videoSpec()); hashed.captions.instagram.hashtags = ['WhatsApp', 'Ordarly']; const r2 = parseSpec(JSON.stringify(hashed), { format: 'video', platforms: ['instagram'], brand: brand('ordarly') }); assert.deepEqual(r2.captions.instagram.hashtags, ['Ordarly']);
  assert.equal(parseCaption({ caption: 'Order now. Or on WhatsApp.', hashtags: ['whatsapp', 'food'] }).caption, 'Order now.');
  // an outline idea built around it is skipped; the others survive
  const two = JSON.stringify({ posts: [{ topic: 'Take orders on WhatsApp', format: 'image', category: 'educational' }, { topic: 'Why a menu site helps', format: 'image', category: 'educational' }] }); assert.deepEqual(parseOutline(two).map((x) => x.topic), ['Why a menu site helps']);
  // the generation guidance ties ideas to the brand description
  assert.match(buildSpecPrompt({ brand: b, outline: { topic: 't', format: 'text', platforms: ['linkedin'], category: 'educational', rationale: 'r', basis: 'brand' } }).system, /strictly from what the BRAND PROFILE describes/);
});
