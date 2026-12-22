import { useState } from 'react';
import { Notice } from '../../../components/shared/Notice';
import { Skeleton } from '../../../components/shared/Skeleton';
import { useRequest } from '../../../hooks/useRequest';
import { strategyGuideApi } from '../../../services/api';
import { describeLabError } from '../lib/labErrors';
import ui from '../Lab.module.css';
import styles from './StrategyGuide.module.css';

const loadGuide = ({ signal }) => strategyGuideApi.get({ signal });

/** La guía del contrato v2 (server/.../contract/guide.js), plegada. Se pide al abrirla. */
export function StrategyGuide() {
  const [wasOpened, setWasOpened] = useState(false);
  const guide = useRequest(wasOpened ? loadGuide : null);
  return (
    <details className={ui.details} onToggle={(event) => { if (event.currentTarget.open) setWasOpened(true); }}>
      <summary>Guía para escribir estrategias</summary>
      <div className={styles.body}>
        {guide.isLoading && <Skeleton count={4} />}
        {guide.error && (
          <Notice tone="error" role="alert" actions={<button type="button" className="btn btn-secondary" onClick={guide.retry}>Reintentar</button>}>
            No se ha podido cargar la guía: {describeLabError(guide.error)}
          </Notice>
        )}
        {guide.data && (
          <>
            {guide.data.sections.map((section) => (
              <section key={section.id} className={styles.section}>
                <h3>{section.title}</h3>
                {section.paragraphs.map((text) => <p key={text}>{text}</p>)}
                {section.example && <pre className={styles.example} tabIndex={0}><code>{section.example}</code></pre>}
              </section>
            ))}
            <p className={styles.version}>Contrato {guide.data.contract} · motor {guide.data.engineVersion}</p>
          </>
        )}
      </div>
    </details>
  );
}
