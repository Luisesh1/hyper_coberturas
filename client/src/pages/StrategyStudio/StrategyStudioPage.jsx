import { useCallback, useEffect, useState } from 'react';
import { botsApi, indicatorsApi, strategiesApi } from '../../services/api';
import { useTradingContext } from '../../context/TradingContext';
import { useConfirmAction } from '../../hooks/useConfirmAction';
import { ConfirmDialog } from '../../components/shared/ConfirmDialog';
import { useStrategyForm } from './hooks/useStrategyForm';
import { useIndicatorForm } from './hooks/useIndicatorForm';
import { StrategySidebar } from './components/StrategySidebar';
import { StrategyEditor } from './components/StrategyEditor';
import { IndicatorEditor } from './components/IndicatorEditor';
import { ResultsPanel } from './components/ResultsPanel';
import { SaveVersionDialog } from './components/SaveVersionDialog';
import { VersionsPanel } from './components/VersionsPanel';
import styles from './StrategyStudioPage.module.css';

const TABS = [['strategy', 'Código'], ['versions', 'Versiones'], ['indicator', 'Indicador']];

function archiveReason(bots) {
  const active = bots.filter((bot) => bot.status === 'active').map((bot) => `#${bot.id}`);
  if (!active.length) return null;
  return active.length === 1
    ? `La usa un bot activo (${active[0]}). Páusalo o detenlo antes de archivarla.`
    : `La usan bots activos (${active.join(', ')}). Páusalos o detenlos antes de archivarla.`;
}

