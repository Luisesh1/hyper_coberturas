import { useCallback, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ConfirmDialog } from '../../../components/shared/ConfirmDialog';
import { Notice } from '../../../components/shared/Notice';
import { ReasonedAction } from '../../../components/shared/ReasonedAction';
import { SkeletonCardList } from '../../../components/shared/Skeleton';
import { useTradingContext } from '../../../context/TradingContext';
import { useConfirmAction } from '../../../hooks/useConfirmAction';
import { useRequest } from '../../../hooks/useRequest';
import { botsApi, labApi } from '../../../services/api';
import { updateBlock } from '../../Bots/botView';
import { botPath, strategyPath } from '../labRoutes';
import { appDoubts, doubtsQuestion, markReviewed } from '../lib/appDoubts';
import { activeShadowCount } from '../lib/deploy';
import { describeLabError } from '../lib/labErrors';
import { describeHistoryWarning, historyWarning } from '../lib/runView';
import ui from '../Lab.module.css';
import { BotCard } from '../components/BotCard';
import { ByApp } from '../components/ByApp';
import { PARITY_REQUIRED, changeConsents, consentFields, consentLabel } from '../components/ChangeConsents';
import { Field } from '../components/Field';
import { GateList } from '../components/GateList';
import { LiveRequestSheet, RejectRequestSheet } from '../components/LiveRequestSheet';
import { LoadError } from '../components/LoadError';
import { ShadowCard, StartShadowSheet } from '../components/ShadowPanel';
import styles from './DeployView.module.css';

const PARITY_OFF_REASON = 'La ejecución nueva de los bots está apagada en este servidor: por ahora no se puede pasar a real.';

/** Los activos que se pueden elegir: los de la estrategia, sin el comodín «*». */
const assetsOf = (strategy) => (strategy.assetUniverse || []).filter((asset) => asset && asset !== '*');

/**
 * Poner una versión a operar: primero en sombra (precios en vivo, dinero simulado),
 * después con dinero real. Pasar a real lo aprueba aquí la persona con su sesión: lo
 * que pida una aplicación queda como solicitud que solo ella puede aprobar o rechazar.
 */
