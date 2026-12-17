import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ConfirmDialog } from '../../../components/shared/ConfirmDialog';
import { Notice } from '../../../components/shared/Notice';
import { ReasonedAction } from '../../../components/shared/ReasonedAction';
import { SkeletonCardList } from '../../../components/shared/Skeleton';
import { useTradingContext } from '../../../context/TradingContext';
import { useConfirmAction } from '../../../hooks/useConfirmAction';
import { strategiesApi } from '../../../services/api';
import { isUsableByBots } from '../../../utils/accountPurpose';
import { stringifyJson } from '../../../utils/json';
import { botPath, strategyPath } from '../labRoutes';
import { changedIndicators, matchesVersion } from '../lib/draft';
import { describeLabError } from '../lib/labErrors';
import { plural, signedUsd } from '../lib/labFormat';
import ui from '../Lab.module.css';
import { BotCard } from '../components/BotCard';
import { Field } from '../components/Field';
import { LoadError } from '../components/LoadError';
import styles from './DeployView.module.css';

const ACCOUNTS = '/config?section=accounts';

export function DeployView({ strategy, versions, bots, allBots, experiments, decisions, draft, base, indicators, onSaveVersion }) {
  const navigate = useNavigate();
  const { accounts = [], accountsError, isLoadingAccounts } = useTradingContext();
  const [params, setParams] = useSearchParams();
  const { dialog, confirm } = useConfirmAction();
  const [isPreparing, setIsPreparing] = useState(false);
  const [error, setError] = useState(null);
  const list = versions.data || [];
  const version = list.find(({ id }) => String(id) === params.get('version')) || list[0] || null;
  const accountOf = (id) => accounts.find((account) => Number(account.id) === Number(id)) || null;

  // Un bot nuevo usa el borrador guardado: para cargar esta versión, el borrador tiene que ser igual a ella.
  const load = async () => {
    setIsPreparing(true);
    setError(null);
    try {
      const content = await strategiesApi.getVersion(version.id);
      if (!matchesVersion(draft.saved, content, indicators)) {
        const changed = changedIndicators(content, indicators);
        if (changed.length) {
          setError({ message: `La v${version.number} se guardó con otro código de ${changed.map((slug) => `@${slug}`).join(', ')}, y un bot nuevo usaría el de ahora. Guarda y prueba una versión con los indicadores actuales.` });
          return;
        }
        const ok = await confirm({
          title: `Cargar la v${version.number}`,
          message: `Un bot nuevo usa el borrador, así que pasará a ser igual que la v${version.number}. Lo que hay ahora en el borrador se guardará antes como versión: no se pierde.`,
          confirmLabel: 'Seguir', variant: 'info',
        });
        if (!ok) return;
        await onSaveVersion(`Borrador que había antes de cargar la v${version.number}`);
        await draft.persist({ ...draft.form, scriptSource: content.scriptSource, defaultParams: stringifyJson(content.params || {}) });
        base.setBase(version.id);
      }
      navigate(botPath('nuevo', { estrategia: String(strategy.id) }));
    } catch (err) {
      setError(err);
    } finally {
      setIsPreparing(false);
    }
  };

  const reason = draft.isDirty ? 'Guarda o descarta antes los cambios del código.' : null;
  return (
    <div className={styles.grid}>
      <section className={ui.card} aria-label="Poner a operar">
        <div className={ui.stack}>
          <h2 className={ui.cardTitle}>Poner a operar</h2>
          {versions.error && <LoadError what="No se han podido cargar las versiones" error={versions.error} onRetry={versions.retry} />}
          {versions.data && !version && <p>Guarda antes una versión: los bots trabajan siempre con una versión fija. <Link to={strategyPath(strategy.id)}>Ir al código</Link></p>}
          {version && (
            <>
              <Field label="Versión">
                <select value={version.id} onChange={(event) => setParams({ version: event.target.value }, { replace: true })}>
                  {list.map(({ id, number, changeNote }) => <option key={id} value={id}>v{number}{changeNote ? ` · ${changeNote.slice(0, 60)}` : ''}</option>)}
                </select>
              </Field>
              <ul className={styles.facts}>
                <TestFact strategyId={strategy.id} version={version} experiments={experiments} />
                <DecisionFact strategyId={strategy.id} version={version} decisions={decisions} />
                <AccountFact accounts={accounts} error={accountsError} isLoading={isLoadingAccounts} />
              </ul>
              {error && <Notice tone="error" role="alert">{describeLabError(error)}</Notice>}
              <ReasonedAction className="btn-primary" reason={reason} disabled={isPreparing} onClick={load}>{isPreparing ? 'Preparando…' : `Cargar la v${version.number} en una cuenta`}</ReasonedAction>
              <p className={ui.muted}>Se abre un bot nuevo para elegir la cuenta y el tamaño. No opera hasta que lo actives y confirmes.</p>
            </>
          )}
        </div>
      </section>
      <section className={ui.card} aria-label="Bots de esta estrategia">
        <div className={ui.stack}>
          <div className={ui.spread}><h2 className={ui.cardTitle}>Bots de esta estrategia</h2><span className={ui.muted}>Dinero real</span></div>
          {allBots.isLoading && <SkeletonCardList count={1} height={120} />}
          {allBots.error && <LoadError what="No se han podido cargar los bots" error={allBots.error} onRetry={allBots.retry} />}
          {allBots.data && !bots.length && <p className={ui.muted}>Ningún bot la usa todavía.</p>}
          {bots.map((bot) => <BotCard key={bot.id} bot={bot} account={accountOf(bot.accountId)} />)}
        </div>
      </section>
      <ConfirmDialog {...dialog} />
    </div>
  );
}

