'use strict';
// Model routing, OpenRouter hard-denial, 3-tier repo privacy guard, asymmetric
// reviewer selection, and CLI quota/rate-limit classification.

const { isBlockedModel } = require('../providers/common');

const PRIVACY_TIERS = ['public', 'internal', 'private'];

const DEFAULT_FACTORY_ROLES = {
  planner: { provider: 'claude', model: '' },
  builders: [
    { id: 'builder-agy', provider: 'agy', model: '' },
    { id: 'builder-codex', provider: 'codex', model: '' },
  ],
  reviewer: { provider: 'claude', model: '' },
  fallback: { provider: 'codex', model: '' },
};

// Kilo spells its IDs with a "kilo/" prefix (kilo/kilo-auto/free), so these
// match the router name with or without it.
function isForbiddenModel(model) {
  const s = String(model || '').trim();
  if (!s) return false;
  if (isBlockedModel(s)) return true;
  // Unpinned auto-free router may touch third-party endpoints.
  return /(?:^|\/)kilo-auto\/free$/i.test(s);
}

// Kilo models that Kilo's own list marked free or as training on prompts.
// Stealth models are free under plain IDs with no ":free", so the ID alone
// cannot tell. Filled from each Kilo model listing (providers/index.js), and
// never emptied while the server runs, so a model once seen as free stays so.
const kiloFlaggedModels = new Set();

function rememberKiloModels(models) {
  for (const m of models || []) {
    if (m && m.id && (m.free || m.mayTrain)) kiloFlaggedModels.add(String(m.id).trim().toLowerCase());
  }
}

// Free and auto-routed Kilo models may send code anywhere, so they are kept
// off private and internal repos. A blank Kilo model means Kilo's own default.
function isFreeKiloModel(provider, model) {
  if (provider !== 'kilo') return false;
  const s = String(model || '').trim();
  return !s || /:free$/i.test(s) || /(?:^|\/)kilo-auto\//i.test(s) || kiloFlaggedModels.has(s.toLowerCase());
}

const KNOWN_PROVIDERS = ['claude', 'codex', 'kilo', 'agy'];

function validateRoute({ provider, model = '', privacyTier = 'private', role = 'builder' } = {}) {
  if (!KNOWN_PROVIDERS.includes(provider)) {
    return { ok: false, reason: `Unknown provider "${provider}" for ${role}. Expected: ${KNOWN_PROVIDERS.join(', ')}` };
  }
  if (!PRIVACY_TIERS.includes(privacyTier)) {
    return { ok: false, reason: `Unknown privacy tier "${privacyTier}". Expected: ${PRIVACY_TIERS.join(', ')}` };
  }
  if (isForbiddenModel(model)) {
    return { ok: false, reason: `Model "${model}" is blocked by Delta Dialogue policy (no OpenRouter or unverified free auto-routers).` };
  }
  if (isFreeKiloModel(provider, model)) {
    // A blank model is refused for what it might be, so say that plainly.
    const which = String(model || '').trim()
      ? `Kilo model "${model}" is free or auto-routed`
      : `Kilo has no model picked for the ${role}, so it would use Kilo's own default, which may be a free model`;
    if (privacyTier !== 'public') {
      return { ok: false, reason: `${which}, and those cannot run on "${privacyTier}" repositories. Pick a paid Kilo model, another CLI, or the Public tier.` };
    }
    if (role === 'reviewer') {
      return { ok: false, reason: `${which}, and those cannot hold blocking reviewer votes. Pick a paid Kilo model or another CLI for the reviewer.` };
    }
  }
  return { ok: true };
}

// Per arXiv 2607.21656: Claude lifted Codex (71.6% -> 89.7%), whereas Codex hurt
// Claude unless constrained to execution-verified blocking findings.
function pickReviewer({ authorProviders = [], requested } = {}) {
  if (requested?.provider) return requested;
  const claudeOnly = authorProviders.length > 0 && authorProviders.every(p => p === 'claude');
  return claudeOnly ? { ...DEFAULT_FACTORY_ROLES.fallback } : { ...DEFAULT_FACTORY_ROLES.reviewer };
}

function classifyQuotaError(text, provider) {
  const s = String(text || '');
  if (/RESOURCE_EXHAUSTED|429|rate[_ ]?limit|too many requests|quota|usage limit/i.test(s)) {
    const frozenTimer = provider === 'agy' && /4h\s*59m/i.test(s);
    return {
      quotaLimited: true,
      retryable: true,
      frozenTimer,
      reason: frozenTimer
        ? 'Antigravity 429 with frozen 4h 59m timer; switch pool (Gemini <-> Claude) or probe after reset.'
        : 'Rate limit or rolling quota reached.',
    };
  }
  if (/402|zero balance|insufficient credits/i.test(s)) {
    return { quotaLimited: true, retryable: false, frozenTimer: false, reason: 'Zero prepaid balance (HTTP 402).' };
  }
  if (/403|allow-?list/i.test(s)) {
    return { quotaLimited: false, retryable: false, frozenTimer: false, reason: 'Provider allow-list or policy rejection (HTTP 403).' };
  }
  return { quotaLimited: false, retryable: false, frozenTimer: false, reason: '' };
}

module.exports = {
  PRIVACY_TIERS,
  DEFAULT_FACTORY_ROLES,
  isForbiddenModel,
  isFreeKiloModel,
  rememberKiloModels,
  validateRoute,
  pickReviewer,
  classifyQuotaError,
};
