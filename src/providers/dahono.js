const axios = require('axios');
const { recordUsage, markSuccess, markRateLimited } = require('../llm-status');

// Dahono AI Gateway — OpenAI-compatible (https://gateway.dahono.com/v1).
// Bansos Desember 2026: kuota token gratis, klaim sekali per akun
// terverifikasi di https://router.dahono.com/bansos (berlaku s.d. 31 Des 2026).
// Safe Lock default ON: bila kuota Bansos habis, gateway mengembalikan error
// bansos_exhausted dan request BERHENTI — tidak otomatis memakai saldo
// berbayar. Header X-Dahono-Bansos-Fallback: allow-paid hanya dikirim bila
// env DAHONO_BANSOS_FALLBACK=allow-paid (opt-in eksplisit).
const DAHONO_URL = process.env.DAHONO_BASE_URL || 'https://gateway.dahono.com/v1';

function getApiKey() {
  return process.env.DAHONO_API_KEY;
}

function isBansosExhausted(error) {
  const msg = String(
    error?.response?.data?.error?.message || error?.message || ''
  ).toLowerCase();
  const code = String(
    error?.response?.data?.error?.code || error?.code || ''
  ).toLowerCase();
  return (
    msg.includes('bansos_exhausted') ||
    msg.includes('bansos') ||
    code.includes('bansos_exhausted')
  );
}

async function callDahono(messages, model, options = {}) {
  const apiKey = getApiKey();

  if (!apiKey) {
    throw new Error('DAHONO_API_KEY tidak ditemukan di .env');
  }

  const allowPaid =
    String(process.env.DAHONO_BANSOS_FALLBACK || '').trim().toLowerCase() ===
    'allow-paid';

  try {
    const response = await axios.post(
      `${DAHONO_URL}/chat/completions`,
      {
        model,
        messages,
        max_tokens: options.maxTokens || options.max_tokens || 2048,
        temperature: options.temperature !== undefined ? options.temperature : 0.7,
        ...(options.json ? { response_format: { type: 'json_object' } } : {}),
      },
      {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          ...(allowPaid ? { 'X-Dahono-Bansos-Fallback': 'allow-paid' } : {}),
        },
        timeout: 60000,
      }
    );

    const text = response.data?.choices?.[0]?.message?.content?.trim();

    if (!text) {
      throw new Error('Dahono tidak mengembalikan response.');
    }

    const usage = response.data?.usage || {};

    recordUsage('dahono', model, {
      inputTokens: usage.prompt_tokens,
      outputTokens: usage.completion_tokens,
      totalTokens: usage.total_tokens,
    });
    markSuccess('dahono', model, { lastError: null });

    return text;
  } catch (error) {
    const status = error.response?.status;
    if (status === 429 || status === 402 || isBansosExhausted(error)) {
      const retryAfter = error.response?.headers?.['retry-after'];
      const retrySec = retryAfter ? Number(retryAfter) : null;
      const msg =
        error.response?.data?.error?.message ||
        error.message ||
        'Dahono quota/bansos habis';

      markRateLimited('dahono', model, {
        retryAfter: retrySec,
        lastError: msg,
      });

      const err = new Error(`Dahono quota/bansos habis: ${msg}`);
      err.quota = true;
      err.retryAfter = retrySec;
      throw err;
    }
    throw error;
  }
}

module.exports = {
  callDahono,
  isBansosExhausted,
};
