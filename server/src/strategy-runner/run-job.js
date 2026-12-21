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
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { RunnerRequeueError, RunnerUnavailableError, ValidationError } = require('../errors/app-error');
const {
  MAX_CANDLES, MAX_LIST_LENGTH, RESULT_LIMITS, assertSafeResult, parseResult, tooLarge,
} = require('./safe-json');

const MB = 1024 * 1024;
const MAX_REQUEST_BYTES = 32 * MB;
const MAX_TIMEOUT_MS = 15 * 60_000;
const BOOT_TIMEOUT_MS = 15_000;
// El plazo de `vm` es reloj de pared: si el del trabajo cuenta CPU o se puede
// congelar, lo corta solo este proceso. Es el máximo que admite.
const NO_VM_TIMEOUT_MS = 2 ** 31 - 1;

// Cuerpos en memoria, en cola o en marcha. El tope por carril deja siempre
// sitio para una petición máxima de otro.
const MAX_PENDING_BYTES = 128 * MB;
const MAX_LANE_PENDING_BYTES = 96 * MB;

// `killFirst`: si falta memoria, el kernel elige a estos hijos antes que al
// ejecutor, que puede ocupar más que ellos con los datos y resultados de todos.
// `governed`: cede el paso al resto de la máquina (governor.js).
// `maxWallFactor`: el plazo no cuenta el tiempo que el trabajo espera núcleo, hasta tantas
// veces más de reloj (y como poco `maxWallMinMs`). Los bots siguen con el reloj:
// una señal tardía no les sirve.
const LANES = {
  live: { slots: 2, queueWaitMs: 30_000, nice: 0 },
  interactive: {
    slots: 1, queueWaitMs: 30_000, nice: 0, killFirst: true, maxWallFactor: 3, maxWallMinMs: 10_000,
  },
  batch: {
    slots: 1, queueWaitMs: null, nice: 10, killFirst: true, governed: true, maxWallFactor: 10, maxWallMinMs: 10_000,
  },
  // Las validaciones de los agentes: un hueco aparte para no quitar el de la persona,
  // y nice 10 y el regulador para no quitarle CPU. El plazo, como el de batch: con
  // nice 10 en una máquina ocupada, el reloj solo mataría validaciones que no fallan.
  // `maxFrozenMs`: quien espera la respuesta no puede quedarse colgado; congelada más
  // de eso en total, acaba en «máquina ocupada» y deja el hueco.
  agent: {
    slots: 1, queueWaitMs: 30_000, nice: 10, killFirst: true, governed: true, maxWallFactor: 10, maxWallMinMs: 10_000, maxFrozenMs: 30_000,
  },
};

/** Tiempo de reloj que puede correr un trabajo, sin contar el congelado. */
function maxWallMs({ maxWallFactor, maxWallMinMs }, timeoutMs) {
  return maxWallFactor ? Math.max(timeoutMs * maxWallFactor, maxWallMinMs) : timeoutMs;
}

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
// hijo en bucle si no queda nadie para matarlo (ver guardian). Con holgura: aquí se
// corta antes, y varios hilos gastan más CPU que reloj.
const cpuLimitSeconds = (timeoutMs) => Math.ceil((timeoutMs * 3) / 1_000) + 30;
const launcher = (nice, killFirst, timeoutMs) => ['-c', `${killFirst ? 'echo 1000 > /proc/self/oom_score_adj; ' : ''}ulimit -n ${MAX_CHILD_DESCRIPTORS} && ulimit -t ${cpuLimitSeconds(timeoutMs)} && exec nice -n ${nice} env -i "$@"`, 'sh'];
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
  if (lane === 'agent' && !['validate', 'analyze', 'indicator', 'describe'].includes(type)) throw new ValidationError('El carril agent es solo para validar y describir');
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

const CHECK_MIN_MS = 200;
const MAX_CHECK_MS = 5_000;
// Lecturas fallidas seguidas antes de dar por buena la última: el hijo suele estar saliendo.
const MAX_MISSES = 5;

/**
 * Tiempo que lleva el hilo principal de un proceso listo para correr y esperando
 * núcleo, según el kernel (schedstat; incluye el límite de CPU de Docker). Es el que
 * ejecuta el código: el de los demás hilos lo puede provocar el propio script. Null si
 * no se puede leer.
 */
function readProcessUsage(pid) {
  try {
    const [, queuedNs] = fs.readFileSync(`/proc/${pid}/task/${pid}/schedstat`, 'latin1').split(' ');
    const queuedMs = Number(queuedNs) / 1e6;
    return Number.isFinite(queuedMs) ? { queuedMs } : null;
  } catch {
    return null;
  }
}

/**
 * Si el proceso está parado de verdad (SIGSTOP, estado T en /proc). Uno que ya
 * terminó (zombi) o que no se puede leer no lo está.
 */
