import styles from './SettingsSidebar.module.css';

const SECTIONS = [
  { key: 'accounts', icon: '◈', label: 'Cuentas Hyperliquid', hint: 'Wallets y API keys' },
  { key: 'binanceOptions', icon: '🎯', label: 'Binance Opciones', hint: 'API key de opciones', isNew: true },
  { key: 'agents', icon: '✦', label: 'Acceso de agentes', hint: 'ChatGPT, Claude y Claude Code' },
  { key: 'deltaNeutralRisk', icon: '△', label: 'Delta-neutral riesgo', hint: 'Umbrales del hedge' },
  { key: 'telegram', icon: '✉', label: 'Telegram', hint: 'Notificaciones' },
  { key: 'etherscan', icon: '🧭', label: 'Etherscan', hint: 'Escaneo de pools' },
  { key: 'alchemy', icon: '⛓', label: 'Alchemy RPC', hint: 'Nodo RPC personal' },
  { key: 'drpc', icon: '⇄', label: 'dRPC', hint: 'RPC de respaldo balanceado', isNew: true },
];

export function SettingsSidebar({ active, onSelect, status }) {
  return (
    <aside className={styles.sidebar}>
      <h3 className={styles.heading}>Secciones</h3>
      {SECTIONS.map((s) => {
        const st = status[s.key];
        const isActive = active === s.key;
        return (
          <button
            key={s.key}
            className={`${styles.item} ${isActive ? styles.itemActive : ''}`}
            onClick={() => onSelect(s.key)}
          >
            <span className={styles.itemIcon}>{s.icon}</span>
            <div className={styles.itemBody}>
              <span className={styles.itemLabel}>
                {s.label}
                {s.isNew && <span className={styles.newBadge}>Nuevo</span>}
              </span>
              <span className={styles.itemHint}>{s.hint}</span>
            </div>
            {st && (
              <span className={`${styles.badge} ${st.ok ? styles.badgeGreen : styles.badgeOff}`}>
                {st.text}
              </span>
            )}
          </button>
        );
      })}
    </aside>
  );
}
