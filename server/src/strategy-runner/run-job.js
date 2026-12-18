/**
 * Lanza cada trabajo en dos procesos hijos nuevos, con carriles independientes:
 * el motor (child.js), que tiene los datos y da el resultado, y la estrategia
 * (strategy-child.js), el único que corre código de usuario y solo habla con el
 * motor. Los dos llevan los mismos límites; la estrategia, además, un filtro
 * seccomp que le niega los sockets y las señales (seccomp-filter.js).
 * Lo usan los contenedores del ejecutor (server.js) y el modo `embedded`
 * (client.js). Sin dependencias de npm: el contenedor solo lleva acorn, que usan
 * los hijos `analyze`.
 */
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ValidationError, RunnerUnavailableError } = require('../errors/app-error');
const {
  MAX_CANDLES, MAX_LIST_LENGTH, RESULT_LIMITS, assertSafeResult, parseResult, tooLarge,
} = require('./safe-json');

const MB = 1024 * 1024;
const MAX_REQUEST_BYTES = 32 * MB;
const MAX_TIMEOUT_MS = 15 * 60_000;
const BOOT_TIMEOUT_MS = 15_000;

// Cuerpos en memoria, en cola o en marcha. El tope por carril deja siempre
// sitio para una petición máxima de otro.
const MAX_PENDING_BYTES = 128 * MB;
const MAX_LANE_PENDING_BYTES = 96 * MB;

// `killFirst`: si falta memoria, el kernel elige a estos hijos antes que al
// ejecutor, que puede ocupar más que ellos con los datos y resultados de todos.
const LANES = {
  live: { slots: 2, queueWaitMs: 30_000, nice: 0 },
  interactive: { slots: 1, queueWaitMs: 30_000, nice: 0, killFirst: true },
  batch: { slots: 1, queueWaitMs: null, nice: 10, killFirst: true },
};

/** LANES con los huecos de `batch` que pida STRATEGY_RUNNER_BATCH_SLOTS. */
function lanesWithBatchSlots(value) {
  if (!value) return LANES;
  if (!['1', '2'].includes(value)) throw new Error(`STRATEGY_RUNNER_BATCH_SLOTS debe ser 1 o 2 y vale "${value}"`);
  return { ...LANES, batch: { ...LANES.batch, slots: Number(value) } };
}

const ENGINE_PATH = path.join(__dirname, 'child.js');
const STRATEGY_PATH = path.join(__dirname, 'strategy-child.js');
const PROBE_PATH = path.join(__dirname, 'strategy-probe.js');
// El de util-linux: el de BusyBox no tiene --seccomp-filter. Si no puede instalar el
// filtro, sale con error sin lanzar nada.
const SETPRIV_PATH = '/bin/setpriv';
// Dentro del contenedor, usuario del motor = el de su estrategia + este número: un
// script no puede alcanzar al proceso que da su resultado.
const ENGINE_UID_OFFSET = 1_000;
// Conexiones y ficheros de cada hijo. Node arranca con unos 17.
const MAX_CHILD_DESCRIPTORS = 32;
// `ulimit` baja también el límite duro, que sin privilegios no se puede subir.
// La prioridad se fija aquí: el padre no puede cambiar la de otro usuario.
// `env -i`: algunos sh añaden variables. Los `exec` conservan el pid.
// Subir el propio oom_score_adj no exige privilegios.
// `ulimit -t`: segundos de CPU, muy por encima de su plazo. Es lo que acaba con un
// hijo en bucle si no queda nadie para matarlo (ver guardian).
const launcher = (nice, killFirst, timeoutMs) => ['-c', `${killFirst ? 'echo 1000 > /proc/self/oom_score_adj; ' : ''}ulimit -n ${MAX_CHILD_DESCRIPTORS} && ulimit -t ${(2 * Math.ceil(timeoutMs / 1000)) + 30} && exec nice -n ${nice} env -i "$@"`, 'sh'];
const allowRead = (...files) => files.map((file) => `--allow-fs-read=${file}`);
const COMMON_ARGV = [
  '--permission',
  ...allowRead(__dirname, require.resolve('../services/indicator-library')),
  '--max-old-space-size=256',
  // node:sqlite abre ficheros sin consultar --permission (Node 22 y 24).
  '--no-experimental-sqlite',
  '--disable-sigusr1',
  // Menos hilos por hijo: pids_limit del contenedor los cuenta todos.
  '--v8-pool-size=1',
];
const ENGINE_ARGV = [
  ...COMMON_ARGV,
  `--allow-fs-read=${require.resolve('../services/strategy-engine.core')}`,
  `--allow-fs-read=${require.resolve('../services/lab/indicator-usage')}`,
  `--allow-fs-read=${require.resolve('../errors/app-error')}`,
  `--allow-fs-read=${path.dirname(require.resolve('acorn/package.json'))}`,
  ENGINE_PATH,
];