export function DeployView({ strategy, versions, bots, allBots, experiments, decisions }) {
  const navigate = useNavigate();
  const { accounts = [], addNotification } = useTradingContext();
  const [params, setParams] = useSearchParams();
  const { dialog, confirm } = useConfirmAction();
  const [changingId, setChangingId] = useState(null);
  const [failure, setFailure] = useState(null); // { botId, error }
  const [sheet, setSheet] = useState(null); // { kind: 'shadow' | 'live' | 'reject', request? }
  const [stoppingId, setStoppingId] = useState(null);
  const list = versions.data || [];
  const version = list.find(({ id }) => String(id) === params.get('version')) || list[0] || null;
  const assets = assetsOf(strategy);
  const asset = assets.includes(params.get('activo')) ? params.get('activo') : assets[0] || 'BTC';
  const timeframe = strategy.timeframe;
  const accountOf = (id) => accounts.find((account) => Number(account.id) === Number(id)) || null;
  const setParam = (name, value) => setParams((prev) => { const next = new URLSearchParams(prev); next.set(name, value); return next; }, { replace: true });

  const gates = useRequest(useMemo(() => (version ? () => labApi.getGates({ versionId: version.id, asset, timeframe }) : null), [version, asset, timeframe]));
  // Las de esta estrategia; cuántas hay activas, de todas (el máximo es de la persona).
  const shadows = useRequest(useCallback(() => labApi.listShadows({ strategyId: strategy.id, limit: 100 }), [strategy.id]));
  const requests = useRequest(useCallback(() => labApi.listLiveRequests(), []));
  // El máximo de sombras a la vez lo pone el servidor; sin saberlo no se bloquea aquí (lo comprueba él).
  const policy = useRequest(useCallback(() => labApi.getPolicy(), []));
  // Con la ejecución nueva apagada el servidor no crea el bot real: se dice antes de pedir nada.
  const botConfig = useRequest(useCallback(() => botsApi.getConfig(), []));
  const parityOff = botConfig.data?.parityEnabled === false;
  const maxShadows = policy.data?.maxActiveShadows ?? null;
  const hasBotsAccount = accounts.some(({ purpose }) => purpose === 'bots');
  const mine = (shadows.data?.items || []).filter(({ strategyId }) => Number(strategyId) === Number(strategy.id));
  const activeShadows = shadows.data?.activeCount ?? activeShadowCount(mine);
  // La sombra de la que sale el paso a real: la más reciente de esta versión, activo y temporalidad.
  const source = version ? mine.filter((item) => item.version?.id === version.id && item.asset === asset && item.timeframe === timeframe).sort((a, b) => b.id - a.id)[0] || null : null;
  const pending = (requests.data?.items || []).filter((item) => Number(item.strategyId) === Number(strategy.id) && item.status === 'pending');
  const shadowGates = (gates.data?.gates || []).filter(({ id }) => id !== 'account');

  const refresh = () => { gates.retry(); shadows.retry(); requests.retry(); allBots.retry(); };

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

  const startShadow = async (payload) => {
    const created = await labApi.startShadow(payload);
    setSheet(null);
    addNotification('success', `Sombra #${created.id} iniciada: sigue ${created.asset} ${created.timeframe} con dinero simulado`);
    refresh();
  };
  const stopShadow = async (shadow) => {
    const ok = await confirm({
      title: `Detener la sombra #${shadow.id}`,
      message: 'Deja de seguir los precios. Lo que hizo se conserva, pero no seguirá sumando días ni operaciones para pasar a real.',
      confirmLabel: 'Detener', variant: 'info',
    });
    if (!ok) return;
    setStoppingId(shadow.id);
    try {
      await labApi.stopShadow(shadow.id);
      shadows.retry();
      gates.retry();
    } catch (error) {
      addNotification('error', `No se ha podido detener la sombra #${shadow.id}: ${describeLabError(error)}`);
    } finally {
      setStoppingId(null);
    }
  };
  const archiveShadow = async (shadow) => {
    const ok = await confirm({
      title: `Archivar la sombra #${shadow.id}`,
      message: 'Deja de verse aquí. Lo que probó sigue contando para pasar a real y no se borra nada.',
      confirmLabel: 'Archivar', variant: 'info',
    });
    if (!ok) return;
    setStoppingId(shadow.id);
    try {
      await labApi.archiveShadow(shadow.id);
      shadows.retry();
      gates.retry();
    } catch (error) {
      addNotification('error', `No se ha podido archivar la sombra #${shadow.id}: ${describeLabError(error)}`);
    } finally {
      setStoppingId(null);
    }
  };
  const approved = (bot) => {
    setSheet(null);
    addNotification('success', `Bot real #${bot.id} creado en borrador: actívalo desde Bots cuando quieras`);
    refresh();
  };
  const rejected = () => {
    setSheet(null);
    addNotification('success', 'Solicitud rechazada');
    requests.retry();
  };
  const shadowOf = (request) => mine.find(({ id }) => id === request.shadowId) || null;
  const liveReason = !version ? null
    : parityOff ? PARITY_OFF_REASON
      : !source ? `Inicia antes una sombra de la v${version.number} en ${asset} ${timeframe}: el paso a real sale de ella.`
        : null;
  const shadowReason = maxShadows != null && activeShadows >= maxShadows ? `Ya tienes ${maxShadows} ${maxShadows === 1 ? 'sombra' : 'sombras'} en uso: detén una para iniciar otra.` : null;

  return (
    <div className={styles.grid}>
      <section className={ui.card} aria-label="Pasar a real">
        <div className={ui.stack}>
          <h2 className={ui.cardTitle}>Pasar a real</h2>
          {versions.error && <LoadError what="No se han podido cargar las versiones" error={versions.error} onRetry={versions.retry} />}
          {versions.data && !version && <p>Guarda antes una versión: los bots trabajan siempre con una versión fija. <Link to={strategyPath(strategy.id)}>Ir al código</Link></p>}
          {version && (
            <>
              <div className={ui.fields}>
                <Field label="Versión">
                  <select value={version.id} onChange={(event) => setParam('version', event.target.value)}>
                    {list.map(({ id, number, changeNote }) => <option key={id} value={id}>v{number}{changeNote ? ` · ${changeNote.slice(0, 60)}` : ''}</option>)}
                  </select>
                </Field>
                <Field label="Activo" hint={`Velas de ${timeframe}`}>
                  {assets.length > 1
                    ? <select value={asset} onChange={(event) => setParam('activo', event.target.value)}>{assets.map((item) => <option key={item} value={item}>{item}</option>)}</select>
                    : <input value={asset} readOnly />}
                </Field>
              </div>
              {version.createdByApp && (
                <p className={ui.muted}>
                  <ByApp verb="Guardada" name={version.createdByApp} />. <Link to={strategyPath(strategy.id, 'versiones', { version: version.id })}>Ver sus cambios</Link>
                </p>
              )}
              <p className={ui.muted}>Con dinero real solo opera lo que se ha probado: la prueba con precios pasados y la sombra tienen que ser de esta versión, en {asset} y con velas de {timeframe}. La cuenta se elige al aprobar.</p>
              {gates.isLoading && <SkeletonCardList count={1} height={90} />}
              {gates.error && <LoadError what="No se han podido comprobar los requisitos" error={gates.error} onRetry={gates.retry} />}
              {gates.data && <GateList gates={shadowGates} asset={asset} />}
              {parityOff && (
                <Notice tone="warn">
                  <strong>La ejecución nueva de los bots está apagada en este servidor.</strong> Por ahora no se puede pasar a real ni aprobar solicitudes: los bots reales que salen de una sombra la necesitan. Las sombras siguen funcionando.
                </Notice>
              )}
              {/* El de la cuenta se comprueba al aprobar, con la elegida; aquí solo si no hay ninguna posible. */}
              {!hasBotsAccount && (
                <Notice tone="warn">
                  Para pasar a real hace falta una cuenta marcada «Bots», y no tienes ninguna. Márcala en <Link to="/config?section=accounts">Cuentas</Link>: sin coberturas ni posiciones abiertas.
                </Notice>
              )}
              <ul className={styles.facts}>
                <DecisionFact strategyId={strategy.id} version={version} decisions={decisions} />
              </ul>
              <HistoryNotice strategyId={strategy.id} version={version} experiments={experiments} />
              {pending.map((request) => (
                <Notice key={request.id} tone="warn" actions={(
                  <>
                    <button type="button" className="btn btn-primary" onClick={() => setSheet({ kind: 'live', request })} disabled={parityOff || !shadowOf(request) || !list.some(({ id }) => id === request.versionId)}>Revisar y aprobar</button>
                    <button type="button" className="btn btn-secondary" onClick={() => setSheet({ kind: 'reject', request })}>Rechazar</button>
                  </>
                )}>
                  <strong>{request.createdByGrantId ? 'Una aplicación conectada pide' : 'Pendiente:'} pasar a real la sombra #{request.shadowId}</strong>
                  {' '}({request.asset} {request.timeframe}). Solo tú puedes aprobarla, con tu sesión.
                  {request.note ? <> Nota: «{request.note}».</> : null}
                </Notice>
              ))}
              <div className={ui.actions}>
                <ReasonedAction className="btn-primary" reason={liveReason} onClick={() => setSheet({ kind: 'live' })}>Pasar a real…</ReasonedAction>
                <ReasonedAction className="btn-secondary" reason={shadowReason} onClick={() => setSheet({ kind: 'shadow' })}>Iniciar sombra</ReasonedAction>
              </div>
              <p className={ui.muted}>
                Otra forma: <button type="button" className={styles.link} onClick={load}>Cargar la v{version.number} en una cuenta</button> desde Bots. También pide los requisitos o un motivo para saltártelos.
              </p>
            </>
          )}
        </div>
      </section>

      <div className={ui.stack}>
        <section className={ui.card} aria-label="Bots reales de esta estrategia">
          <div className={ui.stack}>
            <div className={ui.spread}><h2 className={ui.cardTitle}>Bots reales</h2><span className={ui.muted}>Dinero real</span></div>
            {allBots.isLoading && <SkeletonCardList count={1} height={120} />}
            {allBots.error && <LoadError what="No se han podido cargar los bots" error={allBots.error} onRetry={allBots.retry} />}
            {allBots.data && !bots.length && <p className={ui.muted}>Ningún bot real la usa todavía.</p>}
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
        <section className={ui.card} aria-label="Sombras de esta estrategia">
          <div className={ui.stack}>
            <div className={ui.spread}>
              <h2 className={ui.cardTitle}>En sombra</h2>
              <span className={ui.muted}>{shadows.data ? `${activeShadows}${maxShadows != null ? ` de ${maxShadows}` : ''} en uso · ` : ''}dinero simulado</span>
            </div>
            {shadows.isLoading && <SkeletonCardList count={1} height={120} />}
            {shadows.error && <LoadError what="No se han podido cargar las sombras" error={shadows.error} onRetry={shadows.retry} />}
            {shadows.data && !mine.length && <p className={ui.muted}>Ninguna sombra de esta estrategia. Una sombra sigue los precios en vivo con dinero simulado: así se ve cómo opera antes de arriesgar nada.</p>}
            {mine.map((shadow) => (
              <ShadowCard key={shadow.id} shadow={shadow} onStop={stopShadow} onArchive={archiveShadow} isBusy={stoppingId === shadow.id} />
            ))}
          </div>
        </section>
      </div>

      {sheet?.kind === 'shadow' && version && (
        <StartShadowSheet version={version} asset={asset} timeframe={timeframe} onSubmit={startShadow} onClose={() => setSheet(null)} />
      )}
      {sheet?.kind === 'live' && (() => {
        const request = sheet.request || null;
        const shadow = request ? shadowOf(request) : source;
        const target = request ? list.find(({ id }) => id === request.versionId) : version;
        if (!shadow || !target) return null;
        return (
          <LiveRequestSheet
            version={target} asset={request?.asset ?? asset} timeframe={request?.timeframe ?? timeframe} shadow={shadow} request={request}
            accounts={accounts} onClose={() => setSheet(null)} onDone={approved}
          />
        );
      })()}
      {sheet?.kind === 'reject' && <RejectRequestSheet request={sheet.request} onClose={() => setSheet(null)} onDone={rejected} />}
      <ConfirmDialog {...dialog} />
    </div>
  );
}

