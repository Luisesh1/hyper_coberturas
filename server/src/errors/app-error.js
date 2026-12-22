class AppError extends Error {
  constructor(message, { status = 500, code = 'APP_ERROR', details = null, cause = null } = {}) {
    super(message);
    this.name = this.constructor.name;
    this.status = status;
    this.code = code;
    this.details = details;
    if (cause) this.cause = cause;
  }
}

class ValidationError extends AppError {
  constructor(message, details = null) {
    super(message, { status: 400, code: 'VALIDATION_ERROR', details });
  }
}

class AuthError extends AppError {
  constructor(message = 'No autenticado', details = null) {
    super(message, { status: 401, code: 'AUTH_ERROR', details });
  }
}

class ForbiddenError extends AppError {
  constructor(message = 'Acceso denegado', details = null) {
    super(message, { status: 403, code: 'FORBIDDEN', details });
  }
}

class NotFoundError extends AppError {
  constructor(message = 'No encontrado', details = null) {
    super(message, { status: 404, code: 'NOT_FOUND', details });
  }
}

/** El estado actual no permite la operación (409): el texto llega a la persona. */
class ConflictError extends AppError {
  constructor(message, { code = 'CONFLICT', details = null } = {}) {
    super(message, { status: 409, code, details });
  }
}

class ExternalServiceError extends AppError {
  constructor(message, details = null) {
    super(message, { status: 502, code: 'EXTERNAL_SERVICE_ERROR', details });
  }
}

class ConfigError extends AppError {
  constructor(message, details = null) {
    super(message, { status: 500, code: 'CONFIG_ERROR', details });
  }
}

/** Demasiados backtests a la vez. 429: en producción, el texto de un 5xx se oculta. */
class BacktestBusyError extends AppError {
  constructor(message = 'Hay demasiados backtests en marcha. Espera un momento y vuelve a intentarlo.') {
    super(message, { status: 429, code: 'BACKTEST_BUSY' });
  }
}

/**
 * El ejecutor de scripts no ha podido hacer el trabajo. `reason`:
 * 'unreachable' (no hay ejecutor, está ocupado o reiniciándose: no es culpa del
 * script), 'busy' (la máquina no le ha dado CPU para acabar; tampoco) o 'killed' (algo ajeno, p. ej. el OOM killer, mató al hijo: se
 * achaca al script).
 */
class RunnerUnavailableError extends AppError {
  constructor(message = 'El ejecutor de estrategias no está disponible', details = null, reason = 'unreachable') {
    super(message, { status: 503, code: 'RUNNER_UNAVAILABLE', details });
    this.reason = ['killed', 'busy'].includes(reason) ? reason : 'unreachable';
  }
}

/**
 * El ejecutor ha soltado un trabajo de la cola porque a la máquina le falta
 * memoria o CPU. No es culpa del script ni cuenta como intento: vuelve a la cola.
 */
class RunnerRequeueError extends AppError {
  constructor(message = 'El backtest se detuvo porque a la máquina le falta memoria. Vuelve a lanzarlo en unos minutos.') {
    super(message, { status: 503, code: 'RUNNER_REQUEUE' });
    this.reason = 'requeue';
  }
}

/**
 * Quien pidió el trabajo lo ha abortado. No es un fallo del script ni del ejecutor:
 * no hay que reintentarlo.
 */
class JobAbortedError extends AppError {
  constructor(message = 'El trabajo se ha cancelado') {
    super(message, { status: 409, code: 'JOB_ABORTED' });
  }
}

module.exports = {
  AppError,
  ValidationError,
  AuthError,
  ForbiddenError,
  NotFoundError,
  ExternalServiceError,
  ConfigError,
  RunnerUnavailableError,
  RunnerRequeueError,
  BacktestBusyError,
  JobAbortedError,
  ConflictError,
};