/** Orden que lanza `script` con el aislamiento de la estrategia. */
const strategyCommand = (execPath, filterPath, script) => [
  ...(filterPath ? [SETPRIV_PATH, '--no-new-privs', '--seccomp-filter', filterPath] : []),
  execPath, ...COMMON_ARGV, script,
];
/** Usuario propio del hijo. Al cambiar de usuario, Node vacía también los grupos suplementarios. */
const asUser = (uid) => (uid === undefined ? {} : { uid, gid: uid });

const UNSUPPORTED_TYPE = 'Tipo de trabajo no soportado';

function assertJob({ type, lane, timeoutMs }) {
  if (!Object.hasOwn(RESULT_LIMITS, type)) throw new ValidationError(`${UNSUPPORTED_TYPE}: ${type}`);
  if (!Object.hasOwn(LANES, lane)) throw new ValidationError(`Carril no soportado: ${lane}`);
  if (type === 'analyze' && lane === 'live') throw new ValidationError('El carril live es solo para los bots');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new ValidationError('El plazo del trabajo no es válido');
  }
}

const runningChildren = new Set();
process.on('exit', () => runningChildren.forEach((child) => child.kill('SIGKILL')));

// Si este proceso muere de golpe no puede matar a nadie, y un hijo en bucle o
// congelado no se entera. El guardián tiene la lista de sus pids y una tubería con
// este proceso: cuando se cierra, los mata. Solo existe mientras hay hijos.
const GUARDIAN_SCRIPT = 'trap "" HUP INT TERM; pids=; while read -r line; do pids=$line; done; [ -z "$pids" ] || kill -9 $pids';
let guardian = null;

function updateGuardian() {
  if (!runningChildren.size) {
    guardian?.kill('SIGKILL');
    guardian = null;
    return;
  }
  if (!guardian) {
    const child = spawn('/bin/sh', ['-c', GUARDIAN_SCRIPT], { cwd: '/', env: {}, stdio: ['pipe', 'ignore', 'ignore'] });
    const forget = () => { if (guardian === child) guardian = null; };
    child.on('error', forget);
    child.on('exit', forget);
    if (child.pid === undefined) return; // sin él queda `ulimit -t`
    child.stdin.on('error', () => {});
    child.unref();
    child.stdin.unref();
    guardian = child;
  }
  guardian.stdin.write(`${[...runningChildren].map(({ pid }) => pid).join(' ')}\n`);
}

function track(child) {
  runningChildren.add(child);
  updateGuardian();
  child.once('exit', () => {
    runningChildren.delete(child);
    updateGuardian();
  });
}

/**
 * Resuelve con lo que falla del aislamiento de la estrategia, o null si está completo.
 * Se prueba con un proceso de verdad: que exista el filtro no dice que funcione.
 */
