require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { isRateLimited, markRateLimited } = require('../llm-status');
const { scanMessages, formatDetections } = require('../secret-scanner');

const { callGroq } = require('./groq');
const { callDahono } = require('./dahono');
const { callGemini } = require('./gemini');
const { callOpenRouter } = require('./openrouter');
const { callMistral } = require('./mistral');
const { callSambaNova } = require('./sambanova');
const { callLLM7 } = require('./llm7');
const { callLlamaCpp } = require('./llamacpp');

const modelHealthCache = new Map();
const MODEL_COOLDOWN_MS = 10 * 60 * 1000; // 404 / unavailable
const TRANSIENT_COOLDOWN_MS = 5 * 60 * 1000; // 503 high demand
const providerCooldown = new Map();
const PROVIDER_COOLDOWN_MS = 5 * 60 * 1000;

/** Model terakhir yang sukses — diprioritaskan di call berikutnya */
let lastGoodModel = null; // { provider, model }

// === Health state persistence ===
const HEALTH_STATE_PATH = path.join(__dirname, '..', '..', 'data', 'health-state.json');

function loadHealthState() {
  try {
    if (!fs.existsSync(HEALTH_STATE_PATH)) return;
    const data = JSON.parse(fs.readFileSync(HEALTH_STATE_PATH, 'utf-8'));
    const now = Date.now();
    let nModel = 0, nProv = 0;
    for (const [key, val] of Object.entries(data.models || {})) {
      if (val && val.until > now) { modelHealthCache.set(key, val); nModel++; }
    }
    for (const [key, val] of Object.entries(data.providers || {})) {
      if (val > now) { providerCooldown.set(key, val); nProv++; }
    }
    if (data.lastGoodModel && data.lastGoodModel.provider && data.lastGoodModel.model) {
      lastGoodModel = data.lastGoodModel;
    }
    console.log(`[health] Loaded ${nModel} model + ${nProv} provider cooldowns from disk`);
  } catch (e) {
    console.warn('[health] load failed:', e.message);
  }
}

let _saveTimer = null;
function saveHealthState() {
  if (_saveTimer) return;
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    try {
      const now = Date.now();
      const models = {};
      const providers = {};
      for (const [key, val] of modelHealthCache) {
        if (val && val.until > now) models[key] = val;
      }
      for (const [key, val] of providerCooldown) {
        if (val > now) providers[key] = val;
      }
      fs.mkdirSync(path.dirname(HEALTH_STATE_PATH), { recursive: true });
      fs.writeFileSync(HEALTH_STATE_PATH, JSON.stringify({
        models, providers, lastGoodModel,
        savedAt: new Date().toISOString(),
      }, null, 2));
    } catch (e) {
      console.warn('[health] save failed:', e.message);
    }
  }, 500);
}

function isModelUnhealthy(provider, model) {
  const key = `${provider}/${model}`;
  const entry = modelHealthCache.get(key);
  if (!entry) return false;
  if (Date.now() > entry.until) {
    modelHealthCache.delete(key);
    return false;
  }
  return true;
}

function markModelUnhealthy(provider, model, ms = MODEL_COOLDOWN_MS) {
  modelHealthCache.set(`${provider}/${model}`, { until: Date.now() + ms });
  saveHealthState();
}

function isProviderOnCooldown(provider) {
  const until = providerCooldown.get(provider);
  if (!until) return false;
  if (Date.now() > until) {
    providerCooldown.delete(provider);
    return false;
  }
  return true;
}

function markProviderCooldown(provider, ms = PROVIDER_COOLDOWN_MS) {
  providerCooldown.set(provider, Date.now() + ms);
  saveHealthState();
}

function extractStatusCode(error) {
  if (error?.statusCode) return Number(error.statusCode);
  if (error?.response?.status) return Number(error.response.status);
  const msg = String(error?.message || '');
  const m = msg.match(/\((\d{3})\)/);
  if (m) return Number(m[1]);
  const m2 = msg.match(/\b(429|402|503|502|504|401|403|404)\b/);
  if (m2) return Number(m2[1]);
  return null;
}

