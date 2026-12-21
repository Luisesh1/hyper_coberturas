import { useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { LAB, VIEWS, strategyPath } from '../labRoutes';
import ui from '../Lab.module.css';
import { ActionsMenu } from './ActionsMenu';
import { ByApp } from './ByApp';
import styles from './StrategyHeader.module.css';

/** Nombre de la estrategia y sus cuatro vistas. `counts`: cuántas hay en cada una, si se sabe. */
export function StrategyHeader({ strategy, view, counts = {}, menu = [] }) {
  const tabs = useRef(null);
  // Con la letra ampliada pueden no caber las cuatro: la que se mira tiene que quedar a la vista.
  useEffect(() => {
    const list = tabs.current;
    const current = list.querySelector('[aria-current]');
    if (current) list.scrollLeft = current.offsetLeft - (list.clientWidth - current.offsetWidth) / 2;
  }, [view]);
  return (
    <>
      <header className={styles.header}>
        <Link to={LAB} className={styles.back} aria-label="Volver a las estrategias"><span aria-hidden="true">‹</span><span className={styles.backText}>Estrategias</span></Link>
        <h1>{strategy.name}</h1>
        <span className={`${ui.muted} ${styles.market}`}>{(strategy.assetUniverse || []).join(', ')} · {strategy.timeframe}</span>
        {menu.length > 0 && <ActionsMenu items={menu} />}
      </header>
      {strategy.createdByApp && (
        <p className={`${ui.muted} ${styles.origin}`} data-testid="strategy-origin">
          <ByApp verb="Creada" name={strategy.createdByApp} />. Revisa su código antes de llevarla a una cuenta.
        </p>
      )}
      <nav ref={tabs} className={styles.tabs} aria-label={`Vistas de ${strategy.name}`}>
        {VIEWS.map(({ id, label }) => (
          <Link key={id} to={strategyPath(strategy.id, id)} aria-current={id === view ? 'page' : undefined}>
            {label}{counts[id] ? <span className={styles.count}>{counts[id]}</span> : null}
          </Link>
        ))}
      </nav>
    </>
  );
}
