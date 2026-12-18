import { useEffect, useRef, useState } from 'react';
import styles from './ActionsMenu.module.css';

/** Menú «Más acciones». `items`: `[{ label, onClick, reason }]`; con `reason` no se puede usar y dice por qué. */
export function ActionsMenu({ items }) {
  const [isOpen, setIsOpen] = useState(false);
  const ref = useRef(null);
  const trigger = useRef(null);

  useEffect(() => {
    if (!isOpen) return undefined;
    const closeOutside = (event) => { if (!ref.current?.contains(event.target)) setIsOpen(false); };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [isOpen]);

  const handleKeyDown = (event) => {
    if (event.key !== 'Escape' || !isOpen) return;
    event.stopPropagation();
    setIsOpen(false);
    trigger.current.focus();
  };

  return (
    <div ref={ref} className={styles.wrapper} onKeyDown={handleKeyDown}>
      <button ref={trigger} type="button" className={styles.trigger} aria-label="Más acciones" aria-expanded={isOpen} onClick={() => setIsOpen(!isOpen)}>⋯</button>
      {isOpen && (
        <ul className={styles.menu}>
          {items.map(({ label, onClick, reason }) => (
            <li key={label}>
              <button type="button" disabled={Boolean(reason)} onClick={() => { setIsOpen(false); onClick(); }}>{label}</button>
              {reason && <p>{reason}</p>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
