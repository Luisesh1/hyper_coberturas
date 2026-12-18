import { useEffect, useMemo, useRef } from 'react';
import { ROW_HEIGHT, laneX, layoutTree, linePath, rowY, treeWidth } from '../lib/versionTree';
import { formatShortDay } from '../lib/labFormat';
import { Tag } from './Tag';
import styles from './VersionTree.module.css';

const COLORS = ['var(--uni-cyan)', 'var(--uni-amber)', 'var(--uni-violet)', 'var(--uni-blue)', 'var(--uni-green)', 'var(--uni-orange)'];

/** Las versiones y de cuál parte cada una. `tagsOf(version)`: `[{ tone, text }]`. Se coloca en la seleccionada. */
export function VersionTree({ versions, selectedId, tagsOf, onSelect }) {
  const ref = useRef(null);
  const { nodes, lanes } = useMemo(() => layoutTree(versions), [versions]);
  const row = nodes.find(({ id }) => id === selectedId)?.row ?? 0;
  useEffect(() => {
    const box = ref.current;
    const top = row * ROW_HEIGHT;
    const isVisible = top >= box.scrollTop && top + ROW_HEIGHT <= box.scrollTop + box.clientHeight;
    if (!isVisible || !box.dataset.placed) box.scrollTop = top - (box.clientHeight - ROW_HEIGHT) / 2;
    box.dataset.placed = 'yes';
  }, [row]);
  const numberOf = (id) => versions.find((version) => version.id === id)?.number;

  return (
    <div ref={ref} className={styles.tree} data-testid="version-tree">
      <div className={styles.inner}>
        <svg width={treeWidth(lanes)} height={versions.length * ROW_HEIGHT} aria-hidden="true">
          {nodes.filter(({ parentRow }) => parentRow !== null).map((node) => <path key={node.id} d={linePath(node)} style={{ stroke: COLORS[node.lane] }} />)}
          {nodes.map(({ id, lane, row: at }) => (
            <circle key={id} cx={laneX(lane)} cy={rowY(at)} r={id === selectedId ? 7 : 5} style={{ stroke: COLORS[lane], fill: id === selectedId ? COLORS[lane] : 'var(--bg-card)' }} />
          ))}
        </svg>
        <ul aria-label="Versiones">
          {versions.map((version) => {
            const parent = numberOf(version.parentVersionId);
            return (
              <li key={version.id}>
                <button
                  type="button" className={styles.row} style={{ paddingLeft: treeWidth(lanes), height: ROW_HEIGHT }}
                  aria-current={version.id === selectedId || undefined} onClick={() => onSelect(version.id)}
                >
                  <span className={styles.top}>
                    <strong>v{version.number}</strong>
                    {tagsOf(version).map(({ tone, text }) => <Tag key={text} tone={tone}>{text}</Tag>)}
                    <span className={styles.date}>{formatShortDay(version.createdAt)}</span>
                  </span>
                  <span className={styles.note}>{version.changeNote || 'Sin nota'}</span>
                  {parent && <span className={styles.hidden}>Parte de la v{parent}</span>}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