function probeIsolation({ execPath, filterPath, uid }) {
  return new Promise((resolve) => {
    let output = '';
    const child = spawn('/bin/sh', [...launcher(0, false, BOOT_TIMEOUT_MS), ...strategyCommand(execPath, filterPath, PROBE_PATH)], {
      cwd: '/', env: {}, stdio: ['ignore', 'pipe', 'pipe'], timeout: BOOT_TIMEOUT_MS, killSignal: 'SIGKILL', ...asUser(uid),
    });
    child.on('error', ({ code }) => resolve(`no se pudo lanzar la comprobación (${code})`));
    if (child.pid === undefined) return;
    track(child);
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output = `${output}${chunk}`.slice(0, 300); });
    child.on('close', (code, killedBy) => resolve(code === 0 ? null : output.trim() || `la comprobación acabó con ${killedBy ?? code}`));
  });
}

// Cuánto se espera a que acabe una estrategia que cerró su canal, para saber por qué.
const STRATEGY_EXIT_GRACE_MS = 1_000;

/**
 * Corre un trabajo y resuelve con la línea que escribe el motor, sin interpretarla,
 * cuando ninguno de los dos procesos existe ya. Usa tuberías y no el canal IPC de
 * `fork`: Node acumula los mensajes IPC sin límite antes de entregarlos.
 * `analyze` solo lee código: no lleva proceso de estrategia.
 */
