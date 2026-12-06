/**
 * addskill — DISABLED via chat (K-07).
 *
 * Adding arbitrary code through chat = persistent arbitrary code execution:
 * the file is written to skills/ and require()d on load, so top-level code
 * runs forever. Owner-only + approval cannot make that safe, so the skill
 * is disabled entirely. Add skills manually by editing a file in skills/
 * and restarting the agent.
 */
module.exports = {
  name: 'addskill',
  description:
    'Tambah skill baru — DINONAKTIFKAN via chat demi keamanan. Tambah skill manual di folder skills/ lalu restart agent.',

  trigger(text) {
    const t = text.trim().toLowerCase();
    return (
      t.startsWith('addskill:') ||
      t.startsWith('newskill:') ||
      t.startsWith('createskill:')
    );
  },

  async run() {
    return [
      '⛔ Tambah skill via chat dimatikan demi keamanan.',
      '',
      'Skill baru adalah kode yang dijalankan agent — memasangnya lewat chat',
      'sama dengan memberi siapa saja (termasuk isi vault yang terinjeksi)',
      'kemampuan menjalankan kode persisten di HP ini.',
      '',
      'Cara menambah skill:',
      '1. Buat/edit file di folder skills/ (mis. skills/namaskill.js)',
      '2. Restart agent.',
      '',
      'Skill bawaan dilindungi dan tidak bisa ditimpa lewat chat.',
    ].join('\n');
  },
};
