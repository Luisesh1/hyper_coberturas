import { PARITY_CHANGES, needsParityConsent } from '../../Bots/botView';
import styles from './ChangeConsents.module.css';

/**
 * Lo que la persona tiene que aceptar para cambiar un bot de versión. Cada
 * aceptación pone un aviso en el diálogo y un campo en la petición, y solo se
 * envía si confirma. `parityChanges`: la lista que devolvió el servidor al
 * pedirla (409 PARITY_CONFIRMATION_REQUIRED), si la hay.
 *
 * TODO(fase 3): las dudas de la app se añaden aquí como otra aceptación más,
 * para que salgan en el mismo diálogo.
 */
export function changeConsents(bot, { parityChanges } = {}) {
  const consents = [];
  if (parityChanges || needsParityConsent(bot)) {
    consents.push({ id: 'parity', field: { acceptParity: true }, notice: <ParityNotice key="parity" changes={parityChanges || PARITY_CHANGES} /> });
  }
  return consents;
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
