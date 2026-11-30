import { categoryKey } from './websiteFields.js';
// Which app opens for a lead: decided by the lead's CATEGORY first (set per category in Settings). Default is regular WhatsApp.
export function resolveChannel(categories, department, category) {
  const key = categoryKey(category); const hit = key ? categories.find((c) => c.department === department && categoryKey(c.name) === key) : null;
  return hit?.whatsappChannel === 'whatsapp_business' ? 'whatsapp_business' : 'whatsapp';
}
// Which initial message: the user's own template for the category, then the shared one for the category, then a "General" one, then any initial template in the workspace.
export function pickInitialTemplate(templates, { department, category, userId }) {
  const ck = categoryKey(category); let best = null;
  for (const t of templates) {
    if (!t.active || t.purpose !== 'initial_outreach' || t.department !== department) continue; if (t.scope === 'personal' && String(t.owner) !== String(userId)) continue;
    const tk = categoryKey(t.category); const matched = !!ck && tk === ck; const score = (matched ? 4 : tk === 'general' ? 2 : 1) + (t.scope === 'personal' ? 0.5 : 0);
    if (!best || score > best.score) best = { template: t, score, matched };
  }
  return best && { template: best.template, matched: best.matched };
}
