import { useCallback, useEffect, useState } from 'react';
import { CodeEditor } from '../../../components/shared/CodeEditor';
import { EmptyState } from '../../../components/shared/EmptyState';
import { Notice } from '../../../components/shared/Notice';
import { SkeletonCardList } from '../../../components/shared/Skeleton';
import { strategiesApi } from '../../../services/api';
import { formatDate } from '../../../utils/formatters';
import { stringifyJson } from '../../../utils/json';
import { VersionDiff } from './VersionDiff';
import styles from './VersionsPanel.module.css';

const PAGE = 20;

/** Pide `load` al montar y cuando cambia. Solo cuenta la última petición. */
function useRequest(load) {
  const [state, setState] = useState({ load: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let isCurrent = true;
    setState({ load: null });
    load().then(
      (data) => { if (isCurrent) setState({ load, data }); },
      (err) => { if (isCurrent) setState({ load, error: err.message }); },
    );
    return () => { isCurrent = false; };
  }, [load, attempt]);
  const isLoading = state.load !== load;
  return { isLoading, data: isLoading ? null : state.data, error: isLoading ? null : state.error, retry: () => setAttempt((n) => n + 1) };
}

function LoadError({ what, request }) {
  return (
    <Notice tone="error" role="alert" actions={<button type="button" className="btn btn-secondary" onClick={request.retry}>Reintentar</button>}>
      {what}: {request.error}
    </Notice>
  );
}

function Comparison({ fromId, toId }) {
  const request = useRequest(useCallback(() => strategiesApi.diffVersions(fromId, toId), [fromId, toId]));
  if (request.isLoading) return <p className={styles.hint} role="status">Comparando…</p>;
  if (request.error) return <LoadError what="No se han podido comparar" request={request} />;
  return <VersionDiff diff={request.data} />;
}

function IndicatorCode({ slug, scriptSource }) {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <details onToggle={(e) => setIsOpen(e.currentTarget.open)}>
      <summary className={styles.summary}>@{slug}</summary>
      {isOpen && <CodeEditor readOnly label={`Código de @${slug}`} value={scriptSource} minHeight="80px" maxHeight="360px" />}
    </details>
  );
}

function VersionCode({ versionId }) {
  const request = useRequest(useCallback(() => strategiesApi.getVersion(versionId), [versionId]));
  if (request.isLoading) return <p className={styles.hint} role="status">Cargando el código…</p>;
  if (request.error) return <LoadError what="No se ha podido cargar el código" request={request} />;
  const { scriptSource, params, indicators } = request.data;
  return (
    <div className={styles.content}>
      <CodeEditor readOnly label="Código de la versión" value={scriptSource} minHeight="120px" maxHeight="480px" />
      <h3 className={styles.heading}>Parámetros</h3>
      <CodeEditor readOnly label="Parámetros de la versión" value={stringifyJson(params)} minHeight="60px" maxHeight="240px" />
      {indicators.length > 0 && <h3 className={styles.heading}>Indicadores propios</h3>}
      {indicators.map((item) => <IndicatorCode key={item.slug} {...item} />)}
    </div>
  );
}

function VersionDetail({ version, versions }) {
  const others = versions.filter(({ id }) => id !== version.id);
  // De salida, con la versión de la que parte; si no consta, con la anterior.
  const base = others.find(({ id }) => id === version.parentVersionId) || others.find(({ number }) => number < version.number) || others[0];
  const [view, setView] = useState(base ? 'diff' : 'code');
  const [baseId, setBaseId] = useState(base?.id);
  const tab = (id, label) => (
    <button type="button" className={styles.view} aria-pressed={view === id} onClick={() => setView(id)}>{label}</button>
  );
  return (
    <div className={styles.detail}>
      {base ? (
        <div className={styles.views} role="group" aria-label={`Qué ver de la v${version.number}`}>
          {tab('diff', 'Cambios')}
          {tab('code', 'Código')}
        </div>
      ) : <p className={styles.hint}>Es la única versión: aún no hay otra con la que comparar.</p>}
      {view === 'diff' ? (
        <>
          <label className={styles.compare}>
            <span>Comparar con</span>
            <select value={baseId} onChange={(e) => setBaseId(Number(e.target.value))}>
              {others.map((other) => <option key={other.id} value={other.id}>v{other.number}{other.changeNote ? ` · ${other.changeNote.slice(0, 60)}` : ''}</option>)}
            </select>
          </label>
          <Comparison fromId={baseId} toId={version.id} />
        </>
      ) : <VersionCode versionId={version.id} />}
    </div>
  );
}