function runProcesses({ execPath, filterPath, type, body, timeoutMs, nice, killFirst, uid, signal }) {
  return new Promise((resolve, reject) => {
    const alive = new Set();
    let outcome = null;
    let started = false;
    let chunks = [];
    let size = 0;
    let timer = null;

    // Un SIGKILL antes de la primera salida del motor ocurre antes de que corra
    // código del usuario (arranque), así que no se achaca al script: 'unreachable'.
    // Solo se marca 'killed' al trabajo que ya empezó (ver `onClose`).
    const notStarted = (cause) => new RunnerUnavailableError(
      'No se pudo ejecutar el script', { cause }, cause === 'SIGKILL' ? 'killed' : 'unreachable',
    );
    const scriptDied = () => new ValidationError('El script terminó sin devolver un resultado (¿memoria agotada?)');
    /** Los dos a la vez, siempre: uno solo no sirve de nada. */
    const signalAll = (name) => alive.forEach((child) => child.kill(name));
    const finish = () => {
      if (!outcome || alive.size) return;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (outcome.error) reject(outcome.error);
      else resolve(outcome.line);
    };
    /** Fija el resultado y mata a los dos; se entrega cuando no queda ninguno. */
    const settle = (value) => {
      if (outcome) return;
      outcome = value;
      chunks = [];
      clearTimeout(timer);
      signalAll('SIGKILL');
      engine?.stdout?.destroy();
    };
    const onAbort = () => {
      settle({ error: notStarted('cancelado') });
      finish();
    };

    const onClose = (child, killedBy) => {
      alive.delete(child);
      if (!outcome) {
        if (!started) settle({ error: notStarted('arranque') });
        // Esa señal no es nuestra: la manda el kernel al faltar memoria. Sin filtro, la
        // estrategia también puede mandársela a sí misma: entonces cuenta como suya, o
        // un script que se mata se repetiría como si fallara el ejecutor.
        else if (killedBy === 'SIGKILL' && (child === engine || filterPath)) settle({ error: notStarted('SIGKILL') });
        else if (!alive.size) settle({ error: scriptDied() });
        // El motor se va sin resultado cuando pierde a la estrategia. Se espera a
        // que acabe, por si la mató el kernel. Al revés, el motor decide.
        else if (child === engine) {
          clearTimeout(timer);
          timer = setTimeout(() => settle({ error: scriptDied() }), STRATEGY_EXIT_GRACE_MS);
        }
      }
      finish();
    };

    const launch = (command, stdio, childUid) => {
      const child = spawn('/bin/sh', [...launcher(nice, killFirst, timeoutMs), ...command], {
        // `detached`: grupo propio. Sin filtro, una señal al suyo alcanzaría a este proceso.
        cwd: '/', env: {}, stdio, detached: true, ...asUser(childUid),
      });
      // Sin proceso no habrá `close` (p. ej. EMFILE, que tampoco crea tuberías).
      child.on('error', (error) => {
        settle({ error: notStarted(error.code) });
        finish();
      });
      if (child.pid === undefined) return null;
      alive.add(child);
      track(child);
      child.on('close', (_code, killedBy) => onClose(child, killedBy));
      return child;
    };

    const hasStrategy = type !== 'analyze';
    let engine = null;
    try {
      engine = launch([execPath, ...ENGINE_ARGV, type, String(timeoutMs)], ['pipe', 'pipe', 'ignore', hasStrategy ? 'pipe' : 'ignore'], uid === undefined ? undefined : uid + ENGINE_UID_OFFSET);
      if (!engine) return;
      if (hasStrategy) {
        // El otro extremo del canal pasa a la estrategia y aquí se suelta: si uno
        // de los dos muere, el otro ve el cierre.
        const channel = engine.stdio[3];
        channel.on('error', () => {});
        try {
          launch(strategyCommand(execPath, filterPath, STRATEGY_PATH), [channel, 'ignore', 'ignore'], uid);
        } finally {
          channel.destroy();
        }
      }
    } catch (error) {
      settle({ error: notStarted(error.code) });
      finish();
      return;
    }

    engine.stdin.on('error', () => {}); // puede morir sin leer la entrada
    engine.stdout.on('error', () => {}); // le sigue `close`
    engine.stdout.on('data', (chunk) => {
      if (outcome) return;
      // El código de usuario no ha llegado aún: lo primero es el aviso de child.js.
      if (!started) {
        started = true;
        clearTimeout(timer);
        timer = setTimeout(() => settle({
          error: new ValidationError('La ejecución del script excedió el timeout permitido'),
        }), timeoutMs);
        engine.stdin.end(body);
        return;
      }
      const end = chunk.indexOf(0x0a);
      const part = end === -1 ? chunk : chunk.subarray(0, end);
      size += part.length;
      if (size > RESULT_LIMITS[type].bytes) {
        settle({ error: tooLarge(type) });
        return;
      }
      chunks.push(part);
      // Miles de escrituras de un byte costarían mucha más memoria que sus datos.
      if (end !== -1 || chunks.length > 4_096) chunks = [Buffer.concat(chunks, size)];
      if (end !== -1) settle({ line: chunks[0] });
    });

    if (!outcome) timer = setTimeout(() => settle({ error: notStarted('arranque') }), BOOT_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort);
    if (signal?.aborted) onAbort();
  });
}

/**
 * `lanes`: carriles que atiende. Rechaza los demás en vez de mezclarlos.
 * `childUid`: con él, cada hueco ejecuta a sus hijos con un usuario propio
 * (childUid, childUid + 1…), que no alcanza a este proceso ni a los de otros
 * huecos. Exige ser root. Sin él (modo `embedded`), los hijos comparten usuario
 * con este proceso y solo los contiene --permission.
 * `filterPath`: filtro seccomp de la estrategia. Con él, ningún trabajo corre hasta
 * comprobar que aísla. `withoutFilter: true` lo omite, solo para desarrollo y pruebas:
 * un trabajo puede entonces hablar con otro. Sin uno de los dos, o con usuarios
 * propios (el contenedor) y sin filtro, lanza.
 */