/** Si alguna prueba de esta versión avisó de que en vivo, con menos velas, decidiría otra cosa. */
function HistoryNotice({ strategyId, version, experiments }) {
  const found = (experiments?.items ?? [])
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

function Fact({ isOk, title, children }) {
  return (
    <li>
      <span className={isOk ? styles.ok : styles.todo} aria-hidden="true">{isOk ? '✓' : '!'}</span>
      <div><strong>{title}</strong><p className={ui.muted}>{children}</p></div>
    </li>
  );
}

const DECISION_TITLES = {
  continuar: ['Decidiste seguir con ella', 'Una aplicación propuso seguir con ella'],
  descartar: ['La descartaste', 'Una aplicación la descartó'],
  real: ['La pasaste a real', 'Una aplicación anotó pasarla a real'],
  excepcion: ['La pasaste a real con excepción', 'Una aplicación anotó una excepción'],
};

function DecisionFact({ strategyId, version, decisions }) {
  const last = decisions.items.find(({ versionId }) => versionId === version.id);
  if (!last) {
    const text = decisions.error ? 'No se han podido cargar.' : decisions.isLoading ? 'Cargando…' : decisions.nextCursor ? 'Ninguna entre las más recientes.' : 'No hay ninguna anotada.';
    return <Fact title="Decisión"><>{text} {decisions.isLoaded && <Link to={strategyPath(strategyId, 'versiones', { version: version.id })}>Ir a la v{version.number}</Link>}</></Fact>;
  }
  const [own, byApp] = DECISION_TITLES[last.decision] ?? [`Decisión: ${last.decision}`, `Una aplicación anotó: ${last.decision}`];
  if (last.createdByApp) {
    // De una aplicación: es su propuesta, no tu visto bueno.
    return <Fact title={byApp}><ByApp verb="Anotada" name={last.createdByApp} />: {last.reason}</Fact>;
  }
  // Con excepción no es un requisito cumplido: lleva la marca de aviso, no la ✓.
  return <Fact isOk={['continuar', 'real'].includes(last.decision)} title={own}>{last.reason}</Fact>;
}
