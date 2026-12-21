import { PARITY_CHANGES, needsParityConsent } from '../../Bots/botView';
import styles from './ChangeConsents.module.css';

/**
 * Lo que la persona tiene que aceptar para cambiar un bot de versión, en un solo
 * diálogo. Cada aceptación pone un aviso (`lead`: antes del texto del cambio) y,
 * si hace falta, un campo en la petición; solo se envía si confirma.
 * `doubts`: lo que puso una aplicación y no la persona (appDoubts).
 * `parityChanges`: la lista que devolvió el servidor al pedirla (409
 * PARITY_CONFIRMATION_REQUIRED), si la hay.
 */
export function changeConsents(bot, { doubts = [], parityChanges } = {}) {
  const consents = [];
  if (doubts.length) {
    consents.push({ id: 'doubts', lead: true, field: {}, notice: <span key="doubts">{doubts.join(' ')} Revisa el código y las pruebas antes. </span> });
  }
  if (parityChanges || needsParityConsent(bot)) {
    consents.push({ id: 'parity', field: { acceptParity: true }, notice: <ParityNotice key="parity" changes={parityChanges || PARITY_CHANGES} /> });
  }
  return consents;
}

/** El texto del botón: dice qué se acepta. */
export function consentLabel(consents) {
  const has = (id) => consents.some((consent) => consent.id === id);
  if (has('doubts')) return has('parity') ? 'Sí, la he revisado y paso a la nueva' : 'Sí, la he revisado';
  return has('parity') ? 'Cambiar y pasar a la nueva' : 'Cambiar';
}

/** Los campos que se envían al aceptarlas todas. */
export const consentFields = (consents) => Object.assign({}, ...consents.map(({ field }) => field));

export const PARITY_REQUIRED = 'PARITY_CONFIRMATION_REQUIRED';

function ParityNotice({ changes }) {
  return (
    <span className={styles.notice}>
      Este bot usa la ejecución anterior. Al cambiarlo pasa a la nueva, la misma del backtest, y cambia cómo opera:
      {changes.map((text) => <span key={text} className={styles.item}>{text}</span>)}
    </span>
  );
}
