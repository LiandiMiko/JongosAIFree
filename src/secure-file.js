/**
 * Secure file writing (K-11).
 *
 * Files holding secrets (.env, config.json) must be written with mode 0600
 * and backed up before being overwritten, so a re-run of setup never
 * silently destroys the previous keys.
 */
const fs = require('fs');

function backupTimestamp() {
  return new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace('T', '-')
    .slice(0, 15);
}

function writeFileSecure(filePath, data) {
  if (fs.existsSync(filePath)) {
    const backupPath = `${filePath}.bak-${backupTimestamp()}`;
    fs.copyFileSync(filePath, backupPath);
    console.log(`  Backup lama: ${backupPath}`);
  }
  fs.writeFileSync(filePath, data, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch (_) {
    // chmod may fail on some filesystems — mode at creation already applied.
  }
  return filePath;
}

module.exports = { writeFileSecure, backupTimestamp };
