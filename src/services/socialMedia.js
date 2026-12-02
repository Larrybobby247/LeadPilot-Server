// Social Media Assistant: generated and uploaded media. Files live in the existing persistent storage (GridFS by default), never in temporary server folders.
import { config } from '../config.js';
import { aiClient, recordAiUsage, AiError } from './ai.js';
import { nearestAspect } from './socialCore.js';

// Detect the real type from the bytes. SVG is refused on purpose (it can carry scripts).
export function sniffImage(buf) {
  if (!buf || buf.length < 12) return null; const b = buf;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { mime: 'image/png', ext: 'png' };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

export const capabilities = () => ({
  text: { available: !!config.geminiKey, model: config.geminiModel, reason: config.geminiKey ? '' : 'GEMINI_API_KEY is not set on the server.' },
  image: { available: !!config.geminiKey && config.social.imageEnabled, model: config.social.imageModel, reason: !config.geminiKey ? 'GEMINI_API_KEY is not set on the server.' : !config.social.imageEnabled ? 'Image generation is switched off (SOCIAL_IMAGE_ENABLED=false).' : '' },
  video: videoStatus(),
});

// Video generation is not connected. Scripts, storyboards, scene prompts and editing instructions are produced instead. A provider can be added here later
// without touching the rest of the module: implement generate({ prompt, aspect, seconds }) and return { buffer, mime }.
const VIDEO_PROVIDERS = {};
export function videoStatus() {
  const p = config.social.videoProvider; if (p && VIDEO_PROVIDERS[p] && config.social.videoApiKey) return { available: true, provider: p, reason: '' };
  return { available: false, provider: p || null, reason: p ? `Video provider "${p}" is not implemented in this version.` : 'No video-generation service is connected. LeadPilot produces the script, storyboard and scene prompts only; no video file is created.' };
}

const LIMITED = /RESOURCE_EXHAUSTED|quota|rate.?limit/i;
async function callImage(ai, prompt, aspect, withConfig) {
  return ai.models.generateContent({ model: config.social.imageModel, contents: prompt, config: { responseModalities: ['IMAGE'], ...(withConfig ? { imageConfig: { aspectRatio: aspect } } : {}) } });
}
// Returns { buffer, mime, model }. Every failure becomes an AiError with a message the admin can act on; nothing is stored on failure.
export async function generateImage({ prompt, aspect = '4:5' }) {
  const caps = capabilities().image; if (!caps.available) throw new AiError(503, caps.reason, 'config');
  const ai = await aiClient(); const a = nearestAspect(aspect); let res;
  try {
    const run = async (cfg) => Promise.race([callImage(ai, `${prompt}\n\nAspect ratio ${a}. No watermark. Do not render logos or small print.`, a, cfg), new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { status: 504 })), 90000))]);
    try { res = await run(true); } catch (e) { if (e.message === 'timeout' || e.status === 429 || LIMITED.test(String(e.message)) || !/imageConfig|aspect|Unknown name|INVALID_ARGUMENT/i.test(String(e.message))) throw e; res = await run(false); }
  } catch (e) {
    const limited = e.status === 429 || LIMITED.test(String(e.message)); await recordAiUsage({ requests: 1, rateLimited: limited ? 1 : 0, error: `image: ${limited ? 'rate limited' : String(e.message).slice(0, 160)}` });
    if (limited) throw new AiError(429, 'The image model is busy or your free quota is used up. Wait a minute and try again, or upload your own image.', 'rate');
    if (e.message === 'timeout') throw new AiError(504, 'The image took too long to generate. Try again.', 'upstream');
    if (/not found|NOT_FOUND|404|not supported|permission|billing|PERMISSION_DENIED/i.test(String(e.message))) throw new AiError(502, 'Image generation is not available for this API key or model (it may need a paid Gemini plan). You can still upload your own image.', 'unavailable');
    throw new AiError(502, 'The image service had a problem. Try again shortly, or upload your own image.', 'upstream');
  }
  await recordAiUsage({ requests: 1, tokens: res.usageMetadata?.totalTokenCount || 0 });
  const part = (res.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData?.data);
  if (!part) throw new AiError(422, 'The image model did not return a picture (it may have declined this prompt). Edit the prompt and try again.', 'empty');
  const buffer = Buffer.from(part.inlineData.data, 'base64'); const type = sniffImage(buffer); if (!type) throw new AiError(502, 'The image model returned an unreadable file. Try again.', 'upstream');
  return { buffer, mime: type.mime, ext: type.ext, model: config.social.imageModel };
}
