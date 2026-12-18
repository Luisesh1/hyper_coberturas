import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { botsApi, strategiesApi } from '../../services/api';
import { useTradingContext } from '../../context/TradingContext';
import { useConfirmAction } from '../../hooks/useConfirmAction';
import { sameId, useDetailParam } from '../../hooks/useDetailParam';
import { HEDGE_ACCOUNT_REASON, isUsableByBots } from '../../utils/accountPurpose';
import { formatAccountIdentity, formatUsd } from '../../utils/hyperliquidAccounts';
import { ConfirmDialog } from '../../components/shared/ConfirmDialog';
import { AccountAutocomplete } from '../../components/shared/AccountAutocomplete';
import { Skeleton } from '../../components/shared/Skeleton';
import { Notice } from '../../components/shared/Notice';
import { ReasonedAction } from '../../components/shared/ReasonedAction';
import { useBotForm } from './hooks/useBotForm';
import { BotSidebar } from './components/BotSidebar';
import { BotNotices } from './components/BotNotices';
import { BotActionBar } from './components/BotActionBar';
import { BotLiveStatus } from './components/BotLiveStatus';
import { BotRunLogs } from './components/BotRunLogs';
import { TIMEFRAMES } from '../../config/timeframes';
import {
  PARITY_CHANGES, START_LABEL, executionLabel, needsParityConsent, positionLabel, protectionHint, saveBlock, statusLabel, versionLabel,
} from './botView';
import styles from './BotsPage.module.css';

const NEW_BOT = 'nuevo';
/** Con `bot` recién leído: lo que va a operar, no lo que hay en pantalla. */
function describeActivation(bot) {
  return {
    title: `${START_LABEL[bot.status] || 'Activar'} bot #${bot.id}`,
    message: `Operará ${bot.asset} con dinero real: ${bot.sizingMode === 'pct_equity' ? `el ${bot.pctEquity} % del capital` : formatUsd(bot.sizeUsd)} por operación a ${bot.leverage}x en la cuenta «${bot.account.alias}», con «${bot.strategyName}» ${versionLabel(bot)}.`,
    confirmLabel: 'Operar con dinero real',
  };
}

/** Lo que cambia, para el diálogo y para el aviso del formulario. */
function ParityChanges() {
  return PARITY_CHANGES.map((text) => <span key={text} className={styles.parityItem}>{text}</span>);
}

/** Antes de que una persona pase un bot de la ejecución anterior a la nueva. */
function describeParity(bot, verb) {
  return {
    title: `${verb} bot #${bot.id} con la ejecución nueva`,
    message: (
      <>
        Este bot usa la ejecución anterior. Al {verb.toLowerCase()}lo pasa a la nueva, la misma del backtest, y cambia cómo opera:
        <ParityChanges />
      </>
    ),
    confirmLabel: `${verb} y pasar a la nueva`,
    variant: 'info',
  };
}

const CONFIRM = {
  pause: (bot) => bot.managedPosition && {
    title: `Pausar bot #${bot.id}`,
    message: `Su posición (${positionLabel({ asset: bot.asset, ...bot.managedPosition })}) sigue abierta, y el bot ya no la cerrará con sus señales.`,
    confirmLabel: 'Pausar',
  },
  stop: (bot) => ({ title: `Detener bot #${bot.id}`, message: 'Dejará de evaluar y de abrir. Si tiene una posición, no se cierra.', confirmLabel: 'Detener' }),
  archive: (bot) => ({
    title: `Archivar bot #${bot.id}`,
    message: 'Dejará de aparecer en la lista y no se podrá activar. Su historial se conserva, pero por ahora no se puede recuperar desde la app.',
    confirmLabel: 'Archivar',
  }),
  updateVersion: (bot) => ({
    title: `Actualizar bot #${bot.id}`,
    message: `${bot.version ? `Pasará de la ${versionLabel(bot)} al` : 'Usará el'} código guardado ahora en «${bot.strategyName}». No se activará solo.`,
    confirmLabel: 'Actualizar',
    variant: 'info',
  }),
};

