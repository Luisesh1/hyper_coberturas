import { useCallback, useEffect } from 'react';
import { ConfirmDialog } from '../../../components/shared/ConfirmDialog';
import { SkeletonCardList } from '../../../components/shared/Skeleton';
import { UnsavedOffer } from '../../../components/shared/UnsavedOffer';
import { BUILTIN_OVERLAYS } from '../../../components/Backtesting/backtesting-utils';
import { useTradingContext } from '../../../context/TradingContext';
import { useConfirmAction } from '../../../hooks/useConfirmAction';
import { sameId, useDetailParam } from '../../../hooks/useDetailParam';
import { useLeaveGuard } from '../../../hooks/useLeaveGuard';
import { useMediaQuery } from '../../../hooks/useMediaQuery';
import { useRequest } from '../../../hooks/useRequest';
import { indicatorsApi } from '../../../services/api';
import { IndicatorEditor } from '../components/IndicatorEditor';
import { LabHome } from '../components/LabHome';
import { LoadError } from '../components/LoadError';
import { useIndicatorForm } from '../hooks/useIndicatorForm';
import { LAB_INDICATORS } from '../labRoutes';
import ui from '../Lab.module.css';
import styles from './IndicatorsView.module.css';

const NEW = 'nuevo';
const loadIndicators = () => indicatorsApi.list();

/** Indicadores propios: se escriben aquí y los usan el código de las estrategias y las gráficas. */
export default function IndicatorsView() {
  const { addNotification } = useTradingContext();
  const isNarrow = useMediaQuery('(max-width: 1000px)');
  const route = useDetailParam('indicador', { push: isNarrow });
  const { data, error, isLoading, retry, setData } = useRequest(loadIndicators);
  const list = data || [];
  const { dialog, confirm } = useConfirmAction();
  const reload = useCallback(async () => { const next = await indicatorsApi.list(); setData(next); return next; }, [setData]);
  const editor = useIndicatorForm({ indicators: list, onReload: reload, addNotification });
  const { selectedId, select } = editor;
  const guard = useLeaveGuard({
    when: editor.isDirty, message: `Perderás lo que has escrito en «${editor.form.name || 'Nuevo indicador'}».`, onLeave: () => { editor.copy.forget(); select(null); },
    isInside: (next) => next.pathname === LAB_INDICATORS && new URLSearchParams(next.search).get('indicador') === route.value,
  });

  // Lo que se edita lo manda la dirección: recargar y «atrás» funcionan.
  useEffect(() => {
    if (!data || route.value === null) return;
    if (route.value === NEW) { if (selectedId !== null) select(null); return; }
    if (sameId(selectedId, route.value)) return;
    const indicator = data.find(({ id }) => sameId(id, route.value));
    if (indicator) select(indicator);
    else guard.allow(route.clear);
  }, [data, route.value, selectedId, select]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (options) => {
    const saved = await editor.save(options);
    if (saved) guard.allow(() => route.open(saved.id));
  };
  const remove = async () => {
    const ok = await confirm({ title: 'Eliminar indicador', message: `¿Eliminar «@${editor.form.slug}»? Esta acción no se puede deshacer.`, confirmLabel: 'Eliminar' });
    if (ok && await editor.remove()) guard.allow(route.close);
  };

  const isDetail = route.value !== null;
  const isOpening = isDetail && route.value !== NEW && !sameId(selectedId, route.value);
  return (
    <LabHome isDetail={isDetail} action={<button type="button" className="btn btn-primary" onClick={() => route.open(NEW)}>+ Nuevo indicador</button>}>
      {error && <LoadError what="No se han podido cargar los indicadores" error={error} onRetry={retry} />}
      <div className={styles.grid}>
        {(!isNarrow || !isDetail) && (
          <section className={`${ui.card} ${ui.stack}`} aria-label="Lista de indicadores">
            <h2 className={ui.cardTitle}>Tus indicadores</h2>
            {isLoading && <SkeletonCardList count={2} height={48} />}
            {data && !list.length && <p className={ui.muted}>Aún no tienes ninguno.</p>}
            <ul className={styles.list}>
              {list.map(({ id, name, slug }) => (
                <li key={id}><button type="button" aria-current={sameId(id, route.value) || undefined} onClick={() => route.open(id)}><strong>{name}</strong><span className={ui.muted}>@{slug}</span></button></li>
              ))}
            </ul>
            <p className={ui.muted}>Incluidos en la app, sin escribir nada: {BUILTIN_OVERLAYS.join(', ')}.</p>
          </section>
        )}
        {isDetail && (
          <div className={ui.stack}>
            {isNarrow && <button type="button" className={`btn btn-ghost ${styles.back}`} onClick={route.close}>‹ Indicadores</button>}
            {!isOpening && <UnsavedOffer copy={editor.copy} />}
            {isOpening ? <SkeletonCardList count={1} height={320} /> : (
              <IndicatorEditor
                key={selectedId ?? NEW} form={editor.form} errors={editor.errors} saveError={editor.saveError} isDirty={editor.isDirty} isSaving={editor.isSaving}
                onUpdate={editor.update} onSave={() => save()} onKeepMine={() => save({ overwrite: true })} onLoadSaved={editor.loadSaved} onDelete={remove}
              />
            )}
          </div>
        )}
      </div>
      <ConfirmDialog {...(guard.dialog.open ? guard.dialog : dialog)} />
    </LabHome>
  );
}
