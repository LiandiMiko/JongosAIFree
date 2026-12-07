/**
 * Regression tests — paket "pemilik bisa masuk lagi" (re-check 7 Des 2026).
 *
 * Bug yang dikunci di sini:
 * 1. Tombol ALLOW WebUI selalu gagal (route approve tidak memanggil
 *    approveRequest sebelum executeApprovedRequest).
 * 2. Setup wizard tidak menanyakan ID Telegram -> allowlist kosong ->
 *    bot menolak pemiliknya sendiri.
 * 3. index.js tidak mengenal provider dahono -> user Dahono-only ditolak boot.
 * 4. Link /dashboard mendarat di JSON 401 mentah (navigasi browser tidak
 *    bisa mengirim header Authorization).
 * 5. Token salah tersimpan = terkunci selamanya (tidak ada gerbang login /
 *    tombol ganti token).
 * 6. Refresh/interval dashboard jalan sebelum login.
 *
 * Semua kredensial dummy, provider di-mock lokal. Tanpa network keluar.
 * Run: node scripts/test-owner-access.js
 */
const fs = require('fs');
const http = require('http');
const path = require('path');

const WEB_PORT = 18769;
const MOCK_PORT = 18770;
const TOKEN = 'dummy-owner-token-123';

// Env dummy SEBELUM require modul apa pun (adapter membaca env saat load).
process.env.WEBUI_AUTH_TOKEN = TOKEN;
process.env.GROQ_API_KEY = 'dummy-groq-key';
process.env.GROQ_URL = `http://127.0.0.1:${MOCK_PORT}/v1`;
for (const k of [
  'GEMINI_API_KEY', 'GEMINI_API_KEY_1', 'GEMINI_API_KEY_2', 'GEMINI_API_KEY_3',
  'OPENROUTER_API_KEY', 'MISTRAL_API_KEY', 'SAMBANOVA_API_KEY',
  'DAHONO_API_KEY', 'LLM7_API_KEY', 'LLAMACPP_URL',
]) delete process.env[k];

let failed = 0;
let passed = 0;
function ok(name, cond, extra = '') {
  if (cond) {
    passed++;
    console.log(`✓ ${name}`);
  } else {
    failed++;
    console.error(`✗ ${name}${extra ? ' — ' + extra : ''}`);
  }
}

