import { Link } from 'react-router-dom';
import { chartLink } from '../../../features/strategy-trades/chartLinks';
import { describeError, describeMixedAccount, describePendingStop, positionLabel, statusLabel, versionLabel } from '../../Bots/botView';
import { formatUsd } from '../../../utils/hyperliquidAccounts';
import { isReal } from '../lib/botUse';
import { botPath } from '../labRoutes';
import ui from '../Lab.module.css';
import { Tag } from './Tag';
import styles from './BotCard.module.css';

const TONES = { active: 'ok', paused: 'warn', error: 'bad' };

/** Los máximos que aprobó la persona al pasarlo a real (subirlos es «Pedir más», otra aprobación). */
export function limitsText(bot) {
  const parts = [
    bot.maxSizeUsd != null && `${formatUsd(bot.maxSizeUsd)} por operación`,
    bot.maxLeverage != null && `x${bot.maxLeverage}`,
    bot.maxDailyLossUsd != null && `pérdida de ${formatUsd(bot.maxDailyLossUsd)} al día`,
  ].filter(Boolean);
  if (parts.length) return `Máximos aprobados: ${parts.join(', ')}. Para subirlos, «Pedir más»: es otra aprobación.`;
  // Con una excepción dada desde Bots no se fija ninguno: que no pase en silencio.
  return bot.gateExemptReason === 'excepcion' ? NO_LIMITS : null;
}

export const NO_LIMITS = 'Sin máximos aprobados: puede cambiar de tamaño y apalancamiento y no se para por pérdidas del día. Para tenerlos, pásalo a real desde el Laboratorio.';

/**
 * Un bot de antes del Laboratorio no necesita pruebas ni sombra con su versión, activo y
 * temporalidad. Sin versión no se puede activar tal cual: antes hay que fijarle una.
 */
export function preLabText(bot) {
  if (bot.gateExemptReason !== 'pre_lab') return null;
  if (!bot.version) return 'Existía antes del Laboratorio, pero no tiene versión: no se puede activar así. Con «Actualizar bot» se le fija una; si no cambias su estrategia, activo ni temporalidad, seguirá sin necesitar pruebas ni sombra.';
  return 'Existía antes del Laboratorio: con esta versión, activo y temporalidad no necesita pruebas ni sombra. Si cambias alguno, sí.';
}

/**
 * Activar un bot real pide una cuenta marcada «Bots»; uno que ya opera en otra sigue,
 * pero tras una pausa no se puede volver a activar. null si la cuenta es de bots, de
 * coberturas (tiene su aviso) o no se sabe.
 */
export function unmarkedAccountText(bot, account) {
  if (!account || account.purpose) return null;
  const name = `«${account.alias || `#${account.id}`}» no está marcada «Bots»`;
  return bot.status === 'active'
    ? `${name}: el bot sigue operando, pero si lo pausas no podrás volver a activarlo hasta marcarla en`
    : `${name}. Para activarlo, márcala en`;
}

/** Un bot de la estrategia. Lo demás se maneja en su ficha, con sus avisos y confirmaciones. `children`: más botones. */
export function BotCard({ bot, account, error = null, children }) {
  const problem = describeMixedAccount(bot, account) || describeError(bot, account) || describePendingStop(bot);
  return (
    <article className={`${styles.card} ${isReal(bot) ? styles.real : ''}`}>
      <div className={ui.spread}>
        <span className={ui.row}>
          {/* Todo bot de aquí es real, también parado; el borde rojo, solo con dinero en juego ahora. */}
          <Tag tone="real">Real</Tag>
          <strong>#{bot.id} · {versionLabel(bot)}</strong>
          {bot.gateExemptReason === 'pre_lab' && <Tag tone="info">Anterior al Laboratorio</Tag>}
          {bot.gateExemptReason === 'excepcion' && <Tag tone="warn">Con excepción</Tag>}
        </span>
        <Tag tone={TONES[bot.status]}>{statusLabel(bot.status)}</Tag>
      </div>
      <p className={ui.muted}>{bot.status === 'active' ? 'Opera' : 'Operaría'} {bot.asset} {bot.timeframe} con dinero real en «{bot.account?.alias || 'sin cuenta'}»: {formatUsd(bot.sizeUsd ?? bot.size)} por operación a {bot.leverage}x.</p>
      {preLabText(bot) && <p className={ui.muted}>{preLabText(bot)}</p>}
      {limitsText(bot) && <p className={ui.muted}>{limitsText(bot)}</p>}
      {bot.managedPosition && <p>Posición registrada: {positionLabel({ asset: bot.asset, ...bot.managedPosition })}</p>}
      {problem && <p className={ui.error}>⚠ {problem}</p>}
      {!problem && unmarkedAccountText(bot, account) && (
        <p className={ui.muted}>⚠ {unmarkedAccountText(bot, account)} <Link to="/config?section=accounts">Cuentas</Link> (sin coberturas ni posiciones de otros).</p>
      )}
      {bot.hasPendingChanges === true && <p className={ui.muted}>El borrador tiene cambios que este bot aún no usa.</p>}
      {error && <p className={ui.error} role="alert">⚠ {error}</p>}
      <div className={ui.actions}><Link className="btn btn-secondary" to={botPath(bot.id)} aria-label={`Abrir el bot #${bot.id}`}>Abrir bot</Link><Link className="btn btn-secondary" to={chartLink({ origin: 'live', botId: bot.id })} aria-label={`Ver el bot #${bot.id} en la gráfica`}>Ver en gráfica</Link>{children}</div>
    </article>
  );
}
