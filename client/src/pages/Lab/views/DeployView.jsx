import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ConfirmDialog } from '../../../components/shared/ConfirmDialog';
import { ReasonedAction } from '../../../components/shared/ReasonedAction';
import { SkeletonCardList } from '../../../components/shared/Skeleton';
import { useTradingContext } from '../../../context/TradingContext';
import { useConfirmAction } from '../../../hooks/useConfirmAction';
import { botsApi } from '../../../services/api';
import { isUsableByBots } from '../../../utils/accountPurpose';
import { updateBlock } from '../../Bots/botView';
import { botPath, strategyPath } from '../labRoutes';
import { describeLabError } from '../lib/labErrors';
import { plural, signedUsd } from '../lib/labFormat';
import ui from '../Lab.module.css';
import { BotCard } from '../components/BotCard';
import { ByApp } from '../components/ByApp';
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
      const ok = await confirm({
        title: `¿Cargar la v${version.number}?`,
        message: `${doubts.join(' ')} Revisa el código y las pruebas antes. El bot no operará hasta que lo actives y confirmes.`,
        confirmLabel: 'Sí, la he revisado', variant: 'info',
      });
      if (!ok) return;
    }
    navigate(botPath('nuevo', { estrategia: String(strategy.id), version: String(version.id) }));
  };
  const change = async (bot) => {
    const hasOwnParams = Object.keys(bot.params || {}).length > 0;
    const ok = await confirm({
      title: `Cambiar el bot #${bot.id}`,
      message: `Pasará ${bot.version ? `de la v${bot.version.number} ` : ''}a la v${version.number}, con la misma cuenta y el mismo tamaño. No se activará solo.${hasOwnParams ? ' Conserva sus parámetros propios: si cambian algo, se guardará una versión con ellos y el mismo código.' : ''}`,
      confirmLabel: 'Cambiar', variant: 'info',
    });
    if (!ok) return;
    setChangingId(bot.id);
    setFailure(null);
    try {
      const saved = await botsApi.updateVersion(bot.id, version.id);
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

/** Por qué pedir confirmación antes de cargar la versión: lo que puso una aplicación y no tú. */
function appDoubts(version, decisions) {
  const own = decisions.items.filter(({ versionId }) => versionId === version.id);
  const appGoOn = own.find(({ decision, createdByApp }) => decision === 'continuar' && createdByApp);
  const personGoOn = own.some(({ decision, createdByApp }) => decision === 'continuar' && !createdByApp);
  return [
    ...(version.createdByApp ? [`Esta versión la guardó la aplicación «${version.createdByApp}», no tú.`] : []),
    ...(appGoOn && !personGoOn ? [`Solo la aplicación «${appGoOn.createdByApp}» decidió seguir con ella.`] : []),
    // Sin las decisiones a la vista no se puede saber quién decidió: mejor preguntar.
    ...(!decisions.isLoaded || decisions.error ? ['No se han podido comprobar las decisiones sobre esta versión.'] : []),
  ];
}

function AccountFact({ accounts, error, isLoading }) {
  const usable = accounts.filter(isUsableByBots);
  if (usable.length) return <Fact isOk title="Cuenta para bots">{usable.length === 1 ? `«${usable[0].alias}»` : `Tienes ${usable.length} para elegir.`}</Fact>;
  if (error) return <Fact title="Cuenta para bots">No se han podido cargar las cuentas.</Fact>;
  if (isLoading) return <Fact title="Cuenta para bots">Cargando…</Fact>;
  return <Fact title="Cuenta para bots">No tienes ninguna. <Link to={ACCOUNTS}>Ir a las cuentas</Link></Fact>;
}
