import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { currentUserId, readCopies, removeCopy, writeCopy } from '../lib/unsavedCopies';

const WRITE_MS = 400;
let nextId = 0;
const newId = () => `${Date.now().toString(36)}-${(nextId += 1)}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Mantiene una copia de `form` mientras `isDirty`, y ofrece las que quedaron de otra vez.
 * `scope`: qué se edita; `saved`: lo guardado, para no ofrecer lo que ya es igual;
 * `base`: de qué versión del servidor se parte; `makeRoom`: ver `writeCopy`.
 * `offer`: la copia más reciente que se puede recuperar, o null.
 */
export function useUnsavedCopy({ scope, form, saved, isDirty, base = null, onRecover, makeRoom }) {
  const [userId] = useState(currentUserId); // al caducar la sesión ya no se puede leer
  const [revision, setRevision] = useState(0);
  const [isFailing, setIsFailing] = useState(false);
  const own = useRef(null); // { id, scope }: la copia de esta pestaña
  const pending = useRef(null); // { timer, copy, scope }
  const latestRoom = useRef(makeRoom);
  latestRoom.current = makeRoom;

  const flush = useCallback(() => {
    if (!pending.current) return true;
    const { timer, copy, scope: at } = pending.current;
    clearTimeout(timer);
    pending.current = null;
    return writeCopy(userId, at, copy, latestRoom.current);
  }, [userId]);

  /** Olvida la copia de esta pestaña: ya se guardó, o se descartó a propósito. */
  const forget = useCallback(() => {
    clearTimeout(pending.current?.timer);
    pending.current = null;
    if (own.current) removeCopy(userId, own.current.scope, own.current.id);
    own.current = null;
  }, [userId]);

  useEffect(() => {
    if (!isDirty) { forget(); setIsFailing(false); return; }
    if (own.current?.scope !== scope) own.current = { id: newId(), scope };
    clearTimeout(pending.current?.timer);
    const copy = { id: own.current.id, at: Date.now(), base, form };
    pending.current = { scope, copy, timer: setTimeout(() => setIsFailing(!flush()), WRITE_MS) };
  }, [scope, form, isDirty, base, flush, forget]);

  useEffect(() => {
    window.addEventListener('pagehide', flush);
    return () => { window.removeEventListener('pagehide', flush); flush(); };
  }, [flush]);

  const same = JSON.stringify(saved);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `revision`: lo guardado en el navegador ha cambiado
  const offer = useMemo(() => readOffer(userId, scope, own.current?.id, same), [userId, scope, same, revision]);

  /** Lo que hay ahora en pantalla se va a sustituir: su copia deja de ser la de esta pestaña y se ofrece. */
  const setAside = useCallback(() => {
    flush();
    own.current = null;
    setRevision((n) => n + 1);
  }, [flush]);
  const recover = useCallback(() => {
    if (!offer) return;
    setAside();
    removeCopy(userId, scope, offer.id);
    onRecover(offer);
  }, [offer, setAside, userId, scope, onRecover]);
  const dismiss = useCallback(() => {
    if (offer) removeCopy(userId, scope, offer.id);
    setRevision((n) => n + 1);
  }, [offer, userId, scope]);

  return { offer, recover, dismiss, setAside, forget, isFailing: isDirty && isFailing };
}

const readOffer = (userId, scope, ownId, same) => readCopies(userId, scope)
  .find(({ id, form }) => id !== ownId && JSON.stringify(form) !== same) || null;
