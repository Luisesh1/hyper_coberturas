import { Link } from 'react-router-dom';
import { describeError, describeMixedAccount, describePendingStop, positionLabel, statusLabel, versionLabel } from '../../Bots/botView';
import { formatUsd } from '../../../utils/hyperliquidAccounts';
import { isReal } from '../lib/botUse';
import { botPath } from '../labRoutes';
import ui from '../Lab.module.css';
import { Tag } from './Tag';
import styles from './BotCard.module.css';

const TONES = { active: 'ok', paused: 'warn', error: 'bad' };

/** Un bot de la estrategia. Lo demás se maneja en su ficha, con sus avisos y confirmaciones. `children`: más botones. */
export function BotCard({ bot, account, error = null, children }) {
  const problem = describeMixedAccount(bot, account) || describeError(bot, account) || describePendingStop(bot);
  return (
    <article className={`${styles.card} ${isReal(bot) ? styles.real : ''}`}>
      <div className={ui.spread}>
        <span className={ui.row}>
          {isReal(bot) && <Tag tone="real">Real</Tag>}
          <strong>#{bot.id} · {versionLabel(bot)}</strong>
        </span>
        <Tag tone={TONES[bot.status]}>{statusLabel(bot.status)}</Tag>
      </div>
      <p className={ui.muted}>{bot.status === 'active' ? 'Opera' : 'Operaría'} {bot.asset} {bot.timeframe} con dinero real en «{bot.account?.alias || 'sin cuenta'}»: {formatUsd(bot.sizeUsd ?? bot.size)} por operación a {bot.leverage}x.</p>
      {bot.managedPosition && <p>Posición registrada: {positionLabel({ asset: bot.asset, ...bot.managedPosition })}</p>}
      {problem && <p className={ui.error}>⚠ {problem}</p>}
      {bot.hasPendingChanges === true && <p className={ui.muted}>El borrador tiene cambios que este bot aún no usa.</p>}
      {error && <p className={ui.error} role="alert">⚠ {error}</p>}
      <div className={ui.actions}><Link className="btn btn-secondary" to={botPath(bot.id)} aria-label={`Abrir el bot #${bot.id}`}>Abrir bot</Link>{children}</div>
    </article>
  );
}
