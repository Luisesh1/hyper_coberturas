import { useEffect, useState } from 'react';
import { useTradingContext } from '../../../context/TradingContext';
import { settingsApi } from '../../../services/api';
import { formatUsd } from '../../../utils/hyperliquidAccounts';
import { purposeLabel } from '../../../utils/accountPurpose';
import { AccountPurposeTag } from '../../../components/shared/AccountPurposeTag';
import { Notice } from '../../../components/shared/Notice';
import { SkeletonCardList } from '../../../components/shared/Skeleton';
import { EmptyState } from '../../../components/shared/EmptyState';
import { AccountPurposeModal } from './AccountPurposeModal';
import styles from './HyperliquidAccountsSection.module.css';

export function HyperliquidAccountsSection({ onOpenForm, onDeleteAccount }) {
  const { accounts, accountsError, refreshAccounts, isLoadingAccounts, addNotification } = useTradingContext();
  const [purposeId, setPurposeId] = useState(null);
  const purposeAccount = accounts.find((account) => account.id === purposeId) || null;

  useEffect(() => {
    if (accounts.length === 0) {
      refreshAccounts().catch(() => {});
    }
  }, [accounts.length, refreshAccounts]);

  async function handleSetDefault(accountId) {
    try {
      await settingsApi.setDefaultHyperliquidAccount(accountId);
      await refreshAccounts({ refreshAccountId: accountId });
      addNotification('success', 'Cuenta predeterminada actualizada');
    } catch (err) {
      addNotification('error', err.message);
    }
  }

  async function handlePurposeSaved(purpose) {
    const { alias } = purposeAccount;
    await refreshAccounts();
    setPurposeId(null);
    addNotification('success', `«${alias}»: ${purposeLabel(purpose).toLowerCase()}`);
  }

  return (
    <div className={styles.section}>
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          <h2 className={styles.title}>Cuentas Hyperliquid</h2>
          <p className={styles.subtitle}>Cada cuenta sirve para una sola cosa: bots o coberturas.</p>
        </div>
        <button type="button" className={styles.addBtn} onClick={() => onOpenForm(null)}>+ Nueva cuenta</button>
      </div>

      {isLoadingAccounts && accounts.length === 0 && <SkeletonCardList count={2} height={150} />}

      {accountsError && !isLoadingAccounts && (
        <Notice tone="error" role="alert" actions={<button type="button" className="btn btn-secondary" onClick={() => refreshAccounts()}>Reintentar</button>}>
          No se han podido cargar las cuentas: {accountsError}
        </Notice>
      )}

      {!isLoadingAccounts && !accountsError && accounts.length === 0 && (
        <EmptyState
          icon="🔑"
          title="No hay cuentas"
          description="Añade tu primera cuenta de Hyperliquid para empezar."
          action="+ Nueva cuenta"
          onAction={() => onOpenForm(null)}
        />
      )}

      {accounts.length > 0 && (
        <div className={styles.grid}>
          {accounts.map((account) => (
            <article key={account.id} className={styles.card}>
              <div className={styles.cardTop}>
                <span className={styles.cardAlias}>{account.alias}</span>
                <AccountPurposeTag purpose={account.purpose} />
              </div>
              <div className={styles.cardMeta}>{account.shortAddress}</div>
              <div className={styles.cardBalance}>
                Saldo {formatUsd(account.balanceUsd)}{account.isDefault && ' · Predeterminada'}
              </div>
              {!account.purpose && <div className={styles.cardHint}>Elige su uso antes de operar con ella.</div>}
              <div className={styles.cardActions}>
                <button
                  type="button"
                  className={account.purpose ? styles.actionBtn : styles.chooseBtn}
                  onClick={() => setPurposeId(account.id)}
                >
                  {account.purpose ? 'Cambiar uso' : 'Elegir uso'}
                </button>
                <button type="button" className={styles.actionBtn} onClick={() => onOpenForm(account)}>Editar</button>
                {!account.isDefault && (
                  <button type="button" className={styles.actionBtn} onClick={() => handleSetDefault(account.id)}>Predeterminar</button>
                )}
                <button type="button" className={styles.deleteBtn} onClick={() => onDeleteAccount(account)}>Eliminar</button>
              </div>
            </article>
          ))}
        </div>
      )}

      {purposeAccount && (
        <AccountPurposeModal account={purposeAccount} onClose={() => setPurposeId(null)} onSaved={handlePurposeSaved} onFailed={refreshAccounts} />
      )}
    </div>
  );
}
