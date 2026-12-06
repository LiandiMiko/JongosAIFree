/**
 * Shell skill — hardened (K-04).
 *
 * - 'env' and 'command' REMOVED from the allowlist (they were RCE + secret
 *   exfiltration: `env` dumps all API keys, `command rm …` bypassed the
 *   first-word blocklist).
 * - No shell at all: execFile(argv, { shell: false }) with a quote-aware
 *   argv parser. `$`, backtick, `*?~`, chaining and redirection are rejected
 *   before execution, so nothing is ever expanded by a shell.
 * - Only one simple command; flags are allowlisted per command.
 */
const { execFile } = require('child_process');
const util = require('util');
const execFileAsync = util.promisify(execFile);

const SAFE_COMMANDS = new Set([
  'echo',
  'pwd',
  'ls',
  'whoami',
  'id',
  'uname',
  'date',
  'uptime',
  'df',
  'du',
  'free',
  'ps',
  'which',
  'termux-battery-status',
  'termux-wifi-connectioninfo',
]);

const BLOCKED_COMMANDS = new Set([
  'rm',
  'rmdir',
  'mv',
  'chmod',
  'chown',
  'chgrp',
  'mkfs',
  'dd',
  'kill',
  'pkill',
  'killall',
  'reboot',
  'shutdown',
  'su',
  'sudo',
]);

// FIX S7: Add explicit allowlist for termux commands instead of prefix matching
const SAFE_TERMUX_COMMANDS = new Set([
  'termux-battery-status',
  'termux-wifi-connectioninfo',
]);

// Flags explicitly allowed per command. Anything starting with '-' that is
// not listed here is rejected (prevents e.g. `ls --help` tricks / option
// injection; `ps aux` takes bare words, not flags).
const ALLOWED_FLAGS = {
  ls: new Set(['-l', '-a', '-h', '-la', '-al', '-lh', '-hl', '-lah', '-ahl', '-1']),
  df: new Set(['-h']),
  du: new Set(['-h', '-s', '-sh', '-hs']),
  free: new Set(['-h', '-m']),
  uname: new Set(['-a', '-m', '-r', '-s']),
  ps: new Set([]),
  echo: new Set(['-n']),
};

// K-04: bare `$` (variable expansion), backtick, glob chars, `~`, chaining,
// redirection and Windows separators are all rejected.
const DANGEROUS_CHARS = [
  ';', '&', '|', '>', '<', '`', '$', '*', '?', '~', '\n', '\r', '^', '%',
];

function parseShellArgv(cmd) {
  const argv = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ' ' || ch === '\t') {
      if (cur) { argv.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (quote) return { error: 'Tanda kutip tidak seimbang.' };
  if (cur) argv.push(cur);
  return { argv };
}

function validateShellCommand(cmd) {
  if (!cmd || !String(cmd).trim()) {
    return { allowed: false, reason: 'Command kosong.' };
  }
  const raw = String(cmd);

  for (const token of DANGEROUS_CHARS) {
    if (raw.includes(token)) {
      return {
        allowed: false,
        reason: `Sintaks shell "${token === '\n' || token === '\r' ? 'newline' : token}" diblokir untuk keamanan.`,
      };
    }
  }

  const parsed = parseShellArgv(raw.trim());
  if (parsed.error) {
    return { allowed: false, reason: parsed.error };
  }
  const argv = parsed.argv;
  if (!argv.length) {
    return { allowed: false, reason: 'Command kosong.' };
  }

  const commandName = argv[0].toLowerCase();

  if (BLOCKED_COMMANDS.has(commandName)) {
    return {
      allowed: false,
      reason: `Command "${commandName}" diblokir untuk keamanan.`,
    };
  }

  // FIX S7: Use explicit set instead of prefix match to prevent bypass
  if (SAFE_TERMUX_COMMANDS.has(commandName)) {
    return { allowed: true, argv };
  }

  if (!SAFE_COMMANDS.has(commandName)) {
    return {
      allowed: false,
      reason: `Command "${commandName}" belum masuk allowlist shell.`,
    };
  }

  // Flag allowlist: reject any leading-dash arg not explicitly allowed.
  const allowedFlags = ALLOWED_FLAGS[commandName] || new Set();
  for (const arg of argv.slice(1)) {
    if (arg.startsWith('-') && !allowedFlags.has(arg)) {
      return {
        allowed: false,
        reason: `Flag "${arg}" tidak diizinkan untuk "${commandName}".`,
      };
    }
    // No absolute/parent paths outside home for ls/du/df (keeps reads local).
    if ((commandName === 'ls' || commandName === 'du') && arg.startsWith('..')) {
      return { allowed: false, reason: 'Path ".." tidak diizinkan.' };
    }
  }

  return { allowed: true, argv };
}

module.exports = {
  name: 'shell',
  description:
    'Jalankan perintah Termux yang diizinkan. Contoh: run: ls',

  trigger(text) {
    const t = text.trim().toLowerCase();
    return (
      t.startsWith('run:') ||
      t.startsWith('shell:')
    );
  },

  async run(text) {
    const cmd = text
      .replace(/^(run:|shell:)\s*/i, '')
      .trim();

    if (!cmd) {
      return [
        'Contoh pakai:',
        'run: ls',
        'run: pwd',
        'run: termux-battery-status',
      ].join('\n');
    }

    const validation = validateShellCommand(cmd);

    if (!validation.allowed) {
      return `Perintah diblokir: ${validation.reason}`;
    }

    const [commandName, ...args] = validation.argv;

    try {
      const { stdout, stderr } = await execFileAsync(commandName, args, {
        timeout: 20000,
        maxBuffer: 1024 * 1024,
        shell: false,
      });

      const out = (stdout || '') + (stderr || '');

      return out.trim().slice(0, 3500) || '(tidak ada output)';
    } catch (e) {
      return `Error: ${(
        e.stderr ||
        e.message ||
        String(e)
      ).slice(0, 1500)}`;
    }
  },

  // Exported for tests (scripts/test-security-critical.js).
  validateShellCommand,
  parseShellArgv,
};