function Fact({ isOk, title, children }) {
  return (
    <li>
      <span className={isOk ? styles.ok : styles.todo} aria-hidden="true">{isOk ? '✓' : '!'}</span>
      <div><strong>{title}</strong><p className={ui.muted}>{children}</p></div>
    </li>
  );
}

function TestFact({ strategyId, version, experiments }) {
  const last = experiments.items.find((item) => item.versionId === version.id && item.status === 'completed' && item.runs?.[0]?.metrics);
  if (!last) {
    const text = experiments.error ? 'No se han podido cargar.' : experiments.isLoading ? 'Cargando…'
      : experiments.nextCursor ? 'Ninguna entre las más recientes.' : 'No se ha probado con precios pasados.';
    return <Fact title="Pruebas de esta versión">{text}</Fact>;
  }
  const { netPnl, trades } = last.runs[0].metrics;
  return <Fact isOk title="Pruebas de esta versión"><Link to={strategyPath(strategyId, 'experimentos', { prueba: last.id })}>Prueba {last.id}</Link>: {signedUsd(netPnl)} en {plural(trades, 'operación', 'operaciones')}.</Fact>;
}

function DecisionFact({ strategyId, version, decisions }) {
  const last = decisions.items.find(({ versionId }) => versionId === version.id);
  if (!last) {
    const text = decisions.error ? 'No se han podido cargar.' : decisions.isLoading ? 'Cargando…' : decisions.nextCursor ? 'Ninguna entre las más recientes.' : 'No hay ninguna anotada.';
    return <Fact title="Decisión"><>{text} {decisions.isLoaded && <Link to={strategyPath(strategyId, 'versiones', { version: version.id })}>Ir a la v{version.number}</Link>}</></Fact>;
  }
  return <Fact isOk={last.decision === 'continuar'} title={last.decision === 'continuar' ? 'Decidiste seguir con ella' : 'La descartaste'}>{last.reason}</Fact>;
}

function AccountFact({ accounts, error, isLoading }) {
  const usable = accounts.filter(isUsableByBots);
  if (usable.length) return <Fact isOk title="Cuenta para bots">{usable.length === 1 ? `«${usable[0].alias}»` : `Tienes ${usable.length} para elegir.`}</Fact>;
  if (error) return <Fact title="Cuenta para bots">No se han podido cargar las cuentas.</Fact>;
  if (isLoading) return <Fact title="Cuenta para bots">Cargando…</Fact>;
  return <Fact title="Cuenta para bots">No tienes ninguna. <Link to={ACCOUNTS}>Ir a las cuentas</Link></Fact>;
}
