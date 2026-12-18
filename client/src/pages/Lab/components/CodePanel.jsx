import { useEffect, useRef, useState } from 'react';
import { CodeEditor } from '../../../components/shared/CodeEditor';
import { useDialogFocus } from '../../../components/shared/useDialogFocus';
import { useMediaQuery } from '../../../hooks/useMediaQuery';
import styles from './CodePanel.module.css';

/** En el teléfono, escribir pide toda la pantalla: aquí solo se lee. */
export function CodePanel({ value, onChange, label = 'Código de la estrategia' }) {
  const isPhone = useMediaQuery('(max-width: 768px)');
  const [isFull, setIsFull] = useState(false);
  if (!isPhone) return <div className={styles.panel}><CodeEditor label={label} value={value} onChange={onChange} minHeight="420px" maxHeight="560px" /></div>;
  return (
    <div className={styles.panel}>
      <CodeEditor readOnly label={label} value={value} minHeight="160px" maxHeight="340px" />
      <button type="button" className="btn btn-secondary" onClick={() => setIsFull(true)}>Editar a pantalla completa</button>
      {isFull && <FullScreen label={label} value={value} onChange={onChange} onClose={() => setIsFull(false)} />}
    </div>
  );
}

function FullScreen({ label, value, onChange, onClose }) {
  const ref = useRef(null);
  const trapFocus = useDialogFocus(ref);
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previous; };
  }, []);
  // Tabulador escribe sangría en el editor; Escape sale de él sin cerrar, y otra vez cierra.
  const handleKeyDown = (event) => {
    if (event.key === 'Escape') {
      if (event.target.closest('.cm-editor')) ref.current.querySelector('button').focus();
      else onClose();
    } else if (!event.defaultPrevented) trapFocus(event);
  };
  return (
    <div ref={ref} className={styles.full} role="dialog" aria-modal="true" aria-label="Editar el código" tabIndex={-1} onKeyDown={handleKeyDown}>
      <div className={styles.bar}>
        <button type="button" className="btn btn-primary" onClick={onClose}>Listo</button>
        <span>Aún sin guardar: guárdalo al volver.</span>
      </div>
      <CodeEditor label={label} value={value} onChange={onChange} minHeight="100%" maxHeight="100%" />
    </div>
  );
}
