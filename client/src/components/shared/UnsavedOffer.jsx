import { Notice } from './Notice';

const when = (at) => new Date(at).toLocaleString('es-MX', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** Ofrece lo que quedó sin guardar en este navegador. `copy`: lo que devuelve `useUnsavedCopy`. */
export function UnsavedOffer({ copy }) {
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
          <strong>Hay cambios del {when(copy.offer.at)} que no se guardaron.</strong> Este navegador tiene una copia.{copy.isOlder && ' Después se guardaron otros: si la recuperas, míralo antes de guardar.'}
        </Notice>
      )}
      {copy.failure && (
        <Notice tone="warn">
          {copy.failure === 'secret' ? 'Lo que has escrito contiene algo que parece una clave, así que este navegador no guarda copia.' : 'Este navegador no puede guardar una copia de lo que escribes.'} Guarda a menudo para no perderlo.
        </Notice>
      )}
    </>
  );
}
