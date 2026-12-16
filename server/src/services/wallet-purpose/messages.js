/** Textos y motivo con los que se pausan los bots de una wallet que no es solo suya. */

const MIXED_ACCOUNT = 'mixed_account';
const MIXED_MESSAGE = 'Cuenta compartida con coberturas. Nadie gestiona las posiciones abiertas de este bot: revísalas.';
const UNCERTAIN_MESSAGE = 'Tienes coberturas sin cuenta reconocible y podrían estar en la de este bot. Nadie gestiona sus posiciones abiertas: revísalas. Para volver a activarlo, la cuenta no puede tener posiciones ni órdenes.';
const MAX_LISTED = 20;

const escapeHtml = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function botLines(bots) {
  const lines = bots.slice(0, MAX_LISTED).map((bot) => `• Bot #${bot.id} ${escapeHtml(String(bot.name ?? '').slice(0, 60))} (${escapeHtml(bot.asset)})`);
  if (bots.length > MAX_LISTED) lines.push(`• y ${bots.length - MAX_LISTED} más`);
  return lines;
}

/** Un solo mensaje por usuario, en el HTML de Telegram. */
function buildMigrationNotice({ mixed, uncertain, unresolved }) {
  const blocks = [];
  if (mixed.length) {
    blocks.push([
      '⚠️ <b>Bots pausados: su cuenta se comparte con coberturas</b>',
      ...botLines(mixed),
      'Hyperliquid mantiene una sola posición por activo y se mezclarían, así que la cuenta queda para coberturas. No se ha cerrado nada: nadie gestiona ahora las posiciones de estos bots, revísalas. Para seguir usándolos, asígnales otra cuenta.',
    ]);
  }
  if (unresolved) {
    blocks.push([
      `⚠️ <b>${unresolved === 1 ? 'Hay 1 cobertura sin cuenta reconocible' : `Hay ${unresolved} coberturas sin cuenta reconocible`}</b>`,
      'No se ha cambiado nada en ella' + (unresolved === 1 ? '' : 's') + '. Revisa sus cuentas en la aplicación.',
      ...(uncertain.length ? ['Por seguridad se han pausado estos bots, por si comparten cuenta. Revisa sus posiciones: nadie las gestiona.', ...botLines(uncertain)] : []),
    ]);
  }
  return blocks.map((lines) => lines.join('\n')).join('\n\n');
}

module.exports = { MIXED_ACCOUNT, MIXED_MESSAGE, UNCERTAIN_MESSAGE, buildMigrationNotice };
