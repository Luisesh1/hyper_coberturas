import { useState } from 'react';
import { parseAutoExitPct } from './hedgeFormModel';
import styles from './HedgePanel.module.css';

/**
 * Modal del porcentaje de salida automatica. Se monta al abrirse, asi que el
 * campo arranca con el valor vigente y se selecciona al enfocarse (onFocus):
 * seleccionarlo con un temporizador borraba lo que se tecleaba antes de que saltara.
 * onSave solo recibe porcentajes validos (0 < n <= 100).
 */
export function AutoExitPctModal({ currentPct, onSave, onClose }) {
  const [pctInput, setPctInput] = useState(() => currentPct.toString());

  const save = () => {
    const n = parseAutoExitPct(pctInput);
    if (n === null) return;
    onSave(n);
  };

  return (
    <div className={styles.modalOverlay} onClick={onClose}>
      <div className={styles.modal} onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Editar diferencial automatico">
        <div className={styles.modalHeader}>
          <span className={styles.modalTitle}>Diferencial automatico</span>
          <button className={styles.modalClose} onClick={onClose} aria-label="Cerrar">✕</button>
        </div>
        <p className={styles.modalDesc}>
          Porcentaje de separacion entre precio de entrada y SL automatico.
        </p>
        <div className={styles.modalField}>
          <label className={styles.modalLabel}>Porcentaje (%)</label>
          <div className={styles.modalInputGroup}>
            <input
              autoFocus
              onFocus={(e) => e.target.select()}
              className={styles.modalInput}
              type="number"
              step="0.01"
              min="0.01"
              max="100"
              value={pctInput}
              onChange={(e) => setPctInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') save(); if (e.key === 'Escape') onClose(); }}
            />
            <span className={styles.modalInputSuffix}>%</span>
          </div>
          <span className={styles.modalHint}>
            Valor actual: {currentPct}% · {currentPct === 0.05 ? 'valor por defecto' : 'personalizado'}
          </span>
        </div>
        <div className={styles.modalActions}>
          <button className={styles.modalCancel} onClick={onClose}>Cancelar</button>
          <button className={styles.modalSave} onClick={save}>Guardar</button>
        </div>
      </div>
    </div>
  );
}
