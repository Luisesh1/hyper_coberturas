import { useCallback, useMemo, useState } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { ConfirmDialog } from '../../../components/shared/ConfirmDialog';
import { Skeleton } from '../../../components/shared/Skeleton';
import { useTradingContext } from '../../../context/TradingContext';
import { useConfirmAction } from '../../../hooks/useConfirmAction';
import { useLeaveGuard } from '../../../hooks/useLeaveGuard';
import { useRequest } from '../../../hooks/useRequest';
import { botsApi, indicatorsApi, strategiesApi } from '../../../services/api';
import { DRAFT, NewExperimentDialog } from '../components/NewExperimentDialog';
import { LoadError } from '../components/LoadError';
import { SaveVersionDialog } from '../components/SaveVersionDialog';
import { StrategyHeader } from '../components/StrategyHeader';
import { useBaseVersion } from '../hooks/useBaseVersion';
import { useDecisions } from '../hooks/useDecisions';
import { useExperiments } from '../hooks/useExperiments';
import { useStrategyActions } from '../hooks/useStrategyActions';
import { useStrategyDraft } from '../hooks/useStrategyDraft';
import { useTrial } from '../hooks/useTrial';
import { useTrialRuns } from '../hooks/useTrialRuns';
import { archiveReason } from '../lib/botUse';
import { LAB, isInsideStrategy, isView, strategyPath } from '../labRoutes';
import ui from '../Lab.module.css';
import { CodeView } from './CodeView';
import { DeployView } from './DeployView';
import { ExperimentsView } from './ExperimentsView';
import { VersionsView } from './VersionsView';

const loadIndicators = () => indicatorsApi.list();

/** Carga la estrategia de la dirección. Con otra, todo lo de dentro empieza de nuevo. */
export default function StrategyView() {
  const { strategyId, view } = useParams();
  const id = Number(strategyId);
  if (!Number.isInteger(id) || id <= 0) return <Navigate to={LAB} replace />;
  if (!isView(view)) return <Navigate to={strategyPath(id)} replace />;
  return <Loader key={id} strategyId={id} view={view} />;
}

function Loader({ strategyId, view }) {
  const strategy = useRequest(useCallback(() => strategiesApi.getById(strategyId), [strategyId]));
  if (strategy.data) return <Workspace strategy={strategy.data} view={view} onSaved={strategy.setData} />;
  return (
    <div className={ui.page}>
      {strategy.isLoading ? <Skeleton variant="card" height={420} /> : (
        <>
          <LoadError
            what="No se ha podido abrir la estrategia"
            error={Number(strategy.error.status) === 404 ? { message: 'ya no existe o está archivada.' } : strategy.error}
            onRetry={strategy.retry}
          />
          <p><Link className="btn btn-secondary" to={LAB}>Volver a las estrategias</Link></p>
        </>
      )}
    </div>
  );
}

