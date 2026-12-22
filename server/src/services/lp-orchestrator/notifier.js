/**
 * notifier.js
 *
 * Emisor de alertas del orquestador. Envía mensajes a Telegram (por usuario)
 * y registra eventos de notificación en el action_log.
 *
 * Mantiene la promesa de "repetir cada N min hasta resolución" delegando
 * en el servicio principal la decisión de cuándo invocar `urgentOutOfRange`
 * (primera vez) vs `repeatUrgentOutOfRange` (recordatorio).
 */

const telegramRegistry = require('../telegram.registry');
const { REDEPLOY_ABANDON_MS, REDEPLOY_TIMEOUT_ABANDONS } = require('../uniswap/redeploy-policy');
const logger = require('../logger.service');

function fmtUsd(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 'N/A';
  return n.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

// Lo que pasa si nadie retoma el redespliegue. Solo con una protección ligada
// al orquestador hay hedge que cerrar.
function redeployDeadlineText(orchestrator) {
  const hours = REDEPLOY_ABANDON_MS / 3_600_000;
  const hedged = orchestrator?.activeProtectedPoolId != null;
  if (!REDEPLOY_TIMEOUT_ABANDONS) {
    return hedged
      ? 'Mientras tanto el hedge sigue abierto: paga funding y no se reajusta, hasta que lo continúes o dejes los fondos en la wallet.'
      : 'Queda pendiente hasta que lo continúes o dejes los fondos en la wallet.';
  }
  return hedged
    ? `Si en ${hours} h no lo continuás, se da por abandonado: la cobertura se apaga y se cierra el hedge. Los fondos siguen en la wallet.`
    : `Si en ${hours} h no lo continuás, se da por abandonado y el orquestador queda en idle. Los fondos siguen en la wallet.`;
}

class LpOrchestratorNotifier {
  constructor(deps = {}) {
    this.telegramRegistry = deps.telegramRegistry || telegramRegistry;
    this.logger = deps.logger || logger;
  }

  async _sendTelegram(userId, text) {
    try {
      const tg = await this.telegramRegistry.getOrCreate(userId);
      if (tg && tg.enabled) {
        await tg.send(text);
      }
    } catch (err) {
      this.logger.warn('lp_orchestrator_telegram_send_failed', {
        userId,
        error: err.message,
      });
    }
  }

  // El id va delante del nombre y no al final: es lo que identifica al
  // orquestador sin ambiguedad (dos pueden llamarse igual) y es el mismo
  // numero que se lee en su tarjeta, asi que sirve para saltar de la alerta
  // a la UI sin adivinar.
  _header(orchestrator) {
    const pair = `${orchestrator.token0Symbol}/${orchestrator.token1Symbol}`;
    const id = orchestrator.id != null ? `#${orchestrator.id} · ` : '';
    return `<b>🎛 ${id}${escapeHtml(orchestrator.name)}</b>\n${pair} · ${orchestrator.network}/${orchestrator.version}`;
  }

  async urgentOutOfRange(orchestrator, evaluation, { repeat = false } = {}) {
    const head = this._header(orchestrator);
    const side = evaluation?.outOfRangeSide === 'below' ? '⬇ por debajo' : '⬆ por encima';
    const intro = repeat
      ? '🔁 <b>RECORDATORIO — Precio fuera de rango</b>'
      : '🚨 <b>Precio fuera de rango — ajustar AHORA</b>';
    const body = [
      head,
      '',
      intro,
      `Precio ${side} del rango.`,
      `Precio actual: ${evaluation?.priceCurrent ?? 'N/A'}`,
      `Rango: [${orchestrator.lastEvaluation?.poolSnapshot?.rangeLowerPrice ?? '?'} — ${orchestrator.lastEvaluation?.poolSnapshot?.rangeUpperPrice ?? '?'}]`,
    ].join('\n');
    await this._sendTelegram(orchestrator.userId, body);
  }

  async recommendRebalance(orchestrator, { evaluation, costEstimate, netEarnings } = {}) {
    const head = this._header(orchestrator);
    const lines = [
      head,
      '',
      '⚠️ <b>Rebalanceo recomendado</b>',
      `Precio cerca del borde (${evaluation?.nearEdgeSide || '?'})`,
      `Costo estimado: ${fmtUsd(costEstimate?.totalCostUsd)}`,
      `Ganancias netas LP: ${fmtUsd(netEarnings)}`,
      `Ratio coste/recompensa: ${costEstimate?.totalCostUsd && netEarnings
        ? (costEstimate.totalCostUsd / netEarnings).toFixed(2)
        : 'N/A'}`,
    ];
    await this._sendTelegram(orchestrator.userId, lines.join('\n'));
  }

  async recommendCollectFees(orchestrator, { feesUsd } = {}) {
    const head = this._header(orchestrator);
    const lines = [
      head,
      '',
      '💰 <b>Fees acumuladas listas para cobrar</b>',
      `Fees no cobradas: ${fmtUsd(feesUsd)}`,
    ];
    await this._sendTelegram(orchestrator.userId, lines.join('\n'));
  }

  async actionFinalized(orchestrator, { action, drifts = [] } = {}) {
    const head = this._header(orchestrator);
    const status = drifts.length === 0 ? '✅ verificada' : '⚠️ con drift';
    const lines = [
      head,
      '',
      `${status} <b>${action}</b>`,
    ];
    if (drifts.length) {
      lines.push('Drifts detectados:');
      for (const d of drifts) {
        lines.push(`  • ${d.field || '?'}: ${d.kind || '?'}`);
      }
    }
    await this._sendTelegram(orchestrator.userId, lines.join('\n'));
  }

  async verificationFailed(orchestrator, { drifts = [], action } = {}) {
    const head = this._header(orchestrator);
    const lines = [
      head,
      '',
      `❌ <b>Verificación fallida</b> tras ${action || 'acción'}`,
    ];
    for (const d of drifts) {
      lines.push(`  • ${d.field || '?'} → ${d.kind || '?'}`);
    }
    lines.push('Estado: <b>failed</b>. Requiere revisión humana.');
    await this._sendTelegram(orchestrator.userId, lines.join('\n'));
  }

  async lpKilled(orchestrator) {
    const head = this._header(orchestrator);
    const lines = [
      head,
      '',
      '🔪 <b>LP cerrado</b>',
      'El orquestador queda en idle, listo para crear un LP nuevo o ser archivado.',
    ];
    await this._sendTelegram(orchestrator.userId, lines.join('\n'));
  }

  // Redespliegue v3 a medio camino: el LP viejo se retiró y el nuevo falta.
  // Dicho sin rodeos: los fondos están en la wallet, sin posición.
  async redeployPending(orchestrator, redeploy) {
    const head = this._header(orchestrator);
    const lines = [
      head,
      '',
      '⏸ <b>LP retirado, falta crear el nuevo</b>',
      `Los fondos del LP #${escapeHtml(String(redeploy?.positionIdentifier ?? ''))} están en tu wallet, sin posición: no generan comisiones.`,
      'Continuá el redespliegue desde la app (Pools de Uniswap) para crear la posición nueva, o dejá los fondos en la wallet.',
      redeployDeadlineText(orchestrator),
    ];
    await this._sendTelegram(orchestrator.userId, lines.join('\n'));
  }

  // Recordatorio a las 24 h sin actividad (y luego como mucho una vez cada
  // 24 h): el redespliegue no se cierra solo, el hedge sigue abierto.
  async redeployReminder(orchestrator, redeploy) {
    const head = this._header(orchestrator);
    const hedged = orchestrator?.activeProtectedPoolId != null;
    const lines = [
      head,
      '',
      '⏰ <b>Redespliegue sin terminar</b>',
      `Tu LP #${escapeHtml(String(redeploy?.positionIdentifier ?? ''))} sigue retirado: los fondos están en tu wallet, sin posición, y no generan comisiones.`,
      ...(hedged ? ['El hedge sigue abierto: paga funding y no se reajusta.'] : []),
      'En la app, Pools de Uniswap: Continuá para crear la posición nueva, o dejá los fondos en la wallet.',
    ];
    await this._sendTelegram(orchestrator.userId, lines.join('\n'));
  }

  async redeployAbandoned(orchestrator, redeploy) {
    const head = this._header(orchestrator);
    const why = redeploy?.abandonReason === 'timeout'
      ? 'Nadie lo retomó a tiempo.'
      : 'Elegiste dejar los fondos en la wallet.';
    const lines = [
      head,
      '',
      '⏹ <b>Redespliegue cerrado sin LP nuevo</b>',
      `${why} Los fondos siguen en tu wallet, no se movieron.`,
      'La cobertura quedó apagada y el orquestador en idle, listo para crear un LP nuevo o ser archivado.',
    ];
    await this._sendTelegram(orchestrator.userId, lines.join('\n'));
  }

  async positionMissing(orchestrator) {
    const head = this._header(orchestrator);
    const lines = [
      head,
      '',
      '❗ <b>Posición no encontrada en el escaneo</b>',
      'El LP pudo haber sido cerrado externamente. Estado: <b>failed</b>.',
    ];
    await this._sendTelegram(orchestrator.userId, lines.join('\n'));
  }

  async protectionMissing(orchestrator, { attempts = 0, lastError = null, exhausted = false } = {}) {
    const head = this._header(orchestrator);
    const lines = [
      head,
      '',
      exhausted
        ? '🛑 <b>LP SIN COBERTURA — reintentos agotados</b>'
        : '⚠️ <b>LP sin cobertura delta-neutral</b>',
      'El LP está activo pero la protección no se pudo crear.',
      `Intentos: ${attempts}`,
      lastError ? `Motivo: ${escapeHtml(lastError)}` : null,
      exhausted
        ? 'No se reintentará más. Revisa la cuenta de Hyperliquid y vuelve a vincular la cobertura a mano.'
        : 'Se reintentará automáticamente.',
    ].filter(Boolean);
    await this._sendTelegram(orchestrator.userId, lines.join('\n'));
  }
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

module.exports = LpOrchestratorNotifier;
module.exports.default = LpOrchestratorNotifier;