function isTransientError(error) {
  const status = extractStatusCode(error);
  const msg = String(error?.message || '').toLowerCase();
  return (
    status === 503 ||
    status === 502 ||
    status === 504 ||
    error?.code === 'ECONNABORTED' ||
    error?.code === 'ETIMEDOUT' ||
    msg.includes('timeout') ||
    msg.includes('high demand') ||
    msg.includes('currently experiencing') ||
    msg.includes('service is currently unavailable') ||
    msg.includes('temporarily')
  );
}


/**
 * Hanya provider yang punya API key di .env yang boleh dipakai.
 * LLM7 TIDAK otomatis aktif — harus set LLM7_API_KEY di .env.
 */
function hasProviderKey(provider) {
  const nonEmpty = (v) => !!(v && String(v).trim());

  switch (provider) {
    case 'groq':
      return nonEmpty(process.env.GROQ_API_KEY);
    case 'dahono':
      // Bansos Des 2026: klaim kuota gratis di router.dahono.com/bansos.
      return nonEmpty(process.env.DAHONO_API_KEY);
    case 'gemini':
      return (
        nonEmpty(process.env.GEMINI_API_KEY_1) ||
        nonEmpty(process.env.GEMINI_API_KEY_2) ||
        nonEmpty(process.env.GEMINI_API_KEY_3) ||
        nonEmpty(process.env.GEMINI_API_KEY)
      );
    case 'openrouter':
      return nonEmpty(process.env.OPENROUTER_API_KEY);
    case 'mistral':
      return nonEmpty(process.env.MISTRAL_API_KEY);
    case 'sambanova':
      return nonEmpty(process.env.SAMBANOVA_API_KEY);
    case 'llm7':
      // Harus eksplisit di .env (boleh nilai "unused" jika memang mau pakai LLM7)
      return nonEmpty(process.env.LLM7_API_KEY);
    case 'llamacpp':
      return nonEmpty(process.env.LLAMACPP_URL);
    default:
      return false;
  }
}

function normalizeModelName(model) {
  if (!model || typeof model !== 'string') return model;
  const s = model.trim();
  const slash = s.indexOf('/');
  if (slash > 0 && !s.includes(':')) {
    const maybeProvider = s.slice(0, slash).toLowerCase();
    if (['gemini', 'groq', 'sambanova', 'mistral', 'llm7', 'llamacpp'].includes(maybeProvider)) {
      return s.slice(slash + 1);
    }
  }
  return s;
}

const PROVIDERS = {
  groq: {
    name: 'Groq',
    // K-10: the 4 previous models are all decommissioned (llama-3.3-70b /
    // llama-3.1-8b-instant shut down 16 Aug 2026; gemma2-9b-it 8 Oct 2025;
    // mixtral-8x7b-32768 20 Mar 2025). Replaced with Groq's current
    // production chat models (verified against Groq docs, 6 Dec 2026).
    // Do NOT use llama-3.3-70b-specdec — unverified.
    models: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'],
  },
  dahono: {
    name: 'Dahono',
    // Dahono AI Gateway (OpenAI-compatible, gateway.dahono.com/v1).
    // Harga IDR/1M token, terverifikasi via GET /v1/models (tanpa auth),
    // 6 Des 2026: v4.1-flash 900/9.200 (mult 2,56), v4-flash 1.800/3.000
    // (mult 2), glm-5.3-flash 1.200/3.500 (mult 2), kimi-k2.8 1.100/5.700
    // (mult 2), mimo-v2.6-flash 2.300/4.600 (mult 2). Varian :netra,
    // :unfiltered dan :custom sengaja TIDAK didaftarkan (unfiltered
    // berbayar/paygOnly dan dikecualikan dari Bansos). Model id memakai
    // prefix 'dahono/' — normalizeModelName TIDAK memotongnya (sengaja).
    models: [
      'dahono/deepseek-v4.1-flash',
      'dahono/deepseek-v4-flash',
      'dahono/glm-5.3-flash',
      'dahono/kimi-k2.8',
      'dahono/mimo-v2.6-flash',
    ],
  },
  gemini: {
    name: 'Google Gemini',
    models: [
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      'nvidia/nemotron-3-super-120b-a12b:free',
      'gemini-3.8-flash',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-2.5-flash',
      'gemini-2.0-flash',
    ],
  },
  openrouter: {
    name: 'OpenRouter',
    models: [
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      'nvidia/nemotron-3-super-120b-a12b:free',
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      'nvidia/nemotron-3-super-120b-a12b:free',
    ],
  },
  mistral: {
    name: 'Mistral AI',
    models: [
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      'nvidia/nemotron-3-super-120b-a12b:free','mistral-small-latest', 'open-mistral-7b'],
  },
  sambanova: {
    name: 'SambaNova',
    models: [
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      'nvidia/nemotron-3-super-120b-a12b:free','Meta-Llama-3.3-70B-Instruct', 'Meta-Llama-3.1-8B-Instruct'],
  },
  llm7: {
    name: 'LLM7.io',
    models: [
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      'nvidia/nemotron-3-super-120b-a12b:free','default'],
  },
  llamacpp: {
    name: 'Local (llama.cpp)',
    models: [
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      'nvidia/nemotron-3-super-120b-a12b:free','local-model'],
  },
};

