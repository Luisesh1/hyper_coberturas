import { labApi, strategiesApi } from '../../../services/api';

/**
 * Por qué pedir confirmación antes de llevar `version` a una cuenta: lo que puso una
 * aplicación y no la persona. `decisions`: { items, nextCursor, isLoaded, error } de la
 * estrategia. Vacío: nada que confirmar.
 */
export function appDoubts(version, decisions) {
  const own = decisions.items.filter(({ versionId }) => versionId === version.id);
  const appGoOn = own.find(({ decision, createdByApp }) => decision === 'continuar' && createdByApp);
  const personGoOn = own.some(({ decision, createdByApp }) => decision === 'continuar' && !createdByApp);
  // Sin las decisiones a la vista no se puede saber quién decidió: mejor preguntar.
  const unknown = !decisions.isLoaded || decisions.error;
  // Las suyas pueden estar en páginas que no se han leído.
  const older = !unknown && decisions.nextCursor && !own.length;
  return [
    ...(version.createdByApp ? [`Esta versión la guardó la aplicación «${version.createdByApp}», no tú.`] : []),
    ...(appGoOn && !personGoOn ? [`Solo la aplicación «${appGoOn.createdByApp}» decidió seguir con ella.`] : []),
    ...(unknown ? ['No se han podido comprobar las decisiones sobre esta versión.'] : []),
    ...(older ? ['Entre las decisiones más recientes no hay ninguna sobre esta versión, y las anteriores no se han comprobado.'] : []),
  ];
}

/** Lo mismo, leyendo la versión y la primera página de decisiones (desde Bots, sin el Laboratorio abierto). */
export async function loadAppDoubts(strategyId, versionId) {
  const [version, page] = await Promise.allSettled([strategiesApi.getVersion(versionId), labApi.listDecisions(strategyId)]);
  if (version.status === 'rejected') return ['No se ha podido leer la versión elegida para comprobar quién la guardó.'];
  const decisions = page.status === 'fulfilled'
    ? { items: page.value?.items || [], nextCursor: page.value?.nextCursor ?? null, isLoaded: true, error: null }
    : { items: [], nextCursor: null, isLoaded: false, error: page.reason };
  return appDoubts(version.value, decisions);
}

// Versiones que la persona ya confirmó en esta pestaña, para no preguntar dos veces seguidas
// (Laboratorio › Cargar, y después Guardar en Bots). Un enlace abierto desde fuera empieza vacío.
const reviewed = new Set();
export const markReviewed = (versionId) => { reviewed.add(Number(versionId)); };
export const wasReviewed = (versionId) => reviewed.has(Number(versionId));

/** El diálogo de confirmación, igual en el Laboratorio y en Bots. */
export function doubtsQuestion(title, doubts, extra = '') {
  return {
    title,
    message: `${doubts.join(' ')} Revisa el código y las pruebas antes.${extra} El bot no operará hasta que lo actives y confirmes.`,
    confirmLabel: 'Sí, la he revisado', variant: 'info',
  };
}
