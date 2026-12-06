const fs = require('fs');
const path = require('path');
const { resolveSafePath } = require('../src/safe-path');

module.exports = {
  name: 'writefile',
  description:
    'Tulis file di dalam vault/data saja. Format: write: Catatan.txt | isi teks',

  trigger(text) {
    const t = text.trim().toLowerCase();
    return t.startsWith('write:') || t.startsWith('tulis:');
  },

  async run(text) {
    const raw = text.replace(/^(write:|tulis:)\s*/i, '').trim();
    const sep = raw.indexOf('|');
    if (sep === -1) {
      return 'Format:\nwrite: Catatan.txt | isi catatan di sini';
    }

    let filePath;
    try {
      // K-06: confined to vault + data/, blocks .ssh/.env/skills/src and
      // refuses to overwrite sensitive notes.
      filePath = resolveSafePath(raw.slice(0, sep).trim());
    } catch (e) {
      return `Ditolak: ${e.message}`;
    }
    const content = raw.slice(sep + 1).trim();

    try {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(filePath, content, 'utf-8');
      console.log(`[writefile] ${filePath} (${content.length} chars)`);
      return `✓ Tersimpan: ${filePath}`;
    } catch (e) {
      return `Gagal tulis: ${e.message}`;
    }
  },
};
