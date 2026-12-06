/**
 * Safe path resolution (K-05/K-06).
 *
 * readfile/writefile may ONLY touch files inside:
 *   - the Obsidian vault (OBSIDIAN_VAULT, or memory/second-brain), and
 *   - the project data/ directory.
 *
 * Everything else — ~/.ssh, .env, config.json, skills/, src/, keys, … — is
 * refused, even via `..` or symlinks (realpath + prefix check). Notes
 * marked `sensitive: true` in frontmatter are refused as well.
 */
const fs = require('fs');
const path = require('path');

function getVaultDir() {
  return (
    process.env.OBSIDIAN_VAULT ||
    path.join(__dirname, '..', 'memory', 'second-brain')
  );
}

function getAllowedRoots() {
  const roots = [];
  const add = (p) => {
    try {
      roots.push(fs.realpathSync(p));
    } catch {
      roots.push(path.resolve(p));
    }
  };
  add(getVaultDir());
  add(path.join(__dirname, '..', 'data'));
  return roots;
}

const BLOCKED_BASENAMES = new Set([
  '.env',
  'config.json',
  '.bashrc',
  '.zshrc',
  '.profile',
  'authorized_keys',
  'id_ed25519',
  'id_rsa',
]);

const BLOCKED_EXTS = new Set(['.key', '.pem', '.p12', '.pfx']);

const BLOCKED_COMPONENTS = new Set([
  '.ssh',
  '.git',
  'skills',
  'src',
  'node_modules',
]);

function isSensitiveFile(absPath) {
  try {
    const head = fs.readFileSync(absPath, 'utf-8').slice(0, 4096);
    if (!head.startsWith('---')) return false;
    const end = head.indexOf('\n---', 3);
    if (end === -1) return false;
    const frontmatter = head.slice(0, end);
    return /^\s*sensitive\s*:\s*true\s*$/im.test(frontmatter);
  } catch {
    return false;
  }
}

function realpathBestEffort(resolved) {
  try {
    return fs.realpathSync(resolved);
  } catch {
    // Target does not exist yet (write): resolve the nearest existing
    // parent, then re-append the remaining components.
    const rest = [];
    let parent = path.dirname(resolved);
    rest.push(path.basename(resolved));
    for (;;) {
      try {
        return path.join(fs.realpathSync(parent), ...rest.reverse());
      } catch {
        const grand = path.dirname(parent);
        if (grand === parent) return resolved;
        rest.push(path.basename(parent));
        parent = grand;
      }
    }
  }
}

function resolveSafePath(input, opts = {}) {
  const home = process.env.HOME || '';
  let out = String(input || '').trim();
  if (!out) throw new Error('Path kosong.');
  const wasRelative = !out.startsWith('/') && !out.startsWith('~');
  if (out.startsWith('~')) out = path.join(home, out.slice(1));
  out = out.replace(/\$HOME/g, home);
  out = out.replace(/\$\{HOME\}/g, home);

  const resolved = path.resolve(out);
  const real = realpathBestEffort(resolved);

  const roots = getAllowedRoots();
  const inside = roots.some((r) => real === r || real.startsWith(r + path.sep));
  if (!inside) {
    // Relative paths are tried against the vault first ("Catatan.md" means
    // a note in the vault, not a file next to the working directory).
    if (wasRelative) {
      const vaultTry = path.join(getVaultDir(), out);
      try {
        return resolveSafePathAbsolute(vaultTry, opts);
      } catch (_) {
        // Fall through to the outside-roots error below.
      }
    }
    throw new Error(
      `Path di luar area yang diizinkan (vault + data/): ${resolved}`
    );
  }

  return checkResolved(real, resolved, opts);
}

// Absolute-path core of resolveSafePath (no vault fallback — avoids loops).
function resolveSafePathAbsolute(absPath, opts = {}) {
  const resolved = path.resolve(absPath);
  const real = realpathBestEffort(resolved);
  const roots = getAllowedRoots();
  const inside = roots.some((r) => real === r || real.startsWith(r + path.sep));
  if (!inside) {
    throw new Error(
      `Path di luar area yang diizinkan (vault + data/): ${resolved}`
    );
  }
  return checkResolved(real, resolved, opts);
}

function checkResolved(real, resolved, opts = {}) {
  const parts = real.split(path.sep);
  if (parts.some((p) => BLOCKED_COMPONENTS.has(p))) {
    throw new Error(`Path melewati direktori yang diblokir: ${resolved}`);
  }

  const base = path.basename(real);
  if (BLOCKED_BASENAMES.has(base)) {
    throw new Error(`File "${base}" diblokir untuk keamanan.`);
  }
  if (BLOCKED_EXTS.has(path.extname(base).toLowerCase())) {
    throw new Error(`Ekstensi file "${base}" diblokir untuk keamanan.`);
  }

  if (opts.forbidSensitive !== false && path.extname(base).toLowerCase() === '.md') {
    if (isSensitiveFile(real)) {
      throw new Error(
        `Note "${base}" ditandai sensitive dan tidak boleh dibaca/ditulis lewat readfile/writefile.`
      );
    }
  }

  return real;
}

module.exports = {
  resolveSafePath,
  getAllowedRoots,
  getVaultDir,
  isSensitiveFile,
};
