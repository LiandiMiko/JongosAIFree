const { Bot, InlineKeyboard } = require('grammy');
const {
  runAgent,
  executeApprovedRequest,
  continueAgentAfterApproval,
} = require('./agent-loop');
const {
  approveRequest,
  denyRequest,
} = require('./approval');
const { addMessage, getHistory } = require('./memory');
const { isAllowedTelegramUser, getAllowedTelegramUserIds } = require('./telegram-auth');

/**
 * K-03: reject any sender not on the allowlist, before ANY processing.
 * Returns true when the update was rejected (caller must return).
 * Fail-closed: an empty allowlist refuses everyone.
 */
function rejectIfNotAllowed(ctx, config, where) {
  if (isAllowedTelegramUser(ctx, config)) return false;
  const senderId = ctx && ctx.from ? ctx.from.id : '?';
  console.log(`[telegram] Ditolak (${where}): tg-${senderId} tidak ada di allowlist.`);
  if (ctx && typeof ctx.reply === 'function') {
    ctx.reply('⛔ Bot ini privat.').catch(() => {});
  }
  if (ctx && typeof ctx.answerCallbackQuery === 'function') {
    ctx.answerCallbackQuery({ text: 'Bot ini privat.', show_alert: true }).catch(() => {});
  }
  return true;
}

/**
 * Start the Telegram bot gateway
 * @param {Object} config - App configuration
 */
const AGENT_TRIGGERS = [
  // Obsidian
  /\bnote\b/i, /\bcatat\b/i, /\bcari\b/i, /\bbaca\b/i,
  /\bbuka\b/i, /\bbukain\b/i, /\bshow\b/i, /\bdisplay\b/i,
  /\bfile\b/i, /\bdokumen\b/i, /\btampilkan\b/i, /\bliat\b/i,
  /\bobsidian\b/i, /\bvault\b/i, /\btag\b/i, /\bbacklink\b/i,
  /\bknowledge\b/i, /\bprogres\b/i, /\bprogress\b/i,
  /\bfolder\b/i, /\bstruktur\b/i, /\btree\b/i, /\bdirektori\b/i,
  /\blist.*folder\b/i, /\bfolder.*apa\b/i, /\bisi folder\b/i,
  // File
  /\bread:/i, /\bbaca file\b/i, /\bwrite:/i,
  // Shell
  /\bjalankan\b/i, /\bshell\b/i, /\brun:/i, /\bcommand\b/i,
  // Device
  /\bbaterai\b/i, /\bbattery\b/i, /\bdevice\b/i, /\binfo hp\b/i,
  // Skills
  /\bskill\b/i, /\bclawd-scan\b/i, /\bping\b/i,
  /^(?:agent-plan|plan|lihat plan|hapus plan|buat plan:|create plan:)/i,
  /^(?:agent-task:|task|tasks|antrian|task\s+(?:list|next|add:|done:|cancel:)|tambah task:)/i,
  /^(?:trace|traces|agent-trace|jejak)(?::|\s|$)/i,

  // Real-time data (butuh fetch)
  /\bberita\b/i, /\bnews\b/i,
  /\bcuaca\b/i, /\bweather\b/i,
  /\bharga\b/i, /\bprice\b/i, /\bkurs\b/i,
  /\bbtc\b/i, /\bbitcoin\b/i, /\beth\b/i, /\bcrypto\b/i,
  /\bsaham\b/i, /\bstock\b/i,
  /\bskor\b/i, /\bhasil pertandingan\b/i,
  /\bterbaru\b/i, /\bterkini\b/i, /\bhari ini\b/i,
  /\bsekarang\b/i, /\brealtime\b/i, /\breal-time\b/i,
  /\bcek di internet\b/i, /\bcari di internet\b/i, /\bgoogle\b/i,
  /\burl\b/i, /\bwebsite\b/i, /\blink\b/i,
  /https?:\/\//i,
];