function usedBy(version, bots) {
  const names = bots.filter((bot) => bot.version?.id === version.id).map((bot) => `#${bot.id}`);
  if (!names.length) return null;
  return names.length === 1 ? `La usa el bot ${names[0]}` : `La usan los bots ${names.join(', ')}`;
}

function VersionList({ strategyId, bots, onSaveVersion }) {
  const request = useRequest(useCallback(() => strategiesApi.listVersions(strategyId), [strategyId]));
  const [openId, setOpenId] = useState(null);
  const [shown, setShown] = useState(PAGE);
  if (request.isLoading) return <SkeletonCardList count={3} height={72} />;
  if (request.error) return <LoadError what="No se han podido cargar las versiones" request={request} />;
  const versions = request.data;
  if (!versions.length) {
    return (
      <EmptyState
        icon="v1"
        title="Aún no hay versiones"
        description="Una versión guarda el código, los parámetros y los indicadores tal como están ahora. Ya no cambia, y es lo que usan los bots."
        action="Guardar versión"
        onAction={onSaveVersion}
      />
    );
  }
  const numberOf = (id) => versions.find((version) => version.id === id)?.number;
  return (
    <>
      <div className={styles.header}>
        <p className={styles.hint}>Cada versión queda fija. Ábrela para ver qué cambió.</p>
        <button type="button" className={`btn btn-secondary ${styles.save}`} onClick={onSaveVersion}>Guardar versión</button>
      </div>
      <ul className={styles.list}>
        {versions.slice(0, shown).map((version) => {
          const isOpen = version.id === openId;
          const parent = numberOf(version.parentVersionId);
          const users = usedBy(version, bots);
          return (
            <li key={version.id} className={`${styles.item} ${isOpen ? styles.itemOpen : ''}`}>
              <button type="button" className={styles.toggle} aria-expanded={isOpen} onClick={() => setOpenId(isOpen ? null : version.id)}>
                <strong className={styles.number}>v{version.number}</strong>{' '}
                <span className={styles.info}>
                  <span className={version.changeNote ? styles.note : styles.hint}>{version.changeNote || 'Sin nota'}</span>
                  <span className={styles.hint}>{formatDate(version.createdAt)}{parent ? ` · parte de la v${parent}` : ''}</span>
                  {users && <span className={styles.users}>{users}</span>}
                </span>
                <span className={styles.chevron} aria-hidden="true">{isOpen ? '▴' : '▾'}</span>
              </button>
              {isOpen && <VersionDetail version={version} versions={versions} />}
            </li>
          );
        })}
      </ul>
      {versions.length > shown && (
        <button type="button" className={`btn btn-ghost ${styles.save}`} onClick={() => setShown((n) => n + PAGE)}>
          Mostrar más versiones (quedan {versions.length - shown})
        </button>
      )}
    </>
  );
}

/** Versiones de una estrategia. `bots`: los suyos. `refreshKey`: cambia para volver a pedirlas. */
export function VersionsPanel({ strategyId, bots, refreshKey = 0, onSaveVersion }) {
  return (
    <section className={styles.panel} aria-label="Versiones">
      {strategyId
        ? <VersionList key={`${strategyId}:${refreshKey}`} strategyId={strategyId} bots={bots} onSaveVersion={onSaveVersion} />
        : <EmptyState icon="v1" title="Elige o guarda una estrategia" description="Las versiones aparecen aquí cuando la estrategia está guardada." />}
    </section>
  );
}
