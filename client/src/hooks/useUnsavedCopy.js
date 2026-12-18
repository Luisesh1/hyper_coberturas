import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { looksSecret } from '../lib/secrets';
import { currentUserId, keyOf, MAX_COPIES, readCopies, removeCopy, writeCopy } from '../lib/unsavedCopies';

const WRITE_MS = 400;
let nextId = 0;
const newId = () => `${Date.now().toString(36)}-${(nextId += 1)}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Mantiene una copia de `form` mientras `isDirty`, y ofrece las que quedaron de otra vez.
 * `scope`: qué se edita; `saved`: lo guardado, para no ofrecer lo que ya es igual;
 * `base`: en qué estado estaba lo guardado cuando se leyó; `makeRoom(userId)`: ver `writeCopy`.
 * `offer`: la copia más reciente que se puede recuperar, o null; `isOlder`: después de
 * hacerla se guardó otra cosa; `failure`: por qué no hay copia, 'secret' o 'full', o null.
 */
export function useUnsavedCopy({ scope, form, saved, isDirty, base = null, onRecover, makeRoom }) {
  const [userId] = useState(currentUserId); // al caducar la sesión ya no se puede leer
  const [revision, setRevision] = useState(0);
  const [failure, setFailure] = useState(null);
  const own = useRef(null); // { id, scope }: la copia de esta pestaña
  const pending = useRef(null); // { timer, copy, scope }
  const written = useRef(null); // { copy, scope }: lo último que se escribió
  // Lo recuperado parte de lo que había al escribirlo, no de lo de ahora, hasta que se guarda.
  const origin = useRef(null); // { base, over, scope }
  const latestRoom = useRef(makeRoom);
  latestRoom.current = makeRoom;

  const flush = useCallback(() => {
    if (!pending.current) return null;
    const { timer, copy, scope: at } = pending.current;
    clearTimeout(timer);
    pending.current = null;
    if (writeCopy(userId, at, copy, () => latestRoom.current?.(userId))) { written.current = { copy, scope: at }; return null; }
    return looksSecret(copy.form) ? 'secret' : 'full';
  }, [userId]);

  /** Olvida la copia de esta pestaña: ya se guardó, o se descartó a propósito. */
  const forget = useCallback(() => {
    clearTimeout(pending.current?.timer);
    pending.current = null;
    if (own.current) removeCopy(userId, own.current.scope, own.current.id);
    own.current = null;
    written.current = null;
    origin.current = null;
  }, [userId]);

  useEffect(() => {
    if (!isDirty) { forget(); setFailure(null); return; }
    if (own.current?.scope !== scope) own.current = { id: newId(), scope };
    clearTimeout(pending.current?.timer);
    const from = origin.current;
    const isRecovered = from && from.scope === scope && from.over === base;
    const copy = { id: own.current.id, at: Date.now(), base: isRecovered ? from.base : base, form };
    pending.current = { scope, copy, timer: setTimeout(() => setFailure(flush()), WRITE_MS) };
  }, [scope, form, isDirty, base, flush, forget]);

  useEffect(() => {
    window.addEventListener('pagehide', flush);
    return () => { window.removeEventListener('pagehide', flush); flush(); };
  }, [flush]);

  // Otra pestaña ha borrado esta copia, pero aquí se sigue escribiendo. Si lo que pasa es que no caben más, se deja.
  useEffect(() => {
    const restore = ({ key }) => {
      const last = written.current;
      if (!last || last.copy.id !== own.current?.id || (key !== null && key !== keyOf(userId, last.scope))) return;
      const list = readCopies(userId, last.scope);
      if (list.length < MAX_COPIES && !list.some(({ id }) => id === last.copy.id)) writeCopy(userId, last.scope, last.copy);
    };
    window.addEventListener('storage', restore);
    return () => window.removeEventListener('storage', restore);
  }, [userId]);

  const same = JSON.stringify(saved);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `revision`: lo guardado en el navegador ha cambiado
  const offer = useMemo(() => readOffer(userId, scope, own.current?.id, same), [userId, scope, same, revision]);

  /** Lo que hay ahora en pantalla se va a sustituir: su copia deja de ser la de esta pestaña y se ofrece. */
  const setAside = useCallback(() => {
    flush();
    own.current = null;
    written.current = null;
    origin.current = null;
    setRevision((n) => n + 1);
  }, [flush]);
  const recover = useCallback(() => {
    if (!offer) return;
    setAside();
    removeCopy(userId, scope, offer.id);
    origin.current = { base: offer.base ?? null, over: base, scope };
    onRecover(offer);
  }, [offer, setAside, userId, scope, base, onRecover]);
  const dismiss = useCallback(() => {
    if (offer) removeCopy(userId, scope, offer.id);
    setRevision((n) => n + 1);
  }, [offer, userId, scope]);

  return {
    offer, recover, dismiss, setAside, forget,
    isOlder: Boolean(offer) && (offer.base ?? null) !== (base ?? null), failure: isDirty ? failure : null,
  };
}

const readOffer = (userId, scope, ownId, same) => readCopies(userId, scope)
  .find(({ id, form }) => id !== ownId && JSON.stringify(form) !== same) || null;
