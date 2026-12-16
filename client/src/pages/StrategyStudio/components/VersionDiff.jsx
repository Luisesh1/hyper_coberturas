import { useMemo, useState } from 'react';
import { formatNumber } from '../../../utils/formatters';
import styles from './VersionDiff.module.css';

const CONTEXT = 2; // líneas iguales a cada lado de un cambio
const STEP = 200; // líneas de un tramo que se dibujan cada vez
const MAX_ROWS = 400; // y de toda la comparación
const MAX_CHARS = 500;

const MARKS = { added: { sign: '+', word: 'Añadida: ' }, removed: { sign: '−', word: 'Quitada: ' } };
const count = (value, one, many) => `${formatNumber(value, 0)} ${value === 1 ? one : many}`;

/** Tramos seguidos del mismo tipo. Una entrada puede traer un texto entero: se reparte en líneas. */
function groupLines(entries) {
  const groups = [];
  for (const { type, line } of entries) {
    let group = groups.at(-1);
    if (group?.type !== type) groups.push(group = { type, lines: [] });
    for (const text of line.split('\n')) group.lines.push(text);
  }
  return groups;
}

/** Filas que se dibujan: las de cada tramo, sin las plegadas, y como mucho `limit`. */
function visibleRows(groups, opened, limit) {
  const rows = [];
  for (let g = 0; g < groups.length; g += 1) {
    if (rows.length >= limit) return { rows, hasMore: true };
    const { type, lines } = groups[g];
    const isSame = type === 'same';
    const tail = isSame && g < groups.length - 1 ? CONTEXT : 0;
    const head = (isSame ? (g > 0 ? CONTEXT : 0) : STEP) + (opened[g] || 0);
    const hidden = lines.length - head - tail;
    const push = (from, to) => { for (let i = from; i < to; i += 1) rows.push({ key: `${g}:${i}`, type, text: lines[i] }); };
    if (hidden <= 1) {
      push(0, lines.length);
    } else {
      push(0, head);
      rows.push({ key: `${g}:gap`, group: g, hidden, isSame });
      push(lines.length - tail, lines.length);
    }
  }
  return { rows, hasMore: false };
}

function Line({ type, text }) {
  const mark = MARKS[type];
  const rest = text.length - MAX_CHARS;
  return (
    <div data-line className={`${styles.line} ${styles[type]}`}>
      {mark && <><span className={styles.sign} aria-hidden="true">{mark.sign}</span><span className={styles.srOnly}>{mark.word}</span></>}
      {rest > 0 ? <>{text.slice(0, MAX_CHARS)}<em className={styles.cut}>… {formatNumber(rest, 0)} caracteres más</em></> : text}
    </div>
  );
}

function CodeDiff({ entries, label }) {
  const groups = useMemo(() => groupLines(entries), [entries]);
  const [opened, setOpened] = useState({});
  const [limit, setLimit] = useState(MAX_ROWS);
  const { rows, hasMore } = visibleRows(groups, opened, limit);
  const total = (type) => groups.reduce((sum, group) => sum + (group.type === type ? group.lines.length : 0), 0);
  const added = total('added');
  const removed = total('removed');
  const summary = [
    added && count(added, 'línea nueva', 'líneas nuevas'),
    removed && (added ? count(removed, 'quitada', 'quitadas') : count(removed, 'línea quitada', 'líneas quitadas')),
  ].filter(Boolean).join(', ');

  const openGap = (group) => {
    setOpened((prev) => ({ ...prev, [group]: (prev[group] || 0) + STEP }));
    setLimit((prev) => prev + STEP);
  };

  return (
    <>
      <p className={styles.summary}>{summary}</p>
      {entries.some(({ line }) => line.includes('\n')) && (
        <p className={styles.summary}>El código es demasiado largo para compararlo línea a línea: se enseña entero el anterior y el nuevo.</p>
      )}
      <div className={styles.code} role="region" aria-label={label} tabIndex={0}>
        {rows.map((row) => (row.hidden ? (
          <button key={row.key} type="button" className={styles.gap} onClick={() => openGap(row.group)}>
            {row.isSame
              ? `${count(row.hidden, 'línea igual', 'líneas iguales')} · Mostrar`
              : `Mostrar ${Math.min(STEP, row.hidden)} líneas más (quedan ${formatNumber(row.hidden, 0)})`}
          </button>
        ) : <Line key={row.key} type={row.type} text={row.text} />))}
        {hasMore && <button type="button" className={styles.gap} onClick={() => setLimit((prev) => prev + MAX_ROWS)}>Mostrar más cambios</button>}
      </div>
    </>
  );
}

const CHANGE = { added: 'nuevo', removed: 'quitado', changed: 'con cambios' };

function show(value) {
  const text = JSON.stringify(value) ?? 'sin valor';
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

function describeParam({ type, before, after }) {
  if (type === 'added') return `Nuevo: ${show(after)}`;
  return type === 'removed' ? `Quitado (era ${show(before)})` : `Antes ${show(before)}, ahora ${show(after)}`;
}

function IndicatorDiff({ indicator, defaultOpen }) {
  const [isOpen, setIsOpen] = useState(defaultOpen);
  return (
    <details open={isOpen} onToggle={(e) => setIsOpen(e.currentTarget.open)}>
      <summary className={styles.indicator}><h4>@{indicator.slug}</h4> {CHANGE[indicator.type]}</summary>
      {isOpen && indicator.source.length > 0 && <CodeDiff entries={indicator.source} label={`Cambios en @${indicator.slug}`} />}
    </details>
  );
}

/** Lo que devuelve `strategiesApi.diffVersions`. Solo dibuja una parte de los textos enormes. */
export function VersionDiff({ diff }) {
  const { source, params, indicators } = diff;
  if (!source.length && !params.length && !indicators.length) return <p className={styles.summary}>Las dos versiones son iguales.</p>;
  return (
    <div className={styles.diff}>
      {source.length > 0 ? <CodeDiff entries={source} label="Cambios en el código" /> : <p className={styles.summary}>El código no cambia.</p>}
      {params.length > 0 && (
        <section>
          <h3 className={styles.heading}>Parámetros</h3>
          <ul className={styles.params}>
            {params.map((param) => <li key={param.key}><code>{param.key}</code><span>{describeParam(param)}</span></li>)}
          </ul>
        </section>
      )}
      {indicators.length > 0 && (
        <section>
          <h3 className={styles.heading}>Indicadores</h3>
          {indicators.map((indicator, i) => <IndicatorDiff key={indicator.slug} indicator={indicator} defaultOpen={i < 3} />)}
        </section>
      )}
    </div>
  );
}
