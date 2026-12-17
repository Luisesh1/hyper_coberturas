/**
 * Avisos que dejó la migración 053, por Telegram y una sola vez aunque el
 * servidor se reinicie. Se apuntan como enviados antes de enviarlos; si Telegram
 * los rechaza o el usuario no lo tiene configurado, quedan para el siguiente arranque.
 */
const repository = require('../../repositories/wallet-purposes.repository');
const telegramRegistry = require('../telegram.registry');
const logger = require('../logger.service');

async function sendNotice({ id, user_id: userId, message }) {
  const tg = await telegramRegistry.getOrCreate(userId);
  if (!tg?.enabled || !(await repository.takeNotice(id, Date.now()))) return;
  const sent = await tg.send(message).catch(() => null);
  if (!sent) await repository.returnNotice(id);
}

/** Nunca lanza. */
async function sendPendingNotices() {
  try {
    for (const notice of await repository.listPendingNotices()) {
      await sendNotice(notice).catch((err) => logger.warn('wallet_purpose_notice_failed', { noticeId: notice.id, error: err.message }));
    }
  } catch (err) {
    logger.warn('wallet_purpose_notices_failed', { error: err.message });
  }
}

module.exports = { sendPendingNotices };
