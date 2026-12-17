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

const shortAddress = (address) => `${address.slice(0, 6)}...${address.slice(-4)}`;
const toText = (blocks) => blocks.map((lines) => lines.join('\n')).join('\n\n');
const notPausedBlock = (bots) => [
  '⚠️ <b>No se pudieron pausar estos bots: páusalos a mano</b>',
  ...botLines(bots),
  'Su cuenta no es solo para bots, así que no pueden enviar órdenes, tampoco de cierre. Revisa sus posiciones.',
];

/**
 * Un solo mensaje por usuario, en el HTML de Telegram. Bots pausados por cuenta
 * mixta (`mixed`) o dudosa (`uncertain`), coberturas sin cuenta reconocible
 * (`unresolved`), bots que no se pudieron pausar y wallets que no se pudieron asignar.
 */
function buildMigrationNotice({ mixed, uncertain, unresolved, notPaused, notAssigned }) {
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
  if (notPaused.length) blocks.push(notPausedBlock(notPaused));
  if (notAssigned.length) {
    blocks.push([
      '⚠️ <b>No se pudo asignar el uso de estas cuentas</b>',
      ...notAssigned.slice(0, MAX_LISTED).map((address) => `• ${shortAddress(address)}`),
      'Quedan sin asignar: las coberturas siguen funcionando, pero sus bots no pueden enviar órdenes, tampoco de cierre. Revisa las posiciones de esos bots y elige el uso de la cuenta.',
    ]);
  }
  return toText(blocks);
}

/** Una cuenta de bots con coberturas vivas, corregida al arrancar. */
function buildCorrectionNotice({ address, corrected, paused, failed }) {
  const blocks = [[
    `⚠️ <b>La cuenta ${shortAddress(address)} estaba reservada para bots y tiene coberturas</b>`,
    corrected
      ? 'Ahora queda para coberturas. No se ha cerrado nada.'
      : 'No se pudo corregir: sus coberturas pueden cerrar y reducir, pero no abrir. Cambia el uso de la cuenta a coberturas.',
    ...(paused.length ? ['Se han pausado estos bots. Nadie gestiona ahora sus posiciones: revísalas.', ...botLines(paused)] : []),
  ]];
  if (failed.length) blocks.push(notPausedBlock(failed));
  return toText(blocks);
}

const UNASSIGNED_NOTICE = [
  '⚠️ <b>No se pudo asignar el uso de tus cuentas de Hyperliquid</b>',
  'Las coberturas siguen funcionando. Los bots no pueden enviar órdenes, tampoco de cierre, hasta que su cuenta tenga uso asignado: revisa sus posiciones.',
].join('\n');

module.exports = { MIXED_ACCOUNT, MIXED_MESSAGE, UNASSIGNED_NOTICE, UNCERTAIN_MESSAGE, buildCorrectionNotice, buildMigrationNotice };