function httpReq(method, urlPath, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: WEB_PORT,
        path: urlPath,
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(data ? { 'Content-Type': 'application/json' } : {}),
        },
      },
      (res) => {
        let buf = '';
        res.on('data', (c) => { buf += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(buf); } catch {}
          resolve({ status: res.statusCode, body: buf, json });
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function main() {
  // Mock provider OpenAI-compatible (seam resmi GROQ_URL).
  const mock = http.createServer((req, res) => {
    let buf = '';
    req.on('data', (c) => { buf += c; });
    req.on('end', () => {
      const content = buf.includes('jongos-owner-ok')
        ? JSON.stringify({ action: 'final', reply: 'Tool selesai: jongos-owner-ok' })
        : JSON.stringify({ action: 'final', reply: 'Halo dari mock.' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }));
    });
  });
  await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));

  const { startWebUI } = require('../src/webui');
  const { createApproval, denyRequest, getApproval } = require('../src/approval');
  const server = startWebUI({
    agentName: 'Test',
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
    webPort: WEB_PORT,
  });
  await new Promise((r) => server.on('listening', r));

  try {
    // ---- 4. Dashboard bisa dibuka dari link-nya; data tetap terkunci ----
    const dash = await httpReq('GET', '/dashboard');
    ok('GET /dashboard tanpa token → 200 halaman (bukan JSON 401)', dash.status === 200, `dapat ${dash.status}`);
    ok('halaman dashboard memuat gerbang login', dash.body.includes('id="login-gate"'));
    const infoNo = await httpReq('GET', '/api/info');
    ok('/api/info tanpa token tetap 401 (data terkunci)', infoNo.status === 401, `dapat ${infoNo.status}`);
    const infoBad = await httpReq('GET', '/api/info', { token: 'salah' });
    ok('/api/info token salah tetap 401', infoBad.status === 401, `dapat ${infoBad.status}`);

    // ---- 1. Approve WebUI jalur sah pemilik berhasil ----
    const mine = createApproval('web-owner', 'shell', { command: 'echo jongos-owner-ok' }, { label: 'HIGH' }, {});
    const approved = await httpReq('POST', '/api/approvals/approve', {
      token: TOKEN,
      body: { requestId: mine.requestId },
    });
    ok('approve WebUI oleh pemilik → 200 ok', approved.status === 200 && approved.json && approved.json.ok === true,
      `dapat ${approved.status} ${approved.body.slice(0, 160)}`);
    ok('reply final sesudah approve tampil', !!(approved.json && String(approved.json.reply || '').includes('jongos-owner-ok')),
      approved.body.slice(0, 160));

    // Approve kedua request yang sama tidak mengeksekusi ulang.
    const again = await httpReq('POST', '/api/approvals/approve', {
      token: TOKEN,
      body: { requestId: mine.requestId },
    });
    ok('approve kedua request sama → 400', again.status === 400, `dapat ${again.status}`);

    // ---- 1b. Approval milik user lain tidak bisa disetujui via WebUI ----
    const others = createApproval('telegram-user-999', 'shell', { command: 'echo jongos-owner-ok' }, { label: 'HIGH' }, {});
    const steal = await httpReq('POST', '/api/approvals/approve', {
      token: TOKEN,
      body: { requestId: others.requestId },
    });
    ok('approve approval milik user lain via WebUI → 400', steal.status === 400, `dapat ${steal.status}`);
    ok('approval user lain tetap pending (tidak dieksekusi)',
      getApproval(others.requestId) && getApproval(others.requestId).status === 'pending');
    denyRequest(others.requestId, 'telegram-user-999');

    // ---- 1c. Tanpa token / token salah: 401, tetap pending ----
    const pending = createApproval('web-owner', 'shell', { command: 'echo jongos-owner-ok' }, { label: 'HIGH' }, {});
    const noTok = await httpReq('POST', '/api/approvals/approve', { body: { requestId: pending.requestId } });
    ok('approve tanpa token → 401', noTok.status === 401, `dapat ${noTok.status}`);
    const badTok = await httpReq('POST', '/api/approvals/approve', {
      token: 'salah',
      body: { requestId: pending.requestId },
    });
    ok('approve token salah → 401', badTok.status === 401, `dapat ${badTok.status}`);
    ok('approval tetap pending sesudah percobaan tanpa token sah',
      getApproval(pending.requestId) && getApproval(pending.requestId).status === 'pending');

    // Deny lalu approve → 400.
    const denied = await httpReq('POST', '/api/approvals/deny', {
      token: TOKEN,
      body: { requestId: pending.requestId },
    });
    ok('deny oleh pemilik → 200 ok', denied.status === 200 && denied.json && denied.json.ok === true, `dapat ${denied.status}`);
    const afterDeny = await httpReq('POST', '/api/approvals/approve', {
      token: TOKEN,
      body: { requestId: pending.requestId },
    });
    ok('approve sesudah deny → 400', afterDeny.status === 400, `dapat ${afterDeny.status}`);

    // ---- 503 fail-closed bila token belum dikonfigurasi ----
    delete process.env.WEBUI_AUTH_TOKEN;
    const noCfg = await httpReq('GET', '/api/info', { token: TOKEN });
    ok('token belum dikonfigurasi → 503 fail-closed', noCfg.status === 503, `dapat ${noCfg.status}`);
    process.env.WEBUI_AUTH_TOKEN = TOKEN;
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => mock.close(r));
  }

  // ---- 2. Setup wizard menanyakan ID Telegram ----
  const { parseTelegramUserIds } = require('../setup');
  ok('parseTelegramUserIds("123456789") → [123456789]',
    JSON.stringify(parseTelegramUserIds('123456789')) === '[123456789]');
  ok('parseTelegramUserIds("123, 456,123") → [123,456] (dedup)',
    JSON.stringify(parseTelegramUserIds('123, 456,123')) === '[123,456]');
  ok('parseTelegramUserIds("@username") → null (ditolak)',
    parseTelegramUserIds('@username') === null);
  ok('parseTelegramUserIds("") → []',
    JSON.stringify(parseTelegramUserIds('')) === '[]');
  const setupSrc = fs.readFileSync(path.join(__dirname, '..', 'setup.js'), 'utf-8');
  ok('wizard menyebut @userinfobot', setupSrc.includes('@userinfobot'));
  ok('wizard menulis TELEGRAM_ALLOWED_USER_IDS ke .env', setupSrc.includes('TELEGRAM_ALLOWED_USER_IDS='));
  ok('wizard menulis allowedTelegramUserIds ke config.json', setupSrc.includes('cfg.allowedTelegramUserIds'));

  // ---- 3. index.js mengenali dahono ----
  const indexSrc = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf-8');
  ok('index.js membaca DAHONO_API_KEY', indexSrc.includes('process.env.DAHONO_API_KEY'));
  ok('index.js mendaftarkan dahono di providerKeys', /dahono:\s*hasDahono/.test(indexSrc));
  ok('index.js punya model default dahono', indexSrc.includes("dahono: 'dahono/deepseek-v4.1-flash'"));

  // ---- 5+6. Gerbang login, tombol ganti token, interval sesudah login ----
  for (const page of ['index.html', 'dashboard.html']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', page), 'utf-8');
    ok(`${page}: ada gerbang login`, src.includes('id="login-gate"') && src.includes('id="login-token"'));
    ok(`${page}: ada tombol ganti token`, src.includes('id="change-token-btn"'));
    ok(`${page}: token salah dihapus dari browser`, src.includes("localStorage.removeItem('jongosWebuiToken')"));
    ok(`${page}: tidak lagi memakai window.prompt untuk token`, !src.includes('window.prompt'));
  }
  const dashSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'dashboard.html'), 'utf-8');
  ok('dashboard: interval hanya di dalam callback login',
    dashSrc.indexOf('initWebuiAuth(') > -1 &&
    dashSrc.indexOf('initWebuiAuth(') < dashSrc.indexOf('setInterval('));

  console.log(`\n${passed} lolos, ${failed} gagal.`);
  if (failed > 0) process.exit(1);
  console.log('All owner-access tests passed.');
}

main().catch((err) => {
  console.error('Test error:', err);
  process.exit(1);
});
