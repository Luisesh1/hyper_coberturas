import { useState, useEffect } from 'react';
import { useAuth } from '../../context/AuthContext';
import { AccountAutocomplete } from '../shared/AccountAutocomplete';
import { loadPct } from './constants';
import { autoExitPrice, entryHint, hedgeSizing } from './hedgeFormModel';
import { AutoExitPctModal } from './AutoExitPctModal';
import { DirectionToggle } from './DirectionToggle';
import { HedgeSummary } from './HedgeSummary';
import { LeverageField } from './LeverageField';
import { SizeField } from './SizeField';
import styles from './HedgePanel.module.css';

/**
 * HedgeForm -- left column of the hedge panel.
 * Holds the form state and composes: account selector, DirectionToggle,
 * entry/exit fields, SizeField, LeverageField, label, HedgeSummary,
 * submit button and AutoExitPctModal.
 */
export function HedgeForm({
  accounts,
  selectedAccountId,
  setSelectedAccountId,
  isLoadingAccounts,
  refreshAccountSummary,
  prices,
  asset,
  setAsset,
  isConnected,
  isPriceStale,
  createHedge,
}) {
  const { user } = useAuth();

  const [direction, setDirection]   = useState('short');
  const [entryPrice, setEntryPrice] = useState('');
  const [exitPrice, setExitPrice]   = useState('');
  const [size, setSize]             = useState('');
  const [denomination, setDenomination] = useState('USDC');
  const [leverage, setLeverage]     = useState(10);
  const [label, setLabel]           = useState('');
  const [autoExit, setAutoExit]     = useState(true);
  const [autoExitPct, setAutoExitPct] = useState(() => loadPct(user?.username));
  const [showPctModal, setShowPctModal] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const isLong = direction === 'long';

  // Reload pct from localStorage when user changes
  useEffect(() => {
    setAutoExitPct(loadPct(user?.username));
  }, [user?.username]);

  // Cuando autoExit esta activo, recalcula exitPrice como +/-X% del entryPrice
  useEffect(() => {
    if (!autoExit) return;
    const auto = autoExitPrice({ entryPrice, isLong, pct: autoExitPct });
    if (auto === null) return;
    setExitPrice(auto);
  }, [autoExit, entryPrice, isLong, autoExitPct]);

  const savePct = (n) => {
    setAutoExitPct(n);
    localStorage.setItem(`hedge_autoexit_pct_${user?.username}`, n.toString());
    setShowPctModal(false);
  };

  const currentPrice = prices[asset] ? parseFloat(prices[asset]) : null;

  const { entryNum, exitNum, sizeInAsset, notional, margin, priceValid, logicValid } = hedgeSizing({
    entryPrice, exitPrice, size, denomination, currentPrice, leverage, isLong,
  });

  const handleCreate = async (e) => {
    e.preventDefault();
    if (!selectedAccountId) return;
    setIsSubmitting(true);
    try {
      await createHedge({ accountId: selectedAccountId, asset, entryPrice, exitPrice, size: sizeInAsset, leverage, label, direction });
      await refreshAccountSummary(selectedAccountId, { force: true }).catch(() => {});
      setEntryPrice('');
      setExitPrice('');
      setSize('');
      setDenomination('USDC');
      setLabel('');
    } catch {
      // notificado por contexto
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className={styles.formCol}>
      {/* Section header */}
      <div className={styles.colLabel}>Abrir Cobertura</div>

      <AccountAutocomplete
        accounts={accounts}
        selectedAccountId={selectedAccountId}
        onSelect={(account) => {
          setSelectedAccountId(account.id);
          refreshAccountSummary(account.id, { force: true }).catch(() => {});
        }}
        label="Cuenta de cobertura"
        disabled={isLoadingAccounts || accounts.length === 0}
        placeholder="Selecciona una cuenta de Hyperliquid"
      />

      {/* Direction selector */}
      <DirectionToggle
        isLong={isLong}
        onChange={(next) => { setDirection(next); setExitPrice(''); }}
      />

      <form className={styles.form} onSubmit={handleCreate}>
        {/* Par y precio actual */}
        <div className={styles.row2}>
          <div className={styles.field}>
            <label className={styles.label}>Par de futuros</label>
            <input
              className={styles.input}
              type="text"
              placeholder="BTC"
              value={asset}
              onChange={(e) => setAsset(e.target.value.toUpperCase())}
              required
            />
          </div>
          <div className={styles.field}>
            <label className={styles.label}>Precio actual</label>
            <div className={styles.priceDisplay}>
              {currentPrice
                ? `$${currentPrice.toLocaleString('en-US', { minimumFractionDigits: 2 })}`
                : '—'}
            </div>
          </div>
        </div>

        {/* Separador: Condiciones de activacion */}
        <div className={isLong ? styles.sectionDividerLong : styles.sectionDivider}>
          <span>{isLong ? '▲' : '▼'}</span>
          <span className={styles.sectionTitle}>Condiciones de activacion</span>
        </div>

        {/* Entry + Exit en horizontal */}
        <div className={styles.row2}>
          {/* Entry */}
          <div className={styles.field}>
            <div className={styles.labelRow}>
              <label className={styles.label}>Entrada</label>
              <span className={styles.hint}>{isLong ? 'precio ≥' : 'precio ≤'}</span>
            </div>
            <div className={styles.inputGroup}>
              <span className={styles.inputPrefix}>$</span>
              <input
                className={`${styles.input} ${styles.inputInner}`}
                type="number" step="0.01" min="0" placeholder="ej: 95000"
                value={entryPrice}
                onChange={(e) => setEntryPrice(e.target.value)}
                required
              />
              {currentPrice && (
                <button type="button" className={styles.priceBtn}
                  onClick={() => setEntryPrice(currentPrice.toFixed(2))}>Actual</button>
              )}
            </div>
            {currentPrice && entryNum > 0 && (
              <span className={styles.fieldHint}>
                {entryHint({ isLong, entryNum, currentPrice })}
              </span>
            )}
          </div>

          {/* Exit / SL */}
          <div className={styles.field}>
            <div className={styles.labelRow}>
              <label className={styles.label}>{isLong ? 'Salida SL' : 'Salida'}</label>
              <span className={styles.autoExitGroup}>
                <label className={styles.autoExitLabel}>
                  <input
                    type="checkbox"
                    checked={autoExit}
                    onChange={(e) => setAutoExit(e.target.checked)}
                    className={styles.autoExitCheck}
                  />
                  Auto {autoExitPct}%
                </label>
                <button
                  type="button"
                  className={styles.pctEditBtn}
                  onClick={() => setShowPctModal(true)}
                  title="Editar porcentaje"
                  aria-label="Editar porcentaje de auto-exit"
                >✎</button>
              </span>
            </div>
            <div className={styles.inputGroup}>
              <span className={styles.inputPrefix}>$</span>
              <input
                className={`${styles.input} ${styles.inputInner}`}
                type="number" step="0.01" min="0"
                placeholder={isLong ? 'ej: 90000' : 'ej: 100000'}
                value={exitPrice}
                onChange={(e) => { if (!autoExit) setExitPrice(e.target.value); }}
                disabled={autoExit}
                required
              />
              {currentPrice && !autoExit && (
                <button type="button" className={styles.priceBtn}
                  onClick={() => setExitPrice(currentPrice.toFixed(2))}>Actual</button>
              )}
            </div>
            {priceValid && !logicValid && (
              <span className={styles.fieldError}>
                {isLong ? 'SL debe ser < entrada' : 'Salida debe ser > entrada'}
              </span>
            )}
            {isLong && entryNum > 0 && exitNum > 0 && exitNum < entryNum && (
              <span className={styles.fieldHint}>
                SL a {((entryNum - exitNum) / entryNum * 100).toFixed(2)}% bajo entrada
              </span>
            )}
          </div>
        </div>

        {/* Tamano y apalancamiento */}
        <div className={styles.row2}>
          <SizeField
            asset={asset}
            denomination={denomination}
            onDenominationChange={(d) => { setDenomination(d); setSize(''); }}
            size={size}
            onSizeChange={setSize}
            sizeInAsset={sizeInAsset}
          />
          <LeverageField leverage={leverage} onChange={setLeverage} isLong={isLong} />
        </div>

        {/* Etiqueta opcional (inline con monto convertido) */}
        <div className={styles.field}>
          <label className={styles.label}>Etiqueta <span className={styles.hint}>(opcional)</span></label>
          <input className={styles.input} type="text"
            placeholder={`ej: Cobertura ${asset} ${isLong ? 'alcista' : 'bajista'} Q3`}
            value={label} onChange={(e) => setLabel(e.target.value)} />
        </div>

        {/* Resumen */}
        {notional !== null && logicValid && (
          <HedgeSummary
            isLong={isLong}
            leverage={leverage}
            entryPrice={entryPrice}
            exitPrice={exitPrice}
            notional={notional}
            margin={margin}
          />
        )}

        <button
          type="submit"
          className={isLong ? styles.submitBtnLong : styles.submitBtn}
          disabled={isSubmitting || !selectedAccountId || !logicValid || !sizeInAsset || sizeInAsset <= 0}
        >
          {isSubmitting ? 'Creando...' : (isLong ? '▲ Activar cobertura LONG' : '▼ Activar cobertura SHORT')}
        </button>
        {!selectedAccountId && <span className={styles.fieldError}>Selecciona una cuenta para crear la cobertura.</span>}
      </form>

      {/* -- Modal editar porcentaje -- */}
      {showPctModal && (
        <AutoExitPctModal
          currentPct={autoExitPct}
          onSave={savePct}
          onClose={() => setShowPctModal(false)}
        />
      )}
    </div>
  );
}
