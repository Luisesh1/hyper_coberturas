import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ConfirmDialog } from '../../../components/shared/ConfirmDialog';
import { Notice } from '../../../components/shared/Notice';
import { ReasonedAction } from '../../../components/shared/ReasonedAction';
import { SkeletonCardList } from '../../../components/shared/Skeleton';
import { useTradingContext } from '../../../context/TradingContext';
import { useConfirmAction } from '../../../hooks/useConfirmAction';
import { botsApi } from '../../../services/api';
import { isUsableByBots } from '../../../utils/accountPurpose';
import { updateBlock } from '../../Bots/botView';
import { botPath, strategyPath } from '../labRoutes';
import { appDoubts, doubtsQuestion, markReviewed } from '../lib/appDoubts';
import { describeLabError } from '../lib/labErrors';
import { plural, signedUsd } from '../lib/labFormat';
import { describeHistoryWarning, historyWarning } from '../lib/runView';
import ui from '../Lab.module.css';
import { BotCard } from '../components/BotCard';
import { ByApp } from '../components/ByApp';
import { PARITY_REQUIRED, changeConsents, consentFields, consentLabel } from '../components/ChangeConsents';
import { Field } from '../components/Field';
import { LoadError } from '../components/LoadError';
import styles from './DeployView.module.css';

const ACCOUNTS = '/config?section=accounts';