function StrategyStudioPage() {
  const { addNotification } = useTradingContext();
  const [strategies, setStrategies] = useState([]);
  const [indicators, setIndicators] = useState([]);
  const [bots, setBots] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [activeTab, setActiveTab] = useState('strategy');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [isSavingVersion, setIsSavingVersion] = useState(false);
  const [note, setNote] = useState('');
  const [versionsKey, setVersionsKey] = useState(0);
  const [newCodeId, setNewCodeId] = useState(null); // estrategia con algo guardado que sus bots aún no usan
  const { dialog, confirm } = useConfirmAction();

  const loadData = useCallback(async () => {
    try {
      const [s, i, b] = await Promise.all([
        strategiesApi.list(),
        indicatorsApi.list(),
        botsApi.list().catch(() => []), // solo para los avisos: sin ellos se puede trabajar
      ]);
      setStrategies(s);
      setIndicators(i);
      setBots(b);
    } catch (err) {
      addNotification('error', `Error al cargar datos: ${err.message}`);
    } finally {
      setIsLoading(false);
    }
  }, [addNotification]);

  useEffect(() => { loadData(); }, [loadData]);

  const strategyForm = useStrategyForm({ strategies, onReload: loadData, addNotification });
  const indicatorForm = useIndicatorForm({ indicators, onReload: loadData, addNotification });
  const { form } = strategyForm;
  const ownBots = form.id ? bots.filter((bot) => Number(bot.strategyId) === Number(form.id)) : [];

  const openStrategy = async (show) => {
    if (strategyForm.isDirty) {
      const ok = await confirm({
        title: 'Hay cambios sin guardar',
        message: `Si sigues, perderás lo que has escrito en «${form.name || 'Nueva estrategia'}».`,
        confirmLabel: 'Descartar',
      });
      if (!ok) return;
    }
    show();
    setNote('');
    setNewCodeId(null);
    setActiveTab((tab) => (tab === 'indicator' ? 'strategy' : tab));
    setSidebarOpen(false);
  };
  const openIndicator = (indicator) => {
    indicatorForm.select(indicator);
    setActiveTab('indicator');
    setSidebarOpen(false);
  };

  const handleSave = async () => {
    const saved = await strategyForm.save();
    if (saved) setNewCodeId(saved.id);
  };

  const handleArchive = async () => {
    const ok = await confirm({
      title: 'Archivar estrategia',
      message: `«${form.name}» dejará de aparecer en la lista y no podrás asignarla a un bot. Sus versiones y su historial se conservan, pero por ahora no se puede recuperar desde la app.`,
      confirmLabel: 'Archivar',
    });
    if (ok) await strategyForm.archive();
  };

  const askVersion = () => {
    if (strategyForm.validate()) setIsSavingVersion(true);
    else setActiveTab('strategy'); // allí se ve qué falta
  };

  const saveVersion = async () => {
    let { id } = form;
    if (!id || strategyForm.isDirty) {
      ({ id } = await strategyForm.persist());
      setNewCodeId(id);
      loadData();
    }
    const versions = await strategiesApi.listVersions(id);
    const version = await strategiesApi.saveVersion(id, { parentVersionId: versions[0]?.id, changeNote: note.trim() || undefined });
    if (versions.some((item) => item.id === version.id)) {
      addNotification('info', `No se ha creado otra versión: este contenido ya estaba guardado como v${version.number}.`);
    } else {
      addNotification('success', `Versión guardada: v${version.number}`);
      setNewCodeId(id);
    }
    setIsSavingVersion(false);
    setNote('');
    setVersionsKey((key) => key + 1);
    await loadData();
  };

  const handleDeleteIndicator = async () => {
    const ok = await confirm({
      title: 'Eliminar indicador',
      message: `¿Eliminar «@${indicatorForm.form.slug}»? Esta acción no se puede deshacer.`,
      confirmLabel: 'Eliminar',
    });
    if (ok) await indicatorForm.remove();
  };

  return (
    <div className={styles.page}>
      <div className={styles.hero}>
        <div className={styles.heroLeft}>
          <button
            type="button"
            className={styles.sidebarToggle}
            aria-label={sidebarOpen ? 'Cerrar la lista' : 'Abrir la lista de estrategias'}
            aria-expanded={sidebarOpen}
            onClick={() => setSidebarOpen(!sidebarOpen)}
          >
            {sidebarOpen ? '✕' : '☰'}
          </button>
          <div>
            <span className={styles.eyebrow}>Estrategias</span>
            <h1 className={styles.title}>Estrategias e indicadores propios</h1>
          </div>
        </div>
      </div>

      <div className={styles.layout}>
        <div className={`${styles.sidebarWrap} ${sidebarOpen ? styles.sidebarWrapOpen : ''}`}>
          <StrategySidebar
            strategies={strategies}
            indicators={indicators}
            isLoading={isLoading}
            selectedStrategyId={strategyForm.selectedId}
            selectedIndicatorId={indicatorForm.selectedId}
            onSelectStrategy={(s) => openStrategy(() => strategyForm.select(s))}
            onNewStrategy={() => openStrategy(() => { strategyForm.select(null); setActiveTab('strategy'); })}
            onSelectTemplate={(tpl) => openStrategy(() => { strategyForm.selectTemplate(tpl); setActiveTab('strategy'); })}
            onSelectIndicator={openIndicator}
            onNewIndicator={() => openIndicator(null)}
            activeTab={activeTab}
          />
        </div>

        <div className={styles.main}>
          <div className={styles.editorTabs} role="group" aria-label="Qué ver">
            {TABS.map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={activeTab === id}
                className={`${styles.editorTab} ${activeTab === id ? styles.editorTabActive : ''}`}
                onClick={() => setActiveTab(id)}
              >
                {label}
              </button>
            ))}
          </div>

          {activeTab !== 'indicator' && (
            <div className={styles.statusStrip}>
              {form.id && <strong className={styles.current}>{form.name}</strong>}
              {strategyForm.isDirty && <span className={styles.statusBadge}>Sin guardar</span>}
              {strategyForm.lastValidationAt && <span className={styles.statusBadge}>Borrador validado</span>}
              {strategyForm.lastBacktestAt && <span className={styles.statusBadge}>Backtest con el borrador</span>}
              {!form.id && !strategyForm.isDirty && (
                <span className={styles.statusMuted}>
                  {isLoading ? 'Cargando estrategias…' : 'Elige una estrategia de la lista o crea una.'}
                </span>
              )}
            </div>
          )}

          {activeTab === 'strategy' && (
            <>
              <StrategyEditor
                form={form}
                errors={strategyForm.errors}
                saveError={strategyForm.saveError}
                showBotsNotice={newCodeId !== null && newCodeId === form.id && ownBots.length > 0}
                archiveReason={archiveReason(ownBots)}
                isSaving={strategyForm.isSaving}
                isArchiving={strategyForm.isArchiving}
                isValidating={strategyForm.isValidating}
                isBacktesting={strategyForm.isBacktesting}
                onUpdate={strategyForm.update}
                onSave={handleSave}
                onSaveVersion={askVersion}
                onArchive={handleArchive}
                onValidate={strategyForm.runValidation}
                onBacktest={strategyForm.runBacktest}
              />
              <ResultsPanel
                validationResult={strategyForm.validationResult}
                backtestResult={strategyForm.backtestResult}
                selectedStrategy={strategyForm.selected}
                draftStatus={{
                  isDirty: strategyForm.isDirty,
                  lastValidationAt: strategyForm.lastValidationAt,
                  lastBacktestAt: strategyForm.lastBacktestAt,
                }}
              />
            </>
          )}

          {activeTab === 'versions' && (
            <VersionsPanel strategyId={form.id} bots={ownBots} refreshKey={versionsKey} onSaveVersion={askVersion} />
          )}

          {activeTab === 'indicator' && (
            <IndicatorEditor
              form={indicatorForm.form}
              errors={indicatorForm.errors}
              isSaving={indicatorForm.isSaving}
              onUpdate={indicatorForm.update}
              onSave={indicatorForm.save}
              onDelete={handleDeleteIndicator}
            />
          )}
        </div>
      </div>

      {sidebarOpen && <div className={styles.overlay} onClick={() => setSidebarOpen(false)} />}
      {isSavingVersion && (
        <SaveVersionDialog
          strategyName={form.name}
          isDirty={strategyForm.isDirty}
          note={note}
          onNoteChange={setNote}
          onSubmit={saveVersion}
          onClose={() => setIsSavingVersion(false)}
        />
      )}
      <ConfirmDialog {...dialog} />
    </div>
  );
}

export default StrategyStudioPage;
