/**
 * Escapa texto libre antes de meterlo en un mensaje con `parse_mode: 'HTML'`
 * de Telegram: solo &, < y >, que es lo que Telegram exige fuera de
 * atributos. null y undefined se vuelven cadena vacía; 0 y false se escriben.
 *
 * Sin esto, cualquier `<`, `>` o `&` que venga de un motivo, un error o una
 * etiqueta rompe el parser de Telegram y el mensaje NO se envia. Es lo que
 * tuvo mudo al canal de alertas: `execution.js` arma el motivo
 * `"Drift $2.99 < minimo $11"` y ese `<` suelto hacia que Telegram contestara
 * `can't parse entities: Unsupported start tag "" at byte offset 127`. 24 de
 * 24 envios fallidos en 40 h, justo mientras una cobertura estaba rota.
 *
 * Regla: TODO lo que no sea markup escrito a mano en el propio template pasa
 * por aca. Los valores numericos ya formateados no lo necesitan, pero
 * escaparlos igual no cuesta nada y evita tener que razonar caso por caso.
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

module.exports = { escapeHtml };
