import { NavLink } from 'react-router-dom';
import ui from '../Lab.module.css';
import { LAB, LAB_BOTS, LAB_INDICATORS } from '../labRoutes';
import styles from './LabHome.module.css';

const SECTIONS = [[LAB, 'Estrategias'], [LAB_BOTS, 'Bots'], [LAB_INDICATORS, 'Indicadores']];

/** Portada del Laboratorio. `stats`: `[{ label, value }]`; `action`: lo principal de esta sección. `isDetail`: hay una ficha abierta, y en el teléfono sustituye a la portada. */
export function LabHome({ stats = [], action, isDetail = false, children }) {
  return (
    <div className={`${ui.page} ${isDetail ? styles.detail : ''}`}>
      <div className={styles.hero}>
        <div>
          <h1>Laboratorio</h1>
          <p className={ui.muted}>Crea una estrategia, pruébala y ponla a operar.</p>
        </div>
        {stats.length > 0 && (
          <dl className={styles.stats}>
            {stats.map(({ label, value }) => <div key={label}><dd>{value}</dd><dt>{label}</dt></div>)}
          </dl>
        )}
      </div>
      <div className={`${ui.spread} ${styles.sections}`}>
        <nav className={ui.segment} aria-label="Secciones del Laboratorio">
          {SECTIONS.map(([to, label]) => <NavLink key={to} to={to} end>{label}</NavLink>)}
        </nav>
        {action}
      </div>
      {children}
    </div>
  );
}