const TIERED_MODELS = {
  gemini: {
    light: [
      'gemini-3.5-flash-lite',
      'gemini-2.5-flash',
      'gemini-2.0-flash',
      'gemini-3.5-flash',
    ],
    heavy: [
      'gemini-3.8-flash',
      'gemini-3.6-flash',
    ],
  },
  groq: {
    light: ['openai/gpt-oss-20b'],
    heavy: ['openai/gpt-oss-120b'],
  },
  dahono: {
    // Utama: deepseek-v4.1-flash (900/9.200 IDR per 1M token, mult 2,56).
    // Heavy: v4.1-flash-1017 (2.500/9.800, mult 3) + v4-pro (2.600/5.200,
    // mult 1,15). Terverifikasi via GET /v1/models, 6 Des 2026.
    light: ['dahono/deepseek-v4.1-flash', 'dahono/glm-5.3-flash'],
    heavy: ['dahono/deepseek-v4.1-flash-1017', 'dahono/deepseek-v4-pro'],
  },
  openrouter: {
    light: [
      
      
      
    ],
    heavy: [
      
      
    ],
  },
  mistral: {
    light: ['open-mistral-7b'],
    heavy: ['mistral-small-latest'],
  },
  sambanova: {
    light: ['Meta-Llama-3.1-8B-Instruct'],
    heavy: ['Meta-Llama-3.3-70B-Instruct'],
  },
  llm7: {
    light: ['default'],
    heavy: ['default'],
  },
  llamacpp: {
    light: ['local-model'],
    heavy: ['local-model'],
  },
};

function getModels(provider) {
  return PROVIDERS[provider]?.models || [];
}

function getModelsForTier(provider, tier = 'light') {
  const tiered = TIERED_MODELS[provider];
  if (!tiered) return getModels(provider);
  if (tier === 'heavy') {
    return [...tiered.heavy, ...tiered.light];
  }
  return [...tiered.light, ...tiered.heavy];
}

function isPaymentOrQuotaError(error) {
  const status = error?.response?.status;
  if (error?.quota === true) return true;
  if (status === 429 || status === 402) return true;
  const msg = String(
    error?.response?.data?.error?.message || error?.message || ''
  ).toLowerCase();
  return (
    msg.includes('quota') ||
    msg.includes('rate limit') ||
    msg.includes('rate_limit') ||
    msg.includes('payment required') ||
    msg.includes('insufficient') ||
    msg.includes('billing') ||
    msg.includes('credit') ||
    // Jaring kedua untuk Dahono: pesan bansos_exhausted tanpa status 402
    // tetap harus dianggap quota (Safe Lock), bukan di-retry.
    msg.includes('bansos')
  );
}

function isModelUnavailable(error) {
  const status = error?.response?.status;
  const msg = String(
    error?.response?.data?.error?.message || error?.message || ''
  ).toLowerCase();
  // K-10: recognise decommissioned models (Groq returns 400
  // model_decommissioned) so dead models enter cooldown instead of being
  // retried forever.
  if (
    msg.includes('decommissioned') ||
    msg.includes('model_decommissioned') ||
    msg.includes('model_not_found') ||
    msg.includes('has been decommissioned')
  ) {
    return true;
  }
  if (status === 404) return true;
  if (msg.includes('no longer available') || msg.includes('is not found')) return true;
  if (status !== 400 && status !== 403) return false;
  return (
    msg.includes('unavailable') ||
    msg.includes('not found') ||
    msg.includes('no endpoints')
  );
}