/** Lo que comparten las cuatro vistas: cambiar de una a otra no pierde el borrador ni la cola. */
function Workspace({ strategy, view, onSaved }) {
  const navigate = useNavigate();
  const { addNotification } = useTradingContext();
  const { dialog, confirm } = useConfirmAction();
  const versions = useRequest(useCallback(() => strategiesApi.listVersions(strategy.id), [strategy.id]));
  const allBots = useRequest(useCallback(() => botsApi.list(), []));
  const indicators = useRequest(loadIndicators);
  const experiments = useExperiments(strategy.id);
  const decisions = useDecisions(strategy.id);
  const draft = useStrategyDraft({ strategy, onSaved, addNotification });
  const savedTrials = useTrialRuns(strategy.id);
  const trial = useTrial(draft.form, savedTrials.add);
  const base = useBaseVersion({ strategyId: strategy.id, versions: versions.data, form: draft.form, indicators: indicators.data });
  const guard = useLeaveGuard({
    when: draft.isDirty, isInside: isInsideStrategy(strategy.id),
    message: `Si sales, perderás lo que has cambiado en «${strategy.name}».`,
    onLeave: draft.copy.forget,
  });
  const actions = useStrategyActions({ strategy, draft, base, versions, experiments, allowLeave: guard.allow, addNotification });
  const [isSavingVersion, setIsSavingVersion] = useState(false);
  const [note, setNote] = useState('');
  const [newSource, setNewSource] = useState(null); // abre «Nueva prueba» con esa versión, o con el borrador

  const bots = useMemo(() => (allBots.data || []).filter(({ strategyId }) => Number(strategyId) === Number(strategy.id)), [allBots.data, strategy.id]);
  const askVersion = () => {
    if (draft.validate()) setIsSavingVersion(true);
    else navigate(strategyPath(strategy.id)); // allí se ve qué falta
  };
  const tryDraft = () => {
    if (!draft.validate()) navigate(strategyPath(strategy.id));
    else setNewSource(base.state === 'same' ? base.version.id : DRAFT);
  };
  const archive = async () => {
    const ok = await confirm({
      title: 'Archivar estrategia',
      message: `«${strategy.name}» dejará de aparecer en la lista y no podrás asignarla a un bot. Sus versiones y sus pruebas se conservan, pero por ahora no se puede recuperar desde la app.`,
      confirmLabel: 'Archivar',
    });
    if (!ok) return;
    try { await actions.archive(); } catch (error) { addNotification('error', `No se ha podido archivar «${strategy.name}»: ${error.message}`); }
  };
  /** Pone una versión en el editor para seguir desde ella. */
  const editFrom = async (version) => {
    // Sin saber si ya está en una versión, también se pregunta.
    const isKept = !draft.isDirty && base.state === 'same';
    if (!isKept && !(await confirm({
      title: `Editar a partir de la v${version.number}`,
      message: `${draft.isDirty || base.state === 'changed' ? 'El borrador que tienes ahora no está guardado como versión y se sustituirá.' : 'No se ha podido comprobar si el borrador que tienes ahora está guardado como versión, y se sustituirá.'} Si lo quieres conservar, cancela y guárdalo antes como versión.`,
      confirmLabel: 'Sustituir el borrador',
    }))) return;
    try {
      draft.loadVersion(await strategiesApi.getVersion(version.id));
      base.setBase(version.id);
      navigate(strategyPath(strategy.id));
    } catch (error) {
      addNotification('error', `No se ha podido abrir la v${version.number}: ${error.message}`);
    }
  };

  const shared = { strategy, versions, bots, experiments, decisions, onNewExperiment: setNewSource, onTryDraft: tryDraft };
  const count = experiments.items.length;
  return (
    <div className={ui.page}>
      <StrategyHeader
        strategy={strategy} view={view}
        counts={{ versiones: versions.data?.length, experimentos: count ? `${count}${experiments.nextCursor ? '+' : ''}` : null, despliegue: bots.length }}
        menu={[{ label: 'Archivar estrategia', onClick: archive, reason: allBots.data ? archiveReason(bots) : 'Falta saber si algún bot la usa.' }]}
      />
      {view === 'codigo' && <CodeView strategy={strategy} draft={draft} trial={trial} savedTrials={savedTrials} base={base} indicators={indicators.data || []} bots={bots} onSaveVersion={askVersion} onTry={tryDraft} />}
      {view === 'versiones' && <VersionsView {...shared} onSaveVersion={askVersion} onEdit={editFrom} />}
      {view === 'experimentos' && <ExperimentsView {...shared} onRelaunch={actions.relaunch} />}
      {view === 'despliegue' && <DeployView {...shared} allBots={allBots} />}

      {isSavingVersion && (
        <SaveVersionDialog
          strategyName={draft.form.name} isDirty={draft.isDirty} note={note} onNoteChange={setNote}
          onSubmit={async () => { await actions.saveVersion(note.trim()); setNote(''); setIsSavingVersion(false); }}
          onClose={() => setIsSavingVersion(false)}
        />
      )}
      {newSource !== null && (
        <NewExperimentDialog
          strategy={strategy} versions={versions.data || []} source={newSource} canUseDraft={base.state !== 'same'}
          onLaunch={async (request) => { await actions.launch(request); setNewSource(null); }}
          onClose={() => setNewSource(null)}
        />
      )}
      <ConfirmDialog {...(guard.dialog.open ? guard.dialog : dialog)} />
    </div>
  );
}