function needsAgentLoop(text) {
  const t = text.trim();
  if (!t) return false;
  // Slash command
  if (t.startsWith('/')) return false;
  // Status API/token → jangan masuk agent/vault
  try {
    const { isProviderStatusQuery } = require('./status-report');
    if (isProviderStatusQuery(t)) return false;
  } catch (_) {}
  // Perintah simpan note eksplisit
  try {
    const { isExplicitSaveCommand } = require('./import-to-vault');
    if (isExplicitSaveCommand(t)) return false;
  } catch (_) {}
  // Trigger words
  return AGENT_TRIGGERS.some(re => re.test(t));
}

function startTelegram(config) {
  if (!config.telegramToken) {
    console.log(
      '[telegram] No token configured — Telegram bot disabled'
    );
    return;
  }

  const bot = new Bot(config.telegramToken);

  // K-03: fail-closed — without an allowlist the bot refuses everyone.
  if (getAllowedTelegramUserIds(config).length === 0) {
    console.warn(
      '[telegram] WARNING: TELEGRAM_ALLOWED_USER_IDS / allowedTelegramUserIds kosong — ' +
        'bot akan menolak semua orang sampai ID pemilik diisi. ' +
        'Cek ID kamu: kirim /start ke @userinfobot di Telegram.'
    );
  }

  // ==============================
  // Normal text message
  // ==============================
  // === Handler: file document → vault / AI-chat import ===
  bot.on('message:document', async (ctx) => {
    if (rejectIfNotAllowed(ctx, config, 'document')) return;
    const userId = `tg-${ctx.from.id}`;
    const doc = ctx.message.document;
    const caption = (ctx.message.caption || '').trim();

    console.log(`[telegram] DOC from ${userId}: ${doc.file_name} (${doc.file_size} bytes)`);

    try {
      await ctx.replyWithChatAction('typing');

      const allowedExt = ['.json', '.md', '.txt', '.markdown'];
      const ext = (doc.file_name || '').toLowerCase().match(/\.[a-z0-9]+$/)?.[0] || '';

      if (!allowedExt.includes(ext)) {
        await ctx.reply(
          `❌ Format tidak didukung: ${ext || '(tanpa ekstensi)'}\n` +
            'Hanya: .md, .txt, .markdown, .json\n\n' +
            'Atau kirim teks dengan:\n' +
            '`/save Judul` lalu isi di baris berikutnya\n' +
            '`simpan note: Judul` + isi\n' +
            '`simpan:` + teks panjang'
        );
        return;
      }

      if (doc.file_size > 20 * 1024 * 1024) {
        await ctx.reply('❌ File terlalu besar (max 20 MB).');
        return;
      }

      const file = await ctx.api.getFile(doc.file_id);
      const token = config.telegramToken;
      const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;

      const fs = require('fs');
      const path = require('path');
      const https = require('https');

      const inbox = path.join(__dirname, '..', 'data', 'imports', 'inbox');
      fs.mkdirSync(inbox, { recursive: true });

      const safeName = String(doc.file_name || 'import.txt').replace(
        /[^a-zA-Z0-9._-]/g,
        '_'
      );
      const destPath = path.join(inbox, `${Date.now()}-${safeName}`);

      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(destPath);
        https
          .get(url, (res) => {
            if (res.statusCode !== 200) {
              reject(new Error(`download failed: HTTP ${res.statusCode}`));
              return;
            }
            res.pipe(ws);
            ws.on('finish', () => ws.close(resolve));
            ws.on('error', reject);
          })
          .on('error', reject);
      });

      console.log(`[telegram] File saved: ${destPath}`);

      // .json → coba import AI chats; selain itu → note vault
      if (ext === '.json') {
        const { execFile } = require('child_process');
        const util = require('util');
        const execFileAsync = util.promisify(execFile);
        const scriptPath = path.join(
          __dirname,
          '..',
          'scripts',
          'import-ai-chats.js'
        );
        try {
          const { stdout, stderr } = await execFileAsync(
            'node',
            [scriptPath, '--file', destPath],
            { timeout: 120000, maxBuffer: 10 * 1024 * 1024 }
          );
          console.log('[telegram] Import AI chat output:\n' + stdout);
          if (stderr) console.log('[telegram] Import stderr:', stderr);
          const lines = stdout.split('\n').filter(Boolean);
          const summary = lines.find((l) => l.includes('format=')) || '';
          await ctx.reply(
            [
              '✅ *Import chat AI selesai*',
              '',
              `File: \`${safeName}\``,
              summary ? summary.trim() : '',
              '',
              'Cek vault: `07 Imported/AI Chats/`',
            ]
              .filter(Boolean)
              .join('\n'),
            { parse_mode: 'Markdown' }
          );
        } catch (aiErr) {
          // Fallback: simpan raw JSON sebagai note
          const content = fs.readFileSync(destPath, 'utf8');
          const { saveFileContentAsNote } = require('./import-to-vault');
          const result = saveFileContentAsNote({
            originalName: safeName.replace(/\.json$/i, '.md'),
            content:
              '```json\n' +
              content.slice(0, 100000) +
              '\n```',
            caption,
          });
          if (result.ok) {
            await ctx.reply(
              `✅ JSON disimpan sebagai note (bukan format chat AI):\n\`${result.rel}\``
            );
          } else {
            await ctx.reply(`❌ Import gagal: ${aiErr.message}`);
          }
        }
        return;
      }

      // .md / .txt → vault note
      const content = fs.readFileSync(destPath, 'utf8');
      const { saveFileContentAsNote } = require('./import-to-vault');
      const result = saveFileContentAsNote({
        originalName: doc.file_name || safeName,
        content,
        caption,
      });

      if (!result.ok) {
        await ctx.reply(`❌ Gagal simpan ke vault: ${result.error}`);
        return;
      }

      await ctx.reply(
        [
          '✅ *File disimpan ke vault*',
          '',
          `Note: \`${result.rel}\``,
          caption ? `Caption: ${caption}` : '',
          '',
          '_Folder default: Inbox/Imports_',
        ]
          .filter(Boolean)
          .join('\n'),
        { parse_mode: 'Markdown' }
      );
    } catch (err) {
      console.error('[telegram] Import error:', err.message);
      await ctx.reply(`❌ Import gagal: ${err.message}`);
    }
  });
  // === end document handler ===

  bot.on('message:text', async (ctx) => {
    if (rejectIfNotAllowed(ctx, config, 'text')) return;
    const userId = `tg-${ctx.from.id}`;
    const text = ctx.message.text;
    console.log('[telegram] MSG from', userId, '→', JSON.stringify(text));

    // === Provider status intercept (/status + natural language) ===
    try {
      const { isProviderStatusQuery, formatProviderStatus } = require('./status-report');
      if (isProviderStatusQuery(text)) {
        const showAll = /\ball\b/i.test(text) || /\bsemua\b/i.test(text);
        const report = formatProviderStatus({ html: true, showAll });
        await ctx.reply(report, { parse_mode: 'HTML' });
        return;
      }
    } catch (e) {
      console.error('[telegram] /status error:', e.message);
      await ctx.reply('❌ /status error: ' + e.message).catch(() => {});
      return;
    }
    // === end /status ===

    // === Save text to vault (/save, simpan note, simpan:) ===
    try {
      const {
        parseSaveTextCommand,
        saveTextAsNote,
      } = require('./import-to-vault');
      const saveCmd = parseSaveTextCommand(text);
      if (saveCmd) {
        if (saveCmd.needsBody && !saveCmd.body) {
          await ctx.reply(
            '📝 Kirim ulang dengan isi note, contoh:\n\n' +
              '`/save Judul catatan`\n' +
              'Isi paragraf di sini...\n\n' +
              'atau:\n' +
              '`simpan:`\n' +
              'teks panjang...'
          );
          return;
        }
        const result = saveTextAsNote({
          title: saveCmd.title || 'Catatan Telegram',
          body: saveCmd.body || '',
        });
        if (!result.ok) {
          await ctx.reply(`❌ Gagal simpan: ${result.error}`);
          return;
        }
        await ctx.reply(
          `✅ Tersimpan ke vault:\n\`${result.rel}\``,
          { parse_mode: 'Markdown' }
        );
        return;
      }
    } catch (e) {
      console.error('[telegram] save-note error:', e.message);
      await ctx.reply(`❌ Gagal simpan note: ${e.message}`).catch(() => {});
      return;
    }
    // === end save-note ===


    try {
      await ctx.replyWithChatAction('typing');

      // === Smart routing: chat biasa → local, butuh tool → agent loop ===
      if (!needsAgentLoop(text)) {
        console.log('[telegram] Fast-chat mode (local LLM, no tools)');
        const { callLLM } = require('./llm');

        const fullHistory = await getHistory(userId);

        // Fast-chat: ambil 6 pesan terakhir + potong tiap pesan max 300 char
        const MAX_TURNS = 6;
        const MAX_CONTENT_CHARS = 300;
        const history = fullHistory.slice(-MAX_TURNS).map((m) => ({
          role: m.role,
          content: String(m.content || '').slice(0, MAX_CONTENT_CHARS),
        }));

        console.log(`[telegram] Fast-chat history: ${fullHistory.length} → ${history.length} msgs`);

        const today = new Date().toLocaleDateString('id-ID', {
          weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
        });
        const isoDate = new Date().toISOString().slice(0, 10);

        const systemPrompt = [
          `Kamu adalah ${config.agentName || 'Paijo'}, asisten AI yang ramah dan jujur.`,
          `Hari ini: ${today} (ISO: ${isoDate}).`,
          '',
          'ATURAN:',
          '1. Jawab singkat, natural, dalam bahasa Indonesia.',
          '2. JANGAN mengarang fakta. Kalau tidak tahu, katakan tidak tahu.',
          '3. JANGAN mengarang harga, kurs, berita, skor, atau data real-time apapun.',
          '4. Untuk pertanyaan tentang data terkini (harga crypto, berita, cuaca), katakan bahwa kamu tidak punya akses internet dan sarankan user cek sumber langsung.',
          '5. Gunakan tanggal di atas kalau ditanya tentang hari/tanggal/tahun.',
        ].join('\n');

        const messages = [
          { role: 'system', content: systemPrompt },
          ...history,
          { role: 'user', content: text },
        ];

        const reply = await callLLM(messages, config);

        try {
          await addMessage(userId, 'user', text);
          await addMessage(userId, 'assistant', reply);
        } catch (e) {
          console.log('[telegram] memory save skipped:', e.message);
        }

        await ctx.reply(reply);
        return;
      }
      // === end Smart routing ===

      const result = await runAgent(
        text,
        config,
        { userId, source: 'telegram' }
      );

      if (result.status === 'answered') {
        await ctx.reply(result.answer);
        return;
      }

      if (result.status === 'approval_required') {
        const approvalText = [
          '⚠️ APPROVAL REQUIRED',
          '',
          `Tool: ${result.tool}`,
          `Risk: ${result.policy.label}`,
          '',
          'Arguments:',
          JSON.stringify(result.args, null, 2),
          '',
          'Apakah kamu mengizinkan tool ini dijalankan?',
        ].join('\n');

        const keyboard = new InlineKeyboard()
          .text(
            '🟢 Allow',
            `approve:${result.requestId}`
          )
          .text(
            '🔴 Deny',
            `deny:${result.requestId}`
          );

        await ctx.reply(approvalText, {
          reply_markup: keyboard,
        });

        return;
      }

      if (result.status === 'error') {
        await ctx.reply(
          `❌ ${result.message || 'Terjadi kesalahan.'}`
        );
        return;
      }

      await ctx.reply(
        '❌ Response agent tidak dikenali.'
      );

    } catch (err) {
      console.error(
        '[telegram] Error handling message:',
        err.message
      );

      await ctx.reply(
        'Something went wrong. Try again.'
      );
    }
  });

  // ==============================
  // APPROVE
  // ==============================
  bot.callbackQuery(
    /^approve:(.+)$/,
    async (ctx) => {
      if (rejectIfNotAllowed(ctx, config, 'approve')) return;
      const requestId = ctx.match[1];
      const userId = `tg-${ctx.from.id}`;

      try {
        const approval = approveRequest(
          requestId,
          userId
        );

        if (!approval.success) {
          await ctx.answerCallbackQuery({
            text: approval.reason,
            show_alert: true,
          });
          return;
        }

        await ctx.answerCallbackQuery({
          text: 'Approved',
        });

        await ctx.editMessageText(
          [
            '🟢 APPROVED',
            '',
            `Tool: ${approval.request.tool}`,
            `Risk: ${approval.request.policy.label}`,
            '',
            'Executing tool...',
          ].join('\n')
        );

        const result =
          await executeApprovedRequest(
            requestId,
            userId,
            { userId, config, source: 'telegram' }
          );

	          if (result.status === 'executed') {
          const continuation =
            await continueAgentAfterApproval(
              result,
              config,
              { userId, source: 'telegram' }
            );

          if (continuation.status === 'answered') {
            await ctx.reply(
              continuation.answer
            );
            return;
          }

          if (continuation.status === 'approval_required') {
            const approvalText = [
              '🔐 Additional approval required',
              '',
              `Tool: ${continuation.tool}`,
              `Risk: ${continuation.policy.label}`,
              '',
              'Arguments:',
              JSON.stringify(
                continuation.args,
                null,
                2
              ),
              '',
              'Apakah kamu mengizinkan tool ini dijalankan?',
            ].join('\n');

            const keyboard = new InlineKeyboard()
              .text(
                '🟢 Allow',
                `approve:${continuation.requestId}`
              )
              .text(
                '🔴 Deny',
                `deny:${continuation.requestId}`
              );

            await ctx.reply(
              approvalText,
              {
                reply_markup: keyboard,
              }
            );
            return;
          }

          await ctx.reply(
            `❌ ${continuation.message || 'Continuation failed.'}`
          );
        } else {
          await ctx.reply(
            `❌ ${result.message || 'Tool execution failed.'}`
          );
        }

      } catch (err) {
        console.error(
          '[telegram] Approval error:',
          err.message
        );

        await ctx.reply(
          `❌ Approval execution error: ${err.message}`
        );
      }
    }
  );

  // ==============================
  // DENY
  // ==============================
  bot.callbackQuery(
    /^deny:(.+)$/,
    async (ctx) => {
      if (rejectIfNotAllowed(ctx, config, 'deny')) return;
      const requestId = ctx.match[1];
      const userId = `tg-${ctx.from.id}`;

      try {
        const denial = denyRequest(
          requestId,
          userId
        );

        if (!denial.success) {
          await ctx.answerCallbackQuery({
            text: denial.reason,
            show_alert: true,
          });
          return;
        }

        await ctx.answerCallbackQuery({
          text: 'Denied',
        });

        await ctx.editMessageText(
          [
            '🔴 DENIED',
            '',
            `Tool: ${denial.request.tool}`,
            '',
            'Tool tidak dijalankan.',
          ].join('\n')
        );

      } catch (err) {
        console.error(
          '[telegram] Deny error:',
          err.message
        );

        await ctx.reply(
          `❌ Deny error: ${err.message}`
        );
      }
    }
  );

  // ==============================
  // Global error handler
  // ==============================
  bot.catch((err) => {
    console.error(
      '[telegram] Bot error:',
      err.message || err
    );
  });

  bot.start();

  console.log(
    '[telegram] Bot started and listening'
  );
}

module.exports = { startTelegram, isAllowedTelegramUser, getAllowedTelegramUserIds };