function extractSuggestedModel(error) {
  const msg = String(
    error?.response?.data?.error?.message || error?.message || ''
  );
  const m = msg.match(/models\/([a-z0-9._-]+)/i);
  if (m && m[1]) return m[1];
  return null;
}

async function callLLM(messages, config, options = {}) {
  const scan = scanMessages(messages);
  if (scan.detections.length > 0) {
    console.log(
      '[privacy] Secret detected & redacted:',
      formatDetections(scan.detections)
    );
    messages = scan.messages;
  }

  let primaryProvider = (config.provider || 'gemini').toLowerCase();
  let preferredModel = normalizeModelName(config.model);

  if (primaryProvider === 'llamacpp' && options.json === true) {
    console.log('[llm] Agent loop → cloud provider');
    primaryProvider = hasProviderKey('groq')
      ? 'groq'
      : hasProviderKey('gemini')
        ? 'gemini'
        : Object.keys(PROVIDERS).find((p) => hasProviderKey(p)) || 'gemini';
  }

  // HANYA provider yang ada key di .env
  const allWithKeys = Object.keys(PROVIDERS).filter(
    (p) => p !== primaryProvider && hasProviderKey(p)
  );
  const providerOrder = hasProviderKey(primaryProvider)
    ? [primaryProvider, ...allWithKeys]
    : allWithKeys;

  if (providerOrder.length === 0) {
    throw new Error(
      'Tidak ada provider dengan API key di .env. Isi minimal 1 key (GEMINI_API_KEY_1, GROQ_API_KEY, dll).'
    );
  }

  const taskTier = options.tier || (options.intent?.tier) || 'light';

  console.log(
    `[llm] Provider aktif (ada key): ${providerOrder.join(', ')} | Tier: ${taskTier.toUpperCase()}`
  );

  const available = [];
  const skipped = [];
  const deadProviders = new Set();

  for (const provider of providerOrder) {
    if (isProviderOnCooldown(provider)) {
      console.log(`[llm] Skipping provider ${provider} (cooldown)`);
      continue;
    }

    const models = getModelsForTier(provider, taskTier);
    if (!models.length) continue;

    let providerModels = [...models];
    // Prefer model yang baru sukses (hindari retry model 503 tiap step)
    if (
      lastGoodModel &&
      lastGoodModel.provider === provider &&
      !isModelUnhealthy(provider, lastGoodModel.model)
    ) {
      const g = lastGoodModel.model;
      providerModels = [g, ...models.filter((m) => m !== g)];
    }
    if (provider === primaryProvider && preferredModel) {
      if (!isModelUnhealthy(provider, preferredModel)) {
        if (models.includes(preferredModel) || preferredModel === lastGoodModel?.model) {
          providerModels = [
            preferredModel,
            ...providerModels.filter((m) => m !== preferredModel),
          ];
        } else if (!isModelUnhealthy(provider, preferredModel)) {
          // coba preferred sekali, tapi lastGood tetap di depan jika beda
          if (lastGoodModel?.provider === provider && lastGoodModel.model !== preferredModel) {
            providerModels = [
              lastGoodModel.model,
              preferredModel,
              ...models.filter((m) => m !== preferredModel && m !== lastGoodModel.model),
            ];
          } else {
            providerModels = [preferredModel, ...models.filter((m) => m !== preferredModel)];
          }
        }
      } else {
        // preferred sedang cooldown → skip, pakai lastGood / sisa list
        console.log(
          `[llm] Skip preferred ${provider}/${preferredModel} (cooldown)`
        );
      }
    }

    for (const model of providerModels) {
      if (isRateLimited(provider, model) || isModelUnhealthy(provider, model)) {
        skipped.push({ provider, model });
      } else {
        available.push({ provider, model });
      }
    }
  }

  const attemptOrder = [...available, ...skipped];
  let lastError = null;
  const triedSuggestions = new Set();

  for (const { provider, model } of attemptOrder) {
    if (deadProviders.has(provider) || isProviderOnCooldown(provider)) continue;
    if (isModelUnhealthy(provider, model)) {
      console.log(`[llm] Skipping ${provider}/${model} (masih cooldown)`);
      continue;
    }

    console.log(`[llm] Trying provider: ${provider} | model: ${model}`);

    try {
      let text;
      if (provider === 'llm7') text = await callLLM7(messages, model, options);
      else if (provider === 'sambanova') text = await callSambaNova(messages, model, options);
      else if (provider === 'groq') text = await callGroq(messages, model, options);
      else if (provider === 'dahono') text = await callDahono(messages, model, options);
      else if (provider === 'llamacpp') text = await callLlamaCpp(messages, model, options);
      else if (provider === 'gemini') text = await callGemini(messages, model, options);
      else if (provider === 'openrouter') text = await callOpenRouter(messages, model, options);
      else if (provider === 'mistral') text = await callMistral(messages, model, options);
      else throw new Error(`Provider ${provider} belum memiliki adapter.`);

      lastGoodModel = { provider, model }; saveHealthState();
      console.log(`[llm] ✓ pakai ${provider}/${model} (sticky untuk request berikutnya)`);
      return text;
    } catch (error) {
      lastError = error;
      const status = error.response?.status;
      const msg = String(error.message || '').toLowerCase();

      if (isPaymentOrQuotaError(error)) {
        try {
          markRateLimited(provider, model, { lastError: error.message });
        } catch (_) {}
        markProviderCooldown(provider);
        deadProviders.add(provider);
        console.log(
          `[llm] ${provider}/${model} quota/402 → skip provider, pindah AI lain...`
        );
        continue;
      }

      if (isModelUnavailable(error)) {
        markModelUnhealthy(provider, model);
        console.log(
          `[llm] ${provider}/${model} tidak tersedia → cooldown, coba model lain...`
        );
        const suggested = extractSuggestedModel(error);
        if (
          suggested &&
          provider === 'gemini' &&
          !triedSuggestions.has(suggested) &&
          suggested !== model
        ) {
          triedSuggestions.add(suggested);
          console.log(`[llm] Mencoba model saran API: ${suggested}`);
          try {
            return await callGemini(messages, suggested, options);
          } catch (e2) {
            lastError = e2;
            markModelUnhealthy(provider, suggested);
          }
        }
        continue;
      }

      if (isTransientError(error)) {
        const code = extractStatusCode(error) || status || 'transient';
        markModelUnhealthy(provider, model, TRANSIENT_COOLDOWN_MS);
        // Jangan pakai model ini sebagai preferred lagi di step agent berikutnya
        if (lastGoodModel && lastGoodModel.provider === provider && lastGoodModel.model === model) {
          lastGoodModel = null;
          saveHealthState();
        }
        console.log(
          `[llm] ${provider}/${model} high-demand/503 (${code}) → skip ${TRANSIENT_COOLDOWN_MS / 1000}s, coba model lain...`
        );
        continue;
      }

      if (
        status === 401 ||
        msg.includes('api key') ||
        msg.includes('tidak ditemukan') ||
        msg.includes('unauthorized')
      ) {
        deadProviders.add(provider);
        console.log(`[llm] ${provider} auth error → skip provider`);
        continue;
      }

      console.log(`[llm] ${provider}/${model} gagal: ${error.message}`);
      continue;
    }
  }

  throw lastError || new Error('Semua provider AI sedang tidak tersedia.');
}