function isProcessStopped(pid) {
  try {
    // El nombre del proceso va entre paréntesis y puede llevarlos: el estado sigue al último.
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'latin1');
    return /^[Tt]$/.test(stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3));
  } catch {
    return false;
  }
}

/**
 * La de los procesos de un trabajo, sumada: el motor y la estrategia se turnan, así
 * que la espera de cualquiera de los dos retrasa al trabajo. Null si falta alguno.
 */
function readJobUsage(pids) {
  let queuedMs = 0;
  for (const pid of pids) {
    const usage = readProcessUsage(pid);
    if (!usage) return null;
    queuedMs += usage.queuedMs;
  }
  return { queuedMs };
}

/** Temporizador que se puede parar: el tiempo congelado no cuenta. */
function createDeadline() {
  let timer = null;
  let pending = null; // { fn, left, since }
  let paused = false;
  const arm = () => {
    pending.since = performance.now();
    timer = setTimeout(pending.fn, pending.left);
  };
  return {
    set(fn, ms) {
      clearTimeout(timer);
      pending = { fn, left: ms, since: 0 };
      if (!paused) arm();
    },
    clear() {
      clearTimeout(timer);
      pending = null;
    },
    pause() {
      if (paused) return;
      paused = true;
      clearTimeout(timer);
      if (pending) pending.left = Math.max(0, pending.left - (performance.now() - pending.since));
    },
    resume() {
      if (!paused) return;
      paused = false;
      if (pending) arm();
    },
  };
}

// Cuánto se espera a que acabe una estrategia que cerró su canal, para saber por qué.
const STRATEGY_EXIT_GRACE_MS = 1_000;
// Congelado, el SIGSTOP puede tardar en surtir efecto bajo carga: si la estrategia se va
// antes, se vuelve a mirar si el motor está parado cada 20 ms durante 1 s como mucho.
const FROZEN_RECHECK_MS = 20;
const FROZEN_RECHECK_MAX_MS = 1_000;

/**
 * Corre un trabajo y resuelve con la línea que escribe el motor, sin interpretarla,
 * cuando ninguno de los dos procesos existe ya. Usa tuberías y no el canal IPC de
 * `fork`: Node acumula los mensajes IPC sin límite antes de entregarlos.
 * `analyze` solo lee código: no lleva proceso de estrategia.
 * `onSpawn` recibe el mando para congelar, seguir o soltar a los dos. `onState`,
 * lo que les pasa: 'started', 'frozen' o 'resumed'. `wallMs`: ver maxWallMs.
 * `readUsage(pids)`: su tiempo en cola (readJobUsage).
 */
