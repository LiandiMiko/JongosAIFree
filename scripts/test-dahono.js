// Tes provider Dahono — tanpa key asli (key dummy + mock axios saja).
// Pola: scripts/test-routing.js / test-security-critical.js (ok() + exit 1).
const axios = require('axios');
const {
  PROVIDERS,
  getModels,
  getModelsForTier,
  hasProviderKey,
  normalizeModelName,
  isPaymentOrQuotaError,
} = require('../src/providers');
const { callDahono, isBansosExhausted } = require('../src/providers/dahono');

function ok(cond, msg) {
  console.log(`${cond ? '✓' : '✗'} ${msg}`);
  if (!cond) process.exit(1);
}

const DUMMY_KEY = 'dummy-key-untuk-tes';
const origPost = axios.post;

function mockPost(fn) {
  axios.post = fn;
}

function restorePost() {
  axios.post = origPost;
}

function axiosError(status, message, code) {
  const err = new Error(message);
  err.response = {
    status,
    data: { error: { message, code: code || '' } },
    headers: {},
  };
  return err;
}

async function main() {
  console.log('=== TEST PROVIDER DAHONO (BANSOS) ===\n');

  // 1. Provider terdaftar
  ok(PROVIDERS.dahono && PROVIDERS.dahono.name === 'Dahono', 'PROVIDERS.dahono terdaftar (nama Dahono)');
  const models = getModels('dahono');
  ok(
    JSON.stringify(models) ===
      JSON.stringify([
        'dahono/deepseek-v4.1-flash',
        'dahono/deepseek-v4-flash',
        'dahono/glm-5.3-flash',
        'dahono/kimi-k2.8',
        'dahono/mimo-v2.6-flash',
      ]),
    'getModels(dahono) = 5 model yang direncanakan'
  );

  // 2. Tier benar
  ok(
    getModelsForTier('dahono', 'light')[0] === 'dahono/deepseek-v4.1-flash',
    'Dahono LIGHT tier dimulai dari dahono/deepseek-v4.1-flash'
  );
  ok(
    getModelsForTier('dahono', 'heavy')[0] === 'dahono/deepseek-v4.1-flash-1017',
    'Dahono HEAVY tier dimulai dari dahono/deepseek-v4.1-flash-1017'
  );

  // 3. Deteksi key (set/unset hanya di dalam proses tes ini)
  delete process.env.DAHONO_API_KEY;
  ok(hasProviderKey('dahono') === false, 'hasProviderKey(dahono) false tanpa DAHONO_API_KEY');
  process.env.DAHONO_API_KEY = DUMMY_KEY;
  ok(hasProviderKey('dahono') === true, 'hasProviderKey(dahono) true dengan DAHONO_API_KEY dummy');

  // 4. Prefix dahono/ TIDAK boleh dipotong
  ok(
    normalizeModelName('dahono/deepseek-v4.1-flash') === 'dahono/deepseek-v4.1-flash',
    "normalizeModelName tidak memotong prefix 'dahono/'"
  );

  // 5. Request yang dibentuk benar (mock axios — tanpa network)
  let captured = null;
  mockPost(async (url, body, opts) => {
    captured = { url, body, headers: opts.headers };
    return {
      data: {
        choices: [{ message: { content: '  ok  ' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
    };
  });
  try {
    delete process.env.DAHONO_BANSOS_FALLBACK;
    const text = await callDahono(
      [{ role: 'user', content: 'halo' }],
      'dahono/deepseek-v4.1-flash',
      {}
    );
    ok(text === 'ok', 'callDahono mengembalikan isi pesan (trim)');
    ok(
      captured.url === 'https://gateway.dahono.com/v1/chat/completions',
      'callDahono POST ke https://gateway.dahono.com/v1/chat/completions'
    );
    ok(
      captured.headers.Authorization === `Bearer ${DUMMY_KEY}`,
      'callDahono kirim Authorization: Bearer DAHONO_API_KEY'
    );
    ok(
      captured.body.model === 'dahono/deepseek-v4.1-flash' &&
        captured.body.max_tokens === 2048,
      'callDahono kirim model + max_tokens 2048'
    );
    ok(
      !('X-Dahono-Bansos-Fallback' in captured.headers),
      'Default: TIDAK ada header X-Dahono-Bansos-Fallback (Safe Lock)'
    );

    // Header fallback hanya bila env opt-in
    process.env.DAHONO_BANSOS_FALLBACK = 'allow-paid';
    await callDahono([{ role: 'user', content: 'halo' }], 'dahono/deepseek-v4.1-flash', {});
    ok(
      captured.headers['X-Dahono-Bansos-Fallback'] === 'allow-paid',
      'DAHONO_BANSOS_FALLBACK=allow-paid -> header fallback dikirim'
    );
    delete process.env.DAHONO_BANSOS_FALLBACK;
  } finally {
    restorePost();
  }

  // 6. Error mapping -> quota (router fallback, bukan retry)
  const quotaCases = [
    ['HTTP 402', axiosError(402, 'Payment Required')],
    ['HTTP 429', axiosError(429, 'Too Many Requests')],
    [
      'bansos_exhausted tanpa status 402',
      (() => {
        const e = new Error('bansos_exhausted: Token Bansos Anda habis');
        return e;
      })(),
    ],
    [
      'bansos_exhausted di error.code',
      axiosError(400, 'Request gagal', 'bansos_exhausted'),
    ],
  ];
  for (const [label, errToThrow] of quotaCases) {
    mockPost(async () => {
      throw errToThrow;
    });
    try {
      await callDahono([{ role: 'user', content: 'halo' }], 'dahono/deepseek-v4.1-flash', {});
      ok(false, `${label} -> seharusnya menolak`);
    } catch (e) {
      ok(e.quota === true, `${label} -> error dilempar dengan quota === true`);
    } finally {
      restorePost();
    }
  }
  ok(
    isBansosExhausted(new Error('bansos_exhausted: Token Bansos Anda habis')) === true,
    'isBansosExhausted mengenali pesan bansos_exhausted'
  );
  ok(
    isPaymentOrQuotaError({ message: 'bansos_exhausted: Token Bansos Anda habis' }) === true,
    "isPaymentOrQuotaError mengenali kata 'bansos' (jaring kedua)"
  );
  ok(
    isPaymentOrQuotaError({
      response: { data: { error: { message: 'bansos_exhausted' } } },
    }) === true,
    "isPaymentOrQuotaError mengenali bansos_exhausted di response.data.error.message"
  );

  // 7. Tanpa key -> tolak dengan pesan yang menyebut DAHONO_API_KEY
  delete process.env.DAHONO_API_KEY;
  try {
    await callDahono([{ role: 'user', content: 'halo' }], 'dahono/deepseek-v4.1-flash', {});
    ok(false, 'Tanpa key -> seharusnya menolak');
  } catch (e) {
    ok(
      String(e.message).includes('DAHONO_API_KEY'),
      'Tanpa key -> error menyebut DAHONO_API_KEY'
    );
  }

  console.log('\nAll Dahono provider tests passed successfully!');
}

main().catch((e) => {
  console.error('✗ Dahono test failed:', e && e.message);
  process.exit(1);
});
