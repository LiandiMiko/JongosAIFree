const fs = require('fs');
const { resolveSafePath } = require('../src/safe-path');

module.exports = {
  name: 'readfile',
  description:
    'Baca isi file di dalam vault/data saja. Contoh: read: Catatan saya.md',

  trigger(text) {
    const t = text.trim().toLowerCase();
    return t.startsWith('read:') || t.startsWith('baca:');
  },

  async run(text) {
    const filePath = text.replace(/^(read:|baca:)\s*/i, '').trim();
    if (!filePath) return 'Contoh: read: Catatan saya.md';

    let resolved;
    try {
      // K-05: confined to vault + data/, blocks .env/.ssh/keys/sensitive notes.
      resolved = resolveSafePath(filePath);
    } catch (e) {
      return `Ditolak: ${e.message}`;
    }

    try {
      if (!fs.existsSync(resolved)) return `File tidak ditemukan: ${resolved}`;
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) return 'Path itu bukan file.';
      if (stat.size > 200000) return 'File terlalu besar (max ~200KB).';

      const content = fs.readFileSync(resolved, 'utf-8');
      return `📄 ${resolved}\n\n${content.slice(0, 3500)}`;
    } catch (e) {
      return `Gagal baca file: ${e.message}`;
    }
  },
};