/**
 * Probe provider/model saat startup.
 * Model yang gagal → cooldown; yang sukses → lastGoodModel + ready list.
 * Env: WARMUP_SKIP=1 untuk lewati; WARMUP_ALL_MODELS=1 untuk test semua model (default: stop per-provider setelah 1 sukses).
 */
function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timeout ' + ms + 'ms')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function warmupProviders(config = {}) {
  if (String(process.env.WARMUP_SKIP || '').trim() === '1') {
    console.log('[warmup] dilewati (WARMUP_SKIP=1)');
    return { ready: [], failed: [], skipped: true };
  }

  const probeAllModels = String(process.env.WARMUP_ALL_MODELS || '').trim() === '1';
  const primary = (config.provider || 'gemini').toLowerCase();
  const preferredModel = normalizeModelName(config.model);

  const providerOrder = [];
  if (hasProviderKey(primary)) providerOrder.push(primary);
  for (const p of Object.keys(PROVIDERS)) {
    if (p !== primary && hasProviderKey(p)) providerOrder.push(p);
  }

  if (!providerOrder.length) {
    console.log('[warmup] tidak ada provider ber-key — skip');
    return { ready: [], failed: [], skipped: true };
  }

  const messages = [{ role: 'user', content: 'Reply with exactly one word: ok' }];
  const ready = [];
  const failed = [];

  console.log('[warmup] mengecek model yang ready...');

  for (const provider of providerOrder) {
    let models = [...getModels(provider)];
    if (provider === primary && preferredModel) {
      models = [
        preferredModel,
        ...models.filter((m) => m !== preferredModel),
      ];
    }

    let providerHasReady = false;

    for (const model of models) {
      if (isModelUnhealthy(provider, model) || isRateLimited(provider, model)) {
        console.log(`[warmup] skip ${provider}/${model} (sudah cooldown)`);
        continue;
      }

      process.stdout.write(`[warmup] test ${provider}/${model} ... `);
      try {
        let text;
        await withTimeout((async () => {
          if (provider === 'llm7') text = await callLLM7(messages, model, {});
          else if (provider === 'sambanova') text = await callSambaNova(messages, model, {});
          else if (provider === 'groq') text = await callGroq(messages, model, {});
          else if (provider === 'dahono') text = await callDahono(messages, model, {});
          else if (provider === 'llamacpp') text = await callLlamaCpp(messages, model, {});
          else if (provider === 'gemini') text = await callGemini(messages, model, {});
          else if (provider === 'openrouter') text = await callOpenRouter(messages, model, {});
          else if (provider === 'mistral') text = await callMistral(messages, model, {});
          else throw new Error('no adapter');
        })(), 5000);

        lastGoodModel = { provider, model }; saveHealthState();
        ready.push({ provider, model });
        providerHasReady = true;
        console.log('OK');

        // Default: 1 sukses per provider cukup (hemat kuota)
        if (!probeAllModels) break;
      } catch (error) {
        const msg = String(error.message || error).slice(0, 120);
        failed.push({ provider, model, error: msg });
        console.log('FAIL');

        if (isPaymentOrQuotaError(error)) {
          markProviderCooldown(provider);
          try {
            markRateLimited(provider, model, { lastError: msg });
          } catch (_) {}
          console.log(`[warmup] ${provider} quota/402 → skip sisa model provider ini`);
          break;
        }

        if (isModelUnavailable(error) || isTransientError(error)) {
          const ms = isTransientError(error) ? TRANSIENT_COOLDOWN_MS : MODEL_COOLDOWN_MS;
          markModelUnhealthy(provider, model, ms);
        } else {
          markModelUnhealthy(provider, model, TRANSIENT_COOLDOWN_MS);
        }
      }
    }

    if (!providerHasReady) {
      console.log(`[warmup] ${provider}: tidak ada model ready`);
    }
  }

  console.log('');
  if (ready.length) {
    console.log('[warmup] ready:');
    for (const r of ready) {
      const mark =
        lastGoodModel &&
        lastGoodModel.provider === r.provider &&
        lastGoodModel.model === r.model
          ? ' ← default'
          : '';
      console.log(`  ✓ ${r.provider}/${r.model}${mark}`);
    }
  } else {
    console.log('[warmup] ⚠ tidak ada model yang merespons');
  }
  if (failed.length) {
    console.log('[warmup] gagal / cooldown:');
    for (const f of failed) {
      console.log(`  ✗ ${f.provider}/${f.model}`);
    }
  }
  console.log('');

  return { ready, failed, skipped: false };
}

function getLastGoodModel() {
  return lastGoodModel ? { ...lastGoodModel } : null;
}

function getReadyModelsSnapshot() {
  const ready = [];
  for (const provider of Object.keys(PROVIDERS)) {
    if (!hasProviderKey(provider)) continue;
    for (const model of getModels(provider)) {
      if (!isModelUnhealthy(provider, model) && !isRateLimited(provider, model)) {
        ready.push({ provider, model });
      }
    }
  }
  return ready;
}


loadHealthState();

module.exports = {
  callLLM,
  PROVIDERS,
  getModels,
  getModelsForTier,
  hasProviderKey,
  normalizeModelName,
  warmupProviders,
  getLastGoodModel,
  getReadyModelsSnapshot,
  // Exported for tests (scripts/test-security-critical.js, test-dahono.js).
  isModelUnavailable,
  isPaymentOrQuotaError,
};