function createRunner({ lanes = LANES, execPath = process.execPath, childUid, filterPath, withoutFilter = false } = {}) {
  if (withoutFilter ? filterPath || childUid !== undefined : !filterPath) {
    throw new Error('La estrategia debe correr con su filtro seccomp; sin él, solo fuera del contenedor y pidiéndolo');
  }
  let slotCount = 0;
  const states = new Map(Object.entries(lanes).map(([name, { slots }]) => {
    const freeSlots = Array.from({ length: slots }, () => slotCount++);
    return [name, { freeSlots, queue: [], pendingBytes: 0 }];
  }));
  let pendingBytes = 0;
  let probing = null;
  /** Por qué no está aislada la estrategia, o null. Lo bueno se recuerda; un fallo se vuelve a comprobar. */
  function findIsolationFault() {
    if (withoutFilter) return Promise.resolve(null);
    probing ??= probeIsolation({ execPath, filterPath, uid: childUid }).then((fault) => {
      if (fault) probing = null;
      return fault;
    });
    return probing;
  }

  const busy = () => new RunnerUnavailableError('El ejecutor de estrategias está ocupado');

  function next(lane) {
    const state = states.get(lane);
    while (state.freeSlots.length && state.queue.length) {
      // Las validaciones duran 1,5 s y los backtests en pantalla, hasta 8: detrás
      // de varios agotarían su espera.
      const short = state.queue.findIndex((entry) => entry.type !== 'backtest');
      const [entry] = state.queue.splice(Math.max(short, 0), 1);
      entry.start(state.freeSlots.pop());
    }
  }

  /** Espera un hueco del carril y da su número. Quien lo recibe debe devolverlo. */
  function acquire(lane, type, signal) {
    const { queue } = states.get(lane);
    return new Promise((resolve, reject) => {
      let timer = null;
      const entry = { type };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', leave);
      };
      const leave = () => {
        cleanup();
        queue.splice(queue.indexOf(entry), 1);
        reject(busy());
      };
      entry.start = (slot) => { cleanup(); resolve(slot); };
      if (signal?.aborted) {
        reject(busy());
        return;
      }
      queue.push(entry);
      signal?.addEventListener('abort', leave);
      const { queueWaitMs } = lanes[lane];
      if (queueWaitMs != null) timer = setTimeout(leave, queueWaitMs);
      next(lane);
    });
  }

  /**
   * `readBody` entrega el payload serializado; `bytes`, su tamaño, se reserva
   * antes de leerlo. El hueco no se libera hasta que `deliver` termina, así que
   * nunca hay más resultados en memoria que huecos.
   */
  async function run({ type, lane, timeoutMs, bytes, readBody, deliver, signal }) {
    assertJob({ type, lane, timeoutMs });
    const state = states.get(lane);
    if (!state) throw new RunnerUnavailableError(`Este ejecutor no atiende el carril ${lane}`);
    if (pendingBytes + bytes > MAX_PENDING_BYTES || state.pendingBytes + bytes > MAX_LANE_PENDING_BYTES) throw busy();
    pendingBytes += bytes;
    state.pendingBytes += bytes;
    try {
      const body = await readBody();
      const slot = await acquire(lane, type, signal);
      try {
        const fault = await findIsolationFault();
        if (fault) throw new RunnerUnavailableError(`El ejecutor no puede aislar los scripts: ${fault}`);
        const uid = childUid === undefined ? undefined : childUid + slot;
        const { nice, killFirst } = lanes[lane];
        const line = await runProcesses({ execPath, filterPath, type, body, timeoutMs, nice, killFirst, uid, signal });
        await assertSafeResult(line, type, { signal });
        await deliver?.(line);
        return line;
      } finally {
        state.freeSlots.push(slot);
        next(lane);
      }
    } finally {
      pendingBytes -= bytes;
      state.pendingBytes -= bytes;
    }
  }

  return { findIsolationFault, run };
}

module.exports = {
  LANES, MAX_CANDLES, MAX_LIST_LENGTH, MAX_REQUEST_BYTES, RESULT_LIMITS, UNSUPPORTED_TYPE,
  assertJob, assertSafeResult, createRunner, lanesWithBatchSlots, parseResult,
};
