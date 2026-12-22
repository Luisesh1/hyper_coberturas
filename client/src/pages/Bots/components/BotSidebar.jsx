import { useState } from 'react';
import { formatAccountIdentity } from '../../../utils/hyperliquidAccounts';
import { EmptyState } from '../../../components/shared/EmptyState';
import { SkeletonCardList } from '../../../components/shared/Skeleton';
import { describeError, flagMixedAccount, runtimeLabel, statusLabel, versionLabel } from '../botView';
import styles from './BotSidebar.module.css';

const FILTERS = [
  { key: 'all', label: 'Todos' },
  { key: 'active', label: 'Activos' },
  { key: 'paused', label: 'Pausados' },
  { key: 'error', label: 'Con problemas' },
];

function statusClass(status) {
  if (status === 'active') return styles.statusActive;
  if (status === 'error') return styles.statusError;
  if (status === 'paused') return styles.statusPaused;
  return styles.statusIdle;
}

function runtimeClass(state) {
  if (state === 'retrying') return styles.runtimeRetrying;
  if (state === 'degraded') return styles.runtimeDegraded;
  if (state === 'paused_by_system') return styles.runtimePaused;
  return styles.runtimeHealthy;
}

/** `accounts`: con su uso, para saber si la cuenta de un bot sigue compartida. */
export function BotSidebar({ bots, accounts = [], isLoading = false, selectedBotId, onSelectBot, onNewBot }) {
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');

  const accountOf = (bot) => accounts.find((a) => Number(a.id) === Number(bot.accountId)) || null;

  const query = search.toLowerCase();
  const filtered = bots.filter((b) => {
    if (filter === 'error' && (!b.runtime?.state || b.runtime.state === 'healthy')) return false;
    if (filter !== 'all' && filter !== 'error' && b.status !== filter) return false;
    if (query && !b.asset.toLowerCase().includes(query) && !b.strategyName?.toLowerCase().includes(query)) return false;
    return true;
  });

  const counts = {
    all: bots.length,
    active: bots.filter((b) => b.status === 'active').length,
    paused: bots.filter((b) => b.status === 'paused').length,
    error: bots.filter((b) => b.runtime?.state && b.runtime.state !== 'healthy').length,
  };

  return (
    <aside className={styles.sidebar}>
      <div className={styles.header}>
        <h3>Bots</h3>
        <button type="button" className={styles.newBtn} onClick={onNewBot}>+ Nuevo</button>
      </div>

      <div className={styles.filters}>
        {FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            aria-pressed={filter === f.key}
            className={`${styles.filterPill} ${filter === f.key ? styles.filterActive : ''}`}
            onClick={() => setFilter(f.key)}
          >
            {f.label} {counts[f.key] > 0 && <span className={styles.filterCount}>{counts[f.key]}</span>}
          </button>
        ))}
      </div>

      <input
        className={styles.search}
        aria-label="Buscar bots"
        placeholder="Buscar por activo o estrategia"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />

      <div className={styles.list}>
        {filtered.map((bot) => (
          <button
            key={bot.id}
            type="button"
            aria-current={Number(bot.id) === Number(selectedBotId) ? 'true' : undefined}
            className={`${styles.item} ${Number(bot.id) === Number(selectedBotId) ? styles.itemActive : ''}`}
            onClick={() => onSelectBot(bot)}
          >
            <div className={styles.itemTop}>
              <strong className={styles.itemName}>#{bot.id} · {bot.asset}</strong>
              <div className={styles.badges}>
                <span className={`${styles.pill} ${statusClass(bot.status)}`}>{statusLabel(bot.status)}</span>
                {bot.runtime?.state && bot.runtime.state !== 'healthy' && (
                  <span className={`${styles.runtimePill} ${runtimeClass(bot.runtime.state)}`}>{runtimeLabel(bot.runtime.state)}</span>
                )}
              </div>
            </div>
            <span className={styles.itemMeta}>{bot.strategyName} · {versionLabel(bot)}{bot.gateExemptReason === 'pre_lab' ? ' · anterior al Laboratorio' : ''}</span>
            <span className={styles.itemSub}>
              {formatAccountIdentity(bot.account)} · {bot.timeframe}
              {bot.runtime?.nextRetryAt ? ` · reintento ${new Date(bot.runtime.nextRetryAt).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })}` : ''}
            </span>
            <BotFlag bot={bot} account={accountOf(bot)} />
          </button>
        ))}
        {isLoading && <SkeletonCardList count={3} height={84} />}
        {!isLoading && !filtered.length && (
          <EmptyState
            icon="&#129302;"
            title="No hay bots aquí"
            description={bots.length ? 'Ninguno coincide con el filtro o la búsqueda.' : 'Crea el primero con una estrategia y una cuenta para bots.'}
            action="+ Nuevo bot"
            onAction={onNewBot}
          />
        )}
      </div>
    </aside>
  );
}

/** Lo más importante que le pasa al bot. La cuenta mixta manda: hay posiciones sin gestionar. */
function BotFlag({ bot, account }) {
  const mixed = flagMixedAccount(bot, account);
  if (mixed) return <span className={`${styles.flag} ${styles.flagWarn}`}>⚠ {mixed}</span>;
  const error = describeError(bot, account);
  if (error) return <span className={styles.problem}>⚠ {error}</span>;
  if (bot.hasPendingChanges === true) return <span className={styles.flag}>Hay cambios sin aplicar</span>;
  if (bot.hasPendingChanges === null) return <span className={`${styles.flag} ${styles.flagNeutral}`}>Cambios sin comprobar</span>;
  return null;
}