function BotsPage({ selectedAsset }) {
  const { accounts, accountsError, refreshAccounts, defaultAccountId, isLoadingAccounts, lastBotEvent, addNotification } = useTradingContext();
  const navigate = useNavigate();
  const [bots, setBots] = useState([]);
  const [strategies, setStrategies] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const { dialog, confirm } = useConfirmAction();

  // Donde no caben lista y ficha, abrir la ficha añade una entrada al historial.
  const isNarrow = window.matchMedia('(max-width: 1100px)').matches;
  const route = useDetailParam('bot', { push: isNarrow });

  const loadData = useCallback(async () => {
    try {
      const [b, s] = await Promise.all([botsApi.list(), strategiesApi.list()]);
      setBots(b);
      setStrategies(s);
      setLoadError('');
    } catch (err) {
      setLoadError(err.message);
      addNotification('error', `Error al cargar: ${err.message}`);
    } finally {
      setIsLoading(false);
    }
  }, [addNotification]);

  useEffect(() => { loadData(); }, [loadData]);

  const botAccounts = useMemo(() => accounts.filter(isUsableByBots), [accounts]);
  const canUseAccount = useCallback((id) => botAccounts.some((a) => Number(a.id) === Number(id)), [botAccounts]);
  // Al terminar un archivado lento puede haber ya otra ficha abierta: esa no se cierra.
  const currentRoute = useRef(route);
  currentRoute.current = route;
  const archivedIds = useRef(new Set());
  const handleArchived = useCallback((id) => {
    archivedIds.current.add(Number(id));
    if (sameId(id, currentRoute.current.value)) currentRoute.current.close();
  }, []);

  const botForm = useBotForm({
    bots,
    selectedAsset,
    defaultAccountId: canUseAccount(defaultAccountId) ? defaultAccountId : null,
    canUseAccount,
    onArchived: handleArchived,
    onReload: loadData,
    addNotification,
  });
  const { selected, selectedId, select } = botForm;

  // La ficha abierta la manda la URL: así funcionan recargar y «atrás». Si la última
  // recarga falló, se abre de la lista que hay: nunca se queda la ficha de otro bot.
  useEffect(() => {
    if (isLoading || route.value === null) return;
    if (route.value === NEW_BOT) {
      if (selectedId !== null) select(null);
      return;
    }
    if (sameId(selectedId, route.value)) return;
    const bot = bots.find((b) => sameId(b.id, route.value));
    if (bot && archivedIds.current.has(Number(bot.id))) return; // la lista aún no lo sabe
    if (bot) select(bot);
    else if (!loadError) route.clear();
    else if (selectedId !== null) select(null); // puede existir: se abrirá al reintentar
  }, [isLoading, loadError, bots, route, selectedId, select]);

  // En el teléfono la ficha sustituye a la lista: se empieza a leer por arriba.
  const detailRef = useRef(null);
  useEffect(() => {
    if (!isNarrow || route.value === null) return;
    // La cabecera de la app es fija y su alto cambia con el ancho. scrollIntoView no
    // la esquiva: con el `overflow: clip` de la app se ignora scroll-margin-top.
    const header = document.querySelector('header')?.offsetHeight || 0;
    window.scrollTo({ top: detailRef.current.getBoundingClientRect().top + window.scrollY - header - 8 });
  }, [isNarrow, route.value, selectedId]);

  useEffect(() => {
    if (!lastBotEvent) return;
    loadData();
    botForm.refreshRuns();
  }, [lastBotEvent]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleOpen = async (id) => {
    const isOpen = id === NEW_BOT ? selectedId === null && route.value === NEW_BOT : sameId(selectedId, id);
    if (!isOpen && botForm.isDirty) {
      const ok = await confirm({
        title: 'Hay cambios sin guardar',
        message: 'Si sigues, perderás los ajustes que has escrito.',
        confirmLabel: 'Descartar',
      });
      if (!ok) return;
      select(null);
    }
    route.open(id);
  };

  const handleAction = async (act) => {
    let question = CONFIRM[act]?.(selected);
    let updatedAt;
    if (act === 'activate') {
      const saved = await botForm.readSaved();
      if (!saved) return;
      if (saved.status === 'active') {
        addNotification('info', `El bot #${saved.id} ya estaba activo.`);
        await loadData();
        return;
      }
      updatedAt = saved.updatedAt;
      question = describeActivation(saved);
    }
    const toParity = act === 'updateVersion' && needsParityConsent(selected);
    if (toParity) question = describeParity(selected, 'Actualizar');
    if (question && !(await confirm(question))) return;
    await botForm.action(act, updatedAt, toParity ? { acceptParity: true } : undefined);
  };

  const handleSave = async (e) => {
    e.preventDefault();
    const toParity = needsParityConsent(selected);
    if (toParity && !(await confirm(describeParity(selected, 'Guardar')))) return;
    const id = await botForm.save({ acceptParity: toParity });
    if (id) route.open(id);
  };

  const { form, errors, update } = botForm;
  const accountOf = (id) => accounts.find((a) => Number(a.id) === Number(id)) || null;
  const selectedStrategy = strategies.find((s) => Number(s.id) === Number(form.strategyId)) || null;
  const activeBots = bots.filter((b) => b.status === 'active').length;
  const recoveringBots = bots.filter((b) => b.runtime?.state && b.runtime.state !== 'healthy').length;
  const hiddenAccounts = accounts.length - botAccounts.length;
  const chosenAccount = accountOf(form.accountId);
  // La URL pide un bot que aún no está en el formulario: lo que se escribiera se perdería.
  const isOpening = route.value !== null && route.value !== NEW_BOT && !sameId(selectedId, route.value);
  const shown = isOpening ? null : selected; // mientras tanto, nada del bot anterior
  const status = shown && <BotLiveStatus bot={shown} runs={botForm.runs} />;
  const slHint = protectionHint(shown);
  const openAccounts = () => navigate('/config?section=accounts');

  return (
    <div className={`${styles.page} ${route.value === null ? '' : styles.detailOpen}`}>
      <div className={styles.hero}>
        <div>
          <span className={styles.eyebrow}>Bots</span>
          <h1 className={styles.title}>Bots automatizados</h1>
          <p className={styles.lead}>Cada bot opera con una versión fija de su estrategia.</p>
        </div>
        <div className={styles.stats}>
          <div className={styles.stat}><strong>{bots.length}</strong><span>total</span></div>
          <div className={`${styles.stat} ${styles.statGreen}`}><strong>{activeBots}</strong><span>activos</span></div>
          {recoveringBots > 0 && <div className={`${styles.stat} ${styles.statRed}`}><strong>{recoveringBots}</strong><span>con problemas</span></div>}
        </div>
      </div>

      {loadError && (
        <Notice tone="error" role="alert" actions={<button type="button" className="btn btn-secondary" onClick={loadData}>Reintentar</button>}>
          No se han podido cargar los bots: {loadError}
        </Notice>
      )}

      <div className={styles.layout}>
        <div className={styles.sidebarWrap}>
          <BotSidebar
            bots={bots}
            accounts={accounts}
            isLoading={isLoading}
            selectedBotId={selectedId}
            onSelectBot={(b) => handleOpen(b.id)}
            onNewBot={() => handleOpen(NEW_BOT)}
          />
        </div>

        <div ref={detailRef} className={styles.main}>
          <button type="button" className={styles.back} onClick={route.close} aria-label="Volver a la lista de bots">‹ Bots</button>

          {shown && (
            <section className={styles.card}>
              <div className={styles.cardHeader}>
                <h2 className={styles.cardTitle}>#{shown.id} · {shown.strategyName} {versionLabel(shown)}</h2>
                <span className={`${styles.statusBadge} ${styles[`status_${shown.status}`]}`}>{statusLabel(shown.status)}</span>
              </div>
              <p className={styles.sub}>Opera {shown.asset} en {formatAccountIdentity(shown.account)} · {executionLabel(shown)}</p>
              <BotNotices
                bot={shown}
                account={accountOf(shown.accountId)}
                error={botForm.actionError}
                isActing={botForm.isActing}
                onUpdate={() => handleAction('updateVersion')}
                onRecheck={loadData}
                onOpenAccounts={openAccounts}
              />
              <BotActionBar bot={shown} account={accountOf(shown.accountId)} isDirty={botForm.isDirty} isActing={botForm.isActing} onAction={handleAction} />
            </section>
          )}

          {isNarrow && status}

          {isOpening && !loadError && <Skeleton variant="card" height={320} />}

          {!isOpening && <form className={styles.card} onSubmit={handleSave}>
            <div className={styles.cardHeader}>
              <h2 className={styles.cardTitle}>{form.id ? 'Configuración' : 'Nuevo bot'}</h2>
              {botForm.isDirty && <span className={styles.dirty}>Sin guardar</span>}
            </div>

            <div className={styles.formGrid}>
              <label className={styles.field}>
                <span>Estrategia *</span>
                <select value={form.strategyId} onChange={(e) => update('strategyId', e.target.value)}>
                  <option value="">Selecciona…</option>
                  {selected?.strategy?.archived && <option value={selected.strategyId}>{selected.strategyName} (archivada)</option>}
                  {strategies.map((s) => <option key={s.id} value={s.id}>{s.name} · {s.timeframe}</option>)}
                </select>
                {errors.strategyId && <span className={styles.fieldError}>{errors.strategyId}</span>}
                {selectedStrategy?.latestBacktest?.summary && (
                  <small className={styles.hint}>
                    Último backtest: {selectedStrategy.latestBacktest.summary.trades ?? 0} operaciones, {selectedStrategy.latestBacktest.summary.winRate ?? '—'}% ganadas
                  </small>
                )}
              </label>
              <label className={styles.field}>
                <span>Activo</span>
                <input value={form.asset} onChange={(e) => update('asset', e.target.value.toUpperCase())} placeholder="BTC" />
              </label>
              <label className={styles.field}>
                <span>Temporalidad</span>
                <select value={form.timeframe} onChange={(e) => update('timeframe', e.target.value)}>
                  {TIMEFRAMES.map((tf) => <option key={tf.value} value={tf.value}>{tf.label}</option>)}
                </select>
              </label>
              <label className={styles.field}>
                <span>Tamaño</span>
                <select value={form.sizingMode} onChange={(e) => update('sizingMode', e.target.value)}>
                  <option value="usd">Monto fijo en USD</option>
                  <option value="pct_equity">% del capital de la cuenta</option>
                </select>
              </label>
              <label className={styles.field}>
                <span>Monto en USD *</span>
                <input inputMode="decimal" value={form.size} onChange={(e) => update('size', e.target.value)} placeholder="100" />
                {form.sizingMode === 'pct_equity' && <small className={styles.hint}>Con % del capital no se usa: se guarda por si vuelves al monto fijo.</small>}
                {errors.size && <span className={styles.fieldError}>{errors.size}</span>}
              </label>
              {form.sizingMode === 'pct_equity' && (
                <label className={styles.field}>
                  <span>% del capital *</span>
                  <input inputMode="decimal" value={form.pctEquity} onChange={(e) => update('pctEquity', e.target.value)} placeholder="5" />
                  {errors.pctEquity && <span className={styles.fieldError}>{errors.pctEquity}</span>}
                </label>
              )}
              <label className={styles.field}>
                <span>Apalancamiento</span>
                <input inputMode="decimal" value={form.leverage} onChange={(e) => update('leverage', e.target.value)} placeholder="10" />
                {errors.leverage && <span className={styles.fieldError}>{errors.leverage}</span>}
              </label>
              <label className={styles.field}>
                <span>Margen</span>
                <select value={form.marginMode} onChange={(e) => update('marginMode', e.target.value)}>
                  <option value="cross">Cruzado</option>
                  <option value="isolated">Aislado</option>
                </select>
              </label>
              <label className={styles.field}>
                <span>Stop loss, %</span>
                <input inputMode="decimal" value={form.stopLossPct} aria-describedby={slHint ? 'bot-sltp-hint' : undefined} onChange={(e) => update('stopLossPct', e.target.value)} placeholder="1.5" />
                {errors.stopLossPct && <span className={styles.fieldError}>{errors.stopLossPct}</span>}
              </label>
              <label className={styles.field}>
                <span>Take profit, %</span>
                <input inputMode="decimal" value={form.takeProfitPct} aria-describedby={slHint ? 'bot-sltp-hint' : undefined} onChange={(e) => update('takeProfitPct', e.target.value)} placeholder="3" />
                {errors.takeProfitPct && <span className={styles.fieldError}>{errors.takeProfitPct}</span>}
              </label>
            </div>
            {slHint && <p id="bot-sltp-hint" className={styles.hint}>{slHint}</p>}

            <div className={styles.accountField}>
              <AccountAutocomplete
                accounts={botAccounts}
                selectedAccountId={form.accountId}
                onSelect={(a) => update('accountId', a.id)}
                label="Cuenta Hyperliquid *"
                disabled={isLoadingAccounts || botAccounts.length === 0}
                placeholder="Selecciona una cuenta"
                showPurpose
              />
              {errors.accountId && <span className={styles.fieldError}>{errors.accountId}</span>}
              {chosenAccount && !isUsableByBots(chosenAccount) && (
                <p className={styles.hint}>La cuenta actual, «{chosenAccount.alias}», es para coberturas. Elige otra.</p>
              )}
              {chosenAccount && chosenAccount.purpose === null && (
                <p className={styles.hint}>Esta cuenta está sin asignar. Al guardar quedará solo para bots, y para eso no puede tener posiciones ni órdenes abiertas.</p>
              )}
              {hiddenAccounts > 0 && (
                <p className={styles.hint}>
                  {hiddenAccounts === 1 ? 'Hay 1 cuenta de coberturas que no aparece.' : `Hay ${hiddenAccounts} cuentas de coberturas que no aparecen.`} {HEDGE_ACCOUNT_REASON}
                </p>
              )}
              {accountsError && !isLoadingAccounts && (
                <Notice tone="error" role="alert" actions={<button type="button" className="btn btn-secondary" onClick={() => refreshAccounts()}>Reintentar</button>}>
                  No se han podido cargar las cuentas: {accountsError}
                </Notice>
              )}
              {!isLoadingAccounts && !accountsError && botAccounts.length === 0 && (
                <Notice tone="warn" actions={<button type="button" className="btn btn-secondary" onClick={openAccounts}>Ir a las cuentas</button>}>
                  No tienes ninguna cuenta para bots. Añade una o cambia el uso de otra que esté vacía.
                </Notice>
              )}
            </div>

            <label className={styles.codeField}>
              <span>Parámetros (JSON)</span>
              <textarea value={form.params} onChange={(e) => update('params', e.target.value)} rows={6} spellCheck={false} />
              {errors.params && <span className={styles.fieldError}>{errors.params}</span>}
            </label>

            {needsParityConsent(selected) && (
              <Notice tone="warn">
                <span>Este bot usa la ejecución anterior. Al guardarlo pasará a la nueva, la misma del backtest, y cambiará cómo opera:</span>
                <ParityChanges />
              </Notice>
            )}
            {!selected && (
              <p className={styles.hint}>Los bots nuevos usan la ejecución nueva: hacen lo mismo que el backtest, con salidas parciales reales y el SL/TP desde el precio de entrada.</p>
            )}
            {!selected && botForm.actionError && <Notice tone="error" role="alert">{botForm.actionError}</Notice>}
            <div className={styles.saveRow}>
              <ReasonedAction type="submit" className="btn-primary" reason={saveBlock(selected)} disabled={botForm.isSaving}>
                {botForm.isSaving ? 'Guardando…' : form.id ? 'Guardar cambios' : 'Crear bot'}
              </ReasonedAction>
              {selected && botForm.isDirty && (
                <button type="button" className="btn btn-secondary" onClick={botForm.discard} disabled={botForm.isSaving}>Descartar cambios</button>
              )}
            </div>
          </form>}

          {shown && (
            <div className={styles.bottomGrid}>
              {!isNarrow && status}
              <BotRunLogs runs={botForm.runs} />
            </div>
          )}
        </div>
      </div>

      <ConfirmDialog {...dialog} />
    </div>
  );
}

export default BotsPage;