function runProcesses({
  execPath, filterPath, type, body, timeoutMs, wallMs = timeoutMs, maxFrozenMs = null, busyError, readUsage = readJobUsage,
  isStopped = isProcessStopped, nice, killFirst, uid, signal, onSpawn, onState, onEnd,
}) {
  return new Promise((resolve, reject) => {
    const alive = new Set();
    const pids = [];
    let outcome = null;
    let started = false;
    let chunks = [];
    let size = 0;
    let frozen = false;
    const deadline = createDeadline();
    let usage = null; // { activeMs, queuedMs } de la última comprobación del plazo
    let starved = null; // el error de «máquina muy ocupada», si acabó así
    // Tiempo congelado en total, con `maxFrozenMs`; no cuenta para el plazo del script.
    let frozenMs = 0;
    let frozenSince = 0;
    let frozenTimer = null;
    let recheckTimer = null;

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
      deadline.clear();
      clearTimeout(frozenTimer);
      clearTimeout(recheckTimer);
      try {
        // «Máquina muy ocupada» aparte de las demás devoluciones a la cola.
        const { error } = outcome;
        onEnd?.({ outcome: error ? (error === starved && 'starved') || error.reason || error.code : 'ok', ...usage });
      } catch { /* solo informa */ }
      signal?.removeEventListener('abort', onAbort);
      if (outcome.error) reject(outcome.error);
      else resolve(outcome.line);
    };
    /** Fija el resultado y mata a los dos; se entrega cuando no queda ninguno. */
    const settle = (value) => {
      if (outcome) return;
      outcome = value;
      chunks = [];
      deadline.clear();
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
        // Congelado no hace nada: quien lo mata es el kernel, por la memoria.
        if (frozen && killedBy === 'SIGKILL') settle({ error: new RunnerRequeueError() });
        else if (!started) settle({ error: notStarted('arranque') });
        // Esa señal no es nuestra: la manda el kernel al faltar memoria. Sin filtro, la
        // estrategia también puede mandársela a sí misma: entonces cuenta como suya, o
        // un script que se mata se repetiría como si fallara el ejecutor.
        else if (killedBy === 'SIGKILL' && (child === engine || filterPath)) settle({ error: notStarted('SIGKILL') });
        else if (!alive.size) settle({ error: scriptDied() });
        // El motor se va sin resultado cuando pierde a la estrategia. Se espera a
        // que acabe, por si la mató el kernel. Al revés, el motor decide.
        else if (child === engine) deadline.set(() => settle({ error: scriptDied() }), STRATEGY_EXIT_GRACE_MS);
        // Congelado, el motor no puede decidir. Si está parado de verdad no ha
        // terminado: la estrategia se fue sola antes de que la parasen. Si no lo está,
        // ya salió y quizá con su resultado sin leer: lo decide él, como siempre.
        else if (frozen) recheckFrozenExit(performance.now() + FROZEN_RECHECK_MAX_MS);
      }
      finish();
    };
    /** La regla de arriba, mientras siga congelado y el motor vivo; hasta `until`. */
    const recheckFrozenExit = (until) => {
      clearTimeout(recheckTimer);
      recheckTimer = null;
      if (outcome || !frozen || engine.exitCode !== null || engine.signalCode !== null) return;
      if (isStopped(engine.pid)) {
        settle({ error: scriptDied() });
        finish();
      } else if (performance.now() < until) {
        recheckTimer = setTimeout(() => recheckFrozenExit(until), FROZEN_RECHECK_MS);
      }
    };

    const timeOut = () => settle({ error: new ValidationError('La ejecución del script excedió el timeout permitido') });

    /**
     * El plazo cuenta el tiempo activo (sin el congelado) menos el que los procesos
     * pasaron esperando núcleo: dormir o despertar a ratos es cosa del script. Si llega
     * al tope de reloj (`wallMs`) sin agotar su plazo, la culpa es de la máquina cuando
     * más de la mitad fue espera; si no, del script.
     */
    function watchCpu() {
      const base = readUsage(pids)?.queuedMs ?? 0;
      let activeMs = 0;
      let queuedMs = 0;
      let misses = 0;
      const arm = (ms) => deadline.set(() => {
        activeMs += ms;
        const reading = readUsage(pids);
        if (reading) {
          misses = 0;
          queuedMs = Math.min(Math.max(reading.queuedMs - base, 0), activeMs);
        } else if ((misses += 1) < MAX_MISSES) {
          // Lo normal es que estén saliendo: su `close` llega antes.
          arm(Math.min(CHECK_MIN_MS, Math.max(wallMs - activeMs, 1)));
          return;
        }
        usage = { activeMs: Math.round(activeMs), queuedMs: Math.round(queuedMs) };
        const charged = activeMs - queuedMs;
        if (charged >= timeoutMs && activeMs < wallMs) timeOut();
        else if (activeMs >= wallMs) {
          if (queuedMs * 2 > activeMs) settle({ error: starved = busyError() });
          else timeOut();
        } else arm(Math.min(Math.max(timeoutMs - charged, CHECK_MIN_MS), MAX_CHECK_MS, wallMs - activeMs));
      }, ms);
      arm(timeoutMs);
    }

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
      pids.push(child.pid);
      track(child);
      child.on('close', (_code, killedBy) => onClose(child, killedBy));
      return child;
    };

    const hasStrategy = type !== 'analyze';
    let engine = null;
    try {
      // El plazo de `vm` va en reloj: si el de aquí cuenta CPU o se congela, no sirve.
      const vmTimeoutMs = onSpawn || wallMs > timeoutMs ? NO_VM_TIMEOUT_MS : timeoutMs;
      engine = launch([execPath, ...ENGINE_ARGV, type, String(vmTimeoutMs)], ['pipe', 'pipe', 'ignore', hasStrategy ? 'pipe' : 'ignore'], uid === undefined ? undefined : uid + ENGINE_UID_OFFSET);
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
        if (wallMs > timeoutMs) watchCpu();
        else deadline.set(timeOut, timeoutMs);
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

    if (!outcome) deadline.set(() => settle({ error: notStarted('arranque') }), BOOT_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort);
    if (signal?.aborted) onAbort();
    if (outcome) return;
    onState?.('started');
    onSpawn?.({
      pids: () => [...alive].map(({ pid }) => pid),
      pause() {
        if (outcome || frozen) return;
        frozen = true;
        signalAll('SIGSTOP');
        deadline.pause();
        if (maxFrozenMs !== null) {
          frozenSince = performance.now();
          frozenTimer = setTimeout(() => settle({ error: starved = busyError() }), Math.max(0, maxFrozenMs - frozenMs));
        }
        onState?.('frozen');
      },
      resume() {
        if (outcome || !frozen) return;
        frozen = false;
        if (maxFrozenMs !== null) {
          clearTimeout(frozenTimer);
          frozenMs += performance.now() - frozenSince;
        }
        deadline.resume();
        signalAll('SIGCONT');
        onState?.('resumed');
      },
      // SIGKILL también mata a un proceso congelado.
      requeue() {
        settle({ error: new RunnerRequeueError() });
        finish();
      },
    });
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
 * `governor`: cuántos trabajos de los carriles `governed` pueden avanzar a la vez
 * (governor.js). Los que sobran se congelan, empezando por el más reciente.
 * `readUsage`: de dónde sale el tiempo en cola de cada trabajo (readJobUsage).
 * `isStopped(pid)`: si un proceso está parado de verdad (isProcessStopped).
 * `onJobEnd({ lane, type, outcome, activeMs, queuedMs })`: al acabar cada trabajo con
 * plazo sin reloj; `outcome` es 'ok', el código o el motivo del error.
 */
function createRunner({
  lanes = LANES, execPath = process.execPath, childUid, filterPath, withoutFilter = false,
  governor, readUsage = readJobUsage, isStopped = isProcessStopped, onJobEnd,
} = {}) {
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
  // Los de la cola vuelven a ella; a quien espera en pantalla se le dice.
  const starvedError = (lane) => {
    const message = 'La máquina está muy ocupada y el script no ha podido terminar. Vuelve a lanzarlo más tarde.';
    return lane === 'batch' ? new RunnerRequeueError(message) : new RunnerUnavailableError(message, null, 'busy');
  };
  const governed = []; // trabajos que se pueden congelar, del más antiguo al más reciente
  const isGoverned = (lane) => Boolean(governor && lanes[lane].governed);

  function next(lane) {
    const state = states.get(lane);
    const allowed = () => !isGoverned(lane) || lanes[lane].slots - state.freeSlots.length < governor.slots();
    while (state.freeSlots.length && state.queue.length && allowed()) {
      // Las validaciones duran 1,5 s y los backtests en pantalla, hasta 8: detrás
      // de varios agotarían su espera.
      const short = state.queue.findIndex((entry) => entry.type !== 'backtest');
      const [entry] = state.queue.splice(Math.max(short, 0), 1);
      entry.start(state.freeSlots.pop());
    }
  }

  function regulate() {
    const slots = governor.slots();
    governed.forEach((job, index) => (index < slots ? job.resume() : job.pause()));
    Object.keys(lanes).filter(isGoverned).forEach(next);
  }
  governor?.onChange(regulate);
  governor?.onShed(() => governed.at(-1)?.requeue());

  /** runProcesses de un carril regulado. */
  async function runGoverned(options) {
    let control;
    try {
      return await runProcesses({
        ...options,
        onSpawn(job) {
          control = job;
          governed.push(control);
          regulate();
        },
      });
    } finally {
      if (control) governed.splice(governed.indexOf(control), 1);
      regulate();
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
   * nunca hay más resultados en memoria que huecos. `onState`: ver runProcesses.
   */
  async function run({ type, lane, timeoutMs, bytes, readBody, deliver, signal, onState }) {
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
        const line = await (isGoverned(lane) ? runGoverned : runProcesses)({
          execPath, filterPath, type, body, timeoutMs, wallMs: maxWallMs(lanes[lane], timeoutMs), maxFrozenMs: lanes[lane].maxFrozenMs ?? null,
          busyError: () => starvedError(lane), readUsage, isStopped,
          nice, killFirst, uid, signal, onState, onEnd: onJobEnd && ((info) => onJobEnd({ lane, type, ...info })),
        }).catch((error) => {
          // Solo la cola vuelve a lanzar lo soltado; a quien espera la respuesta (un agente) se le dice.
          throw error instanceof RunnerRequeueError && lane !== 'batch' ? starvedError(lane) : error;
        });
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

  /**
   * Huecos de la cola: los que deja usar ahora el regulador (`slots`) y cuántos de
   * ellos no ocupa nadie, ni en marcha, ni congelado, ni esperando (`freeSlots`).
   * Null sin regulador.
   */
  function batchRoom() {
    if (!governor || !lanes.batch) return { slots: null, freeSlots: null };
    const slots = governor.slots();
    const taken = lanes.batch.slots - states.get('batch').freeSlots.length + states.get('batch').queue.length;
    return { slots, freeSlots: Math.max(0, slots - taken) };
  }

  // Los dos procesos de cada trabajo: motor y estrategia.
  return { findIsolationFault, run, batchRoom, batchPids: () => governed.flatMap((job) => job.pids()) };
}

module.exports = {
  LANES, MAX_CANDLES, MAX_LIST_LENGTH, MAX_REQUEST_BYTES, RESULT_LIMITS, UNSUPPORTED_TYPE,
  assertJob, assertSafeResult, createRunner, isProcessStopped, lanesWithBatchSlots, maxWallMs, parseResult, readProcessUsage,
};
