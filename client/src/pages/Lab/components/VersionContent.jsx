import { useCallback, useState } from 'react';
import { CodeEditor } from '../../../components/shared/CodeEditor';
import { useRequest } from '../../../hooks/useRequest';
import { strategiesApi } from '../../../services/api';
import { stringifyJson } from '../../../utils/json';
import ui from '../Lab.module.css';
import { Field } from './Field';
import { LoadError } from './LoadError';
import { VersionDiff } from './VersionDiff';

/** Qué cambia respecto a otra: de salida, la versión de la que parte. */
export function VersionChanges({ version, versions }) {
  const others = versions.filter(({ id }) => id !== version.id);
  const parent = others.find(({ id }) => id === version.parentVersionId);
  const base = parent || others.find(({ number }) => number < version.number) || others[0];
  const [baseId, setBaseId] = useState(base?.id);
  if (!base) return <p className={ui.muted}>Es la única versión: aún no hay otra con la que comparar.</p>;
  return (
    <div className={ui.stack}>
      <Field label="Comparar con">
        <select value={baseId} onChange={(event) => setBaseId(Number(event.target.value))}>
          {others.map(({ id, number, changeNote }) => <option key={id} value={id}>v{number}{id === parent?.id ? ' (de la que parte)' : changeNote ? ` · ${changeNote.slice(0, 60)}` : ''}</option>)}
        </select>
      </Field>
      <Comparison fromId={baseId} toId={version.id} />
    </div>
  );
}

function Comparison({ fromId, toId }) {
  const { data, error, isLoading, retry } = useRequest(useCallback(() => strategiesApi.diffVersions(fromId, toId), [fromId, toId]));
  if (isLoading) return <p className={ui.muted} role="status">Comparando…</p>;
  if (error) return <LoadError what="No se han podido comparar" error={error} onRetry={retry} />;
  return <VersionDiff diff={data} />;
}

export function VersionCode({ versionId }) {
  const { data, error, isLoading, retry } = useRequest(useCallback(() => strategiesApi.getVersion(versionId), [versionId]));
  if (isLoading) return <p className={ui.muted} role="status">Cargando el código…</p>;
  if (error) return <LoadError what="No se ha podido cargar el código" error={error} onRetry={retry} />;
  return (
    <div className={ui.stack}>
      <CodeEditor readOnly label="Código de la versión" value={data.scriptSource} minHeight="120px" maxHeight="480px" />
      <h3 className={ui.cardTitle}>Parámetros</h3>
      <CodeEditor readOnly label="Parámetros de la versión" value={stringifyJson(data.params)} minHeight="60px" maxHeight="240px" />
      {data.indicators.length > 0 && <h3 className={ui.cardTitle}>Indicadores propios</h3>}
      {data.indicators.map((item) => <IndicatorCode key={item.slug} {...item} />)}
    </div>
  );
}

function IndicatorCode({ slug, scriptSource }) {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <details className={ui.details} onToggle={(event) => setIsOpen(event.currentTarget.open)}>
      <summary>@{slug}</summary>
      {isOpen && <CodeEditor readOnly label={`Código de @${slug}`} value={scriptSource} minHeight="80px" maxHeight="360px" />}
    </details>
  );
}
