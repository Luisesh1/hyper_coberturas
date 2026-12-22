/**
 * Lo que compromete dinero real pide otra vez la contraseña de la persona, en la misma
 * petición (`password` en el cuerpo): aprobar el paso a real, escribir el motivo de una
 * excepción, activar un bot real y subir sus máximos. Va después de requireWebSession:
 * sin sesión web, 401 antes de llegar aquí.
 *
 * - La contraseña se quita del cuerpo antes de nada: no llega a los esquemas ni a los
 *   servicios, y no se anota.
 * - Sin ella, 400 PASSWORD_REQUIRED. Mal, 403 PASSWORD_WRONG (no 401: la web cerraría
 *   la sesión).
 * - MAX_FAILURES fallos en WINDOW_MS bloquean la comprobación de esa persona hasta que
 *   pase la ventana: 429 PASSWORD_LOCKED, con `retryAt`. Cada intento se apunta antes
 *   de comprobarlo, así que los que llegan a la vez cuentan todos. Acertar borra los fallos.
 *   En memoria, por proceso: al reiniciar empieza de cero.
 *
 * `when(req)`: solo pedirla si devuelve true (p. ej. crear un bot solo con excepción).
 * `field`: el campo del cuerpo que la trae (`currentPassword` al cambiarla, donde
 * `password` es la nueva).
 */
const authService = require('../services/auth.service');
const { AppError, AuthError } = require('../errors/app-error');
const { isWebPerson } = require('../services/session-actor');

const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60_000;
const REQUIRED = 'Escribe tu contraseña para confirmarlo';
const WRONG = 'La contraseña no es correcta';
const failures = new Map(); // userId → [instantes de los fallos]

function recent(userId, now) {
  const kept = (failures.get(userId) || []).filter((at) => now - at < WINDOW_MS);
  if (kept.length) failures.set(userId, kept);
  else failures.delete(userId);
  return kept;
}

function requirePassword({ when = () => true, now = Date.now, field = 'password' } = {}) {
  return async function confirmPassword(req, res, next) {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const password = body[field];
      delete body[field];
      if (!when(req)) return next();
      const userId = req.user?.userId;
      if (!isWebPerson(req.actor, userId)) throw new AuthError('Esto solo se puede hacer con tu sesión en la web, no con una clave de aplicación');
      const at = now();
      const seen = recent(userId, at);
      if (seen.length >= MAX_FAILURES) {
        throw new AppError('Demasiados intentos con la contraseña. Espera unos minutos y vuelve a intentarlo', {
          status: 429, code: 'PASSWORD_LOCKED', details: { retryAt: seen[0] + WINDOW_MS },
        });
      }
      if (typeof password !== 'string' || !password) {
        throw new AppError(REQUIRED, { status: 400, code: 'PASSWORD_REQUIRED', details: { fields: [{ field, message: REQUIRED }] } });
      }
      // El intento cuenta como fallo ANTES de comprobarlo (sin await entre leer y apuntar):
      // N peticiones a la vez cuentan N y la que pasa del límite ya no llega a comprobar.
      failures.set(userId, [...seen, at]);
      if (!(await authService.confirmPassword(userId, password))) {
        throw new AppError(WRONG, { status: 403, code: 'PASSWORD_WRONG', details: { fields: [{ field, message: WRONG }] } });
      }
      failures.delete(userId);
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/** Solo para tests. */
const _forgetFailures = () => failures.clear();

module.exports = { MAX_FAILURES, WINDOW_MS, requirePassword, _forgetFailures };