export function DeployView({ strategy, versions, bots, allBots, experiments, decisions }) {
  const navigate = useNavigate();
  const { accounts = [], accountsError, isLoadingAccounts, addNotification } = useTradingContext();
  const [params, setParams] = useSearchParams();
  const { dialog, confirm } = useConfirmAction();
  const [changingId, setChangingId] = useState(null);
  const [failure, setFailure] = useState(null); // { botId, error }
  const list = versions.data || [];
  const version = list.find(({ id }) => String(id) === params.get('version')) || list[0] || null;
  const accountOf = (id) => accounts.find((account) => Number(account.id) === Number(id)) || null;

  // El bot se crea o cambia con esta versión: el borrador ni se lee ni se toca. Si lo que
  // la respalda lo puso una aplicación, la persona lo confirma antes: una aplicación nunca
  // decide por ella lo que va a una cuenta con dinero.
  const load = async () => {
    const doubts = appDoubts(version, decisions);
    if (doubts.length) {
      if (!await confirm(doubtsQuestion(`¿Cargar la v${version.number}?`, doubts))) return;
      markReviewed(version.id);
    }
    navigate(botPath('nuevo', { estrategia: String(strategy.id), version: String(version.id) }));
  };
  // Lo que haya que aceptar (lo que puso una aplicación; la ejecución nueva, si el bot usa
  // la anterior) se enseña en el mismo diálogo y solo se envía si la persona confirma.
  const ask = (bot, consents) => {
    const hasOwnParams = Object.keys(bot.params || {}).length > 0;
    const move = `Pasará ${bot.version ? `de la v${bot.version.number} ` : ''}a la v${version.number}, con la misma cuenta y el mismo tamaño. No se activará solo.`;
    const own = hasOwnParams ? ' Conserva sus parámetros propios: si cambian algo, se guardará una versión con ellos y el mismo código.' : '';
    const notices = (lead) => consents.filter((consent) => !!consent.lead === lead).map(({ notice }) => notice);
    return confirm({
      title: `Cambiar el bot #${bot.id}`,
      message: consents.length ? <>{notices(true)}{move}{own}{notices(false)}</> : `${move}${own}`,
      confirmLabel: consentLabel(consents), variant: 'info',
    });
  };
  const change = async (bot) => {
    // Este bot ya tiene cuenta: al reactivarlo ejecutaría lo que puso la aplicación.
    const doubts = appDoubts(version, decisions);
    let consents = changeConsents(bot, { doubts });
    if (!(await ask(bot, consents))) return;
    setChangingId(bot.id);
    setFailure(null);
    try {
      let saved;
      try {
        saved = await botsApi.updateVersion(bot.id, { strategyVersionId: version.id, ...consentFields(consents) });
      } catch (error) {
        // El bot cambió de ejecución desde que se cargó: se pregunta con la lista del servidor.
        if (error?.code !== PARITY_REQUIRED || consents.some(({ id }) => id === 'parity')) throw error;
        consents = changeConsents(bot, { doubts, parityChanges: error.details?.changes });
        if (!(await ask(bot, consents))) return;
        saved = await botsApi.updateVersion(bot.id, { strategyVersionId: version.id, ...consentFields(consents) });
      }
      addNotification('success', `Bot #${bot.id} actualizado a la v${saved.version?.number}`);
      allBots.retry();
      if (saved.version?.id !== version.id) versions.retry();
    } catch (error) {
      setFailure({ botId: bot.id, error });
    } finally {
      setChangingId(null);
    }
  };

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
              {version.createdByApp && (
                <p className={ui.muted}>
                  <ByApp verb="Guardada" name={version.createdByApp} />. <Link to={strategyPath(strategy.id, 'versiones', { version: version.id })}>Ver sus cambios</Link>
                </p>
              )}
              <ul className={styles.facts}>
                <TestFact strategyId={strategy.id} version={version} experiments={experiments} />
                <DecisionFact strategyId={strategy.id} version={version} decisions={decisions} />
                <AccountFact accounts={accounts} error={accountsError} isLoading={isLoadingAccounts} />
              </ul>
              <HistoryNotice strategyId={strategy.id} version={version} experiments={experiments} />
              <div className={ui.actions}><button type="button" className="btn btn-primary" onClick={load}>Cargar la v{version.number} en una cuenta</button></div>
              <p className={ui.muted}>Se abre un bot nuevo con esa versión para elegir la cuenta y el tamaño. No opera hasta que lo actives y confirmes.</p>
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
          {bots.map((bot) => (
            <BotCard key={bot.id} bot={bot} account={accountOf(bot.accountId)} error={failure?.botId === bot.id ? describeLabError(failure.error) : null}>
              {version && bot.version?.id !== version.id && (
                <ReasonedAction className="btn-secondary" reason={updateBlock(bot)} disabled={changingId !== null} aria-label={`Cambiar el bot #${bot.id} a la v${version.number}`} onClick={() => change(bot)}>
                  {changingId === bot.id ? 'Cambiando…' : `Cambiar a la v${version.number}`}
                </ReasonedAction>
              )}
            </BotCard>
          ))}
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

/** Si alguna prueba de esta versión avisó de que en vivo, con menos velas, decidiría otra cosa. */
function HistoryNotice({ strategyId, version, experiments }) {
  const found = experiments.items
    .filter((item) => item.versionId === version.id)
    .flatMap((item) => (item.runs || []).map((run) => ({ experiment: item, warning: historyWarning(run) })))
    .find(({ warning }) => warning);
  if (!found) return null;
  return (
    <Notice tone="warn">
      <strong>Antes de cargarla: en vivo puede operar distinto.</strong> {describeHistoryWarning(found.warning)}{' '}
      <Link to={strategyPath(strategyId, 'experimentos', { prueba: found.experiment.id })}>Ver la prueba {found.experiment.id}</Link>
    </Notice>
  );
}

function DecisionFact({ strategyId, version, decisions }) {
  const last = decisions.items.find(({ versionId }) => versionId === version.id);
  if (!last) {
    const text = decisions.error ? 'No se han podido cargar.' : decisions.isLoading ? 'Cargando…' : decisions.nextCursor ? 'Ninguna entre las más recientes.' : 'No hay ninguna anotada.';
    return <Fact title="Decisión"><>{text} {decisions.isLoaded && <Link to={strategyPath(strategyId, 'versiones', { version: version.id })}>Ir a la v{version.number}</Link>}</></Fact>;
  }
  const goOn = last.decision === 'continuar';
  if (last.createdByApp) {
    // De una aplicación: es su propuesta, no tu visto bueno.
    return (
      <Fact title={goOn ? 'Una aplicación propuso seguir con ella' : 'Una aplicación la descartó'}>
        <ByApp verb="Anotada" name={last.createdByApp} />: {last.reason}
      </Fact>
    );
  }
  return <Fact isOk={goOn} title={goOn ? 'Decidiste seguir con ella' : 'La descartaste'}>{last.reason}</Fact>;
}

function AccountFact({ accounts, error, isLoading }) {
  const usable = accounts.filter(isUsableByBots);
  if (usable.length) return <Fact isOk title="Cuenta para bots">{usable.length === 1 ? `«${usable[0].alias}»` : `Tienes ${usable.length} para elegir.`}</Fact>;
  if (error) return <Fact title="Cuenta para bots">No se han podido cargar las cuentas.</Fact>;
  if (isLoading) return <Fact title="Cuenta para bots">Cargando…</Fact>;
  return <Fact title="Cuenta para bots">No tienes ninguna. <Link to={ACCOUNTS}>Ir a las cuentas</Link></Fact>;
}
