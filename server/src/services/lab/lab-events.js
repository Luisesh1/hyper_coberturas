/**
 * Avisos del laboratorio para el WebSocket. Cada uno lleva su dueño; wsServer.js lo
 * entrega solo a él. Nunca llevan código, parámetros ni textos de la estrategia:
 * quien los recibe pide el detalle por la API.
 *
 * { type: 'lab_event', event: 'created' | 'updated',
 *   experiment: { id, strategyId, versionId, kind, status, createdAt, startedAt, finishedAt },
 *   run?: { id, status, errorCode, waiting, reason } }
 *
 * `waiting`: por qué vuelve a la cola una ejecución ('RUNNER_UNAVAILABLE'…), o null. En
 * marcha, 'MACHINE_BUSY' si el ejecutor la ha congelado; `reason` lo explica en español.
 */
const { EventEmitter } = require('node:events');
const logger = require('../logger.service');

const emitter = new EventEmitter();

/** `listener(userId, payload)`. Devuelve la función que lo quita. */
function subscribe(listener) {
  emitter.on('event', listener);
  return () => emitter.off('event', listener);
}

/** Nunca lanza: un aviso perdido no puede estropear una prueba ya guardada. */
function publish(event, experiment, run = null) {
  const { userId, id, strategyId, versionId, kind, status, createdAt, startedAt, finishedAt } = experiment;
  try {
    emitter.emit('event', userId, {
      type: 'lab_event',
      event,
      experiment: { id, strategyId, versionId, kind, status, createdAt, startedAt, finishedAt },
      ...(run && {
        run: {
          id: run.id, status: run.status, errorCode: run.errorCode ?? null, waiting: run.waiting ?? null, reason: run.reason ?? null,
        },
      }),
    });
  } catch (err) {
    logger.warn('lab_event_failed', { experimentId: id, error: err.message });
  }
}

module.exports = { publish, subscribe };
