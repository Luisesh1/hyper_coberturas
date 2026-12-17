import { Notice } from './Notice';

const when = (at) => new Date(at).toLocaleString('es-MX', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** Ofrece lo que quedó sin guardar en este navegador. `copy`: lo que devuelve `useUnsavedCopy`. `note`: algo más que convenga saber. */
export function UnsavedOffer({ copy, note = null }) {
  return (
    <>
      {copy.offer && (
        <Notice
          tone="info"
          actions={(
            <>
              <button type="button" className="btn btn-primary" onClick={copy.recover}>Recuperar</button>
              <button type="button" className="btn btn-secondary" onClick={copy.dismiss}>Borrar la copia</button>
            </>
          )}
        >
          <strong>Hay cambios del {when(copy.offer.at)} que no se guardaron.</strong> Este navegador tiene una copia.{note && ` ${note}`}
        </Notice>
      )}
      {copy.isFailing && <Notice tone="warn">Este navegador no puede guardar una copia de lo que escribes. Guarda a menudo para no perderlo.</Notice>}
    </>
  );
}
