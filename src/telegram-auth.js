/**
 * Telegram allowlist (K-03).
 *
 * Fail-closed: an empty allowlist means the bot refuses EVERYONE.
 * IDs come from config.allowedTelegramUserIds or the
 * TELEGRAM_ALLOWED_USER_IDS env var (comma-separated numeric IDs).
 * Find your own ID by sending /start to @userinfobot on Telegram.
 */

function getAllowedTelegramUserIds(config = {}) {
  const fromEnv = (process.env.TELEGRAM_ALLOWED_USER_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const fromConfig = Array.isArray(config.allowedTelegramUserIds)
    ? config.allowedTelegramUserIds.map((v) => String(v).trim()).filter(Boolean)
    : [];
  return [...new Set([...fromEnv, ...fromConfig])];
}

function isAllowedTelegramUser(ctx, config = {}) {
  const allowed = getAllowedTelegramUserIds(config);
  if (allowed.length === 0) return false;
  const id = ctx && ctx.from && ctx.from.id != null ? String(ctx.from.id) : '';
  return allowed.includes(id);
}

module.exports = {
  getAllowedTelegramUserIds,
  isAllowedTelegramUser,
};
