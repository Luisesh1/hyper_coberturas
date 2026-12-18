/**
 * Lo más que el bucle de eventos estuvo sin atender nada por trabajo propio.
 *
 * monitorEventLoopDelay mide tiempo de reloj: en una máquina cargada (CI con dos
 * núcleos, este portátil con otros procesos) el hilo espera su turno de CPU, y eso
 * parece un bloqueo sin serlo. Aquí, de cada hueco entre dos ticks solo cuenta el
 * tiempo que el hilo principal tuvo la CPU, según el kernel (schedstat, el mismo dato
 * que usa el ejecutor de scripts). Sin schedstat, cuenta el reloj, como antes.
 */
const fs = require('node:fs');
const { performance } = require('node:perf_hooks');

const SCHEDSTAT = `/proc/${process.pid}/task/${process.pid}/schedstat`;

/** Milisegundos de CPU del hilo principal, o null si no se pueden leer. */
function readCpuMs() {
  try {
    const ms = Number(fs.readFileSync(SCHEDSTAT, 'latin1').split(' ')[0]) / 1e6;
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

function createBlockMonitor({ intervalMs = 5 } = {}) {
  let timer = null;
  let last = null;
  let maxBlockMs = 0;
  let maxWallMs = 0;
  let isCpu = true;

  const sample = () => {
    const now = { wall: performance.now(), cpu: readCpuMs() };
    if (now.cpu === null) isCpu = false;
    if (last) {
      const wallMs = now.wall - last.wall;
      const cpuMs = isCpu ? now.cpu - last.cpu : wallMs;
      maxWallMs = Math.max(maxWallMs, wallMs);
      maxBlockMs = Math.max(maxBlockMs, Math.min(cpuMs, wallMs));
    }
    last = now;
  };

  return {
    start() {
      sample();
      timer = setInterval(sample, intervalMs);
      return this;
    },
    /** `blockMs`: el hueco más largo, en CPU del hilo; `wallMs`: el mismo dato en reloj. */
    stop() {
      clearInterval(timer);
      sample();
      return { blockMs: Math.round(maxBlockMs), wallMs: Math.round(maxWallMs), measuredBy: isCpu ? 'cpu' : 'reloj' };
    },
  };
}

module.exports = { createBlockMonitor, readCpuMs };
