/**
 * Lanza cada trabajo en un proceso hijo nuevo, con carriles independientes.
 * Lo usan los contenedores del ejecutor (server.js) y el modo `embedded`
 * (client.js). Sin dependencias de npm: el contenedor solo lleva acorn, que usan
 * los hijos `analyze`.
 */
const fs = require('node:fs');
const path = require('node:path');
const { isUtf8 } = require('node:buffer');
const { randomInt } = require('node:crypto');
const { spawn } = require('node:child_process');
const { setImmediate: yieldLoop } = require('node:timers/promises');
const {
  JobAbortedError, RunnerRequeueError, RunnerUnavailableError, ValidationError,
} = require('../errors/app-error');

const MB = 1024 * 1024;
const MAX_REQUEST_BYTES = 32 * MB;
const MAX_TIMEOUT_MS = 15 * 60_000;
const BOOT_TIMEOUT_MS = 15_000;
// El plazo de `vm` es reloj de pared: si el del trabajo cuenta CPU o se puede
// congelar, lo corta solo este proceso. Es el máximo que admite.
const NO_VM_TIMEOUT_MS = 2 ** 31 - 1;

// `bytes`: tamaño del texto. `memory`: lo que ocuparía ya interpretado, según
// assertSafeResult. Un backtest de 20.000 velas con los 13 indicadores en
// pantalla mide 27 MB y se estima en 72 MB. `validate` devuelve una señal;
// `indicator`, una muestra; `analyze`, los slugs que usa un código.
const RESULT_LIMITS = {
  validate: { bytes: 1 * MB, memory: 4 * MB },
  indicator: { bytes: 4 * MB, memory: 16 * MB },
  analyze: { bytes: 1 * MB, memory: 4 * MB },
  backtest: { bytes: 32 * MB, memory: 160 * MB },
};
const MAX_CANDLES = 20_000;
// Operaciones: como mucho, una salida parcial y un cierre en cada vela.
const MAX_LIST_LENGTH = (2 * MAX_CANDLES) + 1;
const MAX_JSON_DEPTH = 32;
const MAX_SHAPES = 5_000;
const MAX_NUMBER_LENGTH = 32; // JSON.stringify no pasa de 25
const MAX_DISTINCT_STRINGS = 100_000;

// Cuerpos en memoria, en cola o en marcha. El tope por carril deja siempre
// sitio para una petición máxima de otro.
const MAX_PENDING_BYTES = 128 * MB;
const MAX_LANE_PENDING_BYTES = 96 * MB;

// `killFirst`: si falta memoria, el kernel elige a estos hijos antes que al
// ejecutor, que puede ocupar más que ellos con los datos y resultados de todos.
// `governed`: cede el paso al resto de la máquina (governor.js).
// `maxWallFactor`: el plazo cuenta la CPU recibida y no el reloj, hasta tantas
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

const CHILD_PATH = path.join(__dirname, 'child.js');
// Conexiones y ficheros de cada hijo. Node arranca con unos 17.
const MAX_CHILD_DESCRIPTORS = 32;
// `ulimit` baja también el límite duro, que sin privilegios no se puede subir.
// La prioridad se fija aquí: el padre no puede cambiar la de otro usuario.
// `env -i`: algunos sh añaden variables. Los `exec` conservan el pid.
// Subir el propio oom_score_adj no exige privilegios.
// `ulimit -t`: si este proceso muere sin matar al hijo (fuera de Docker), lo hace
// el kernel. Con holgura: aquí se corta antes, y varios hilos gastan más CPU que reloj.
const cpuLimitSeconds = (timeoutMs) => Math.ceil((timeoutMs * 3) / 1_000) + 30;
const launcher = (nice, killFirst, timeoutMs) => ['-c', `${killFirst ? 'echo 1000 > /proc/self/oom_score_adj; ' : ''}ulimit -n ${MAX_CHILD_DESCRIPTORS} && ulimit -t ${cpuLimitSeconds(timeoutMs)} && exec nice -n ${nice} env -i "$@"`, 'sh'];
const CHILD_ARGV = [
  '--permission',
  `--allow-fs-read=${__dirname}`,
  `--allow-fs-read=${require.resolve('../services/strategy-engine.core')}`,
  `--allow-fs-read=${require.resolve('../services/indicator-library')}`,
  `--allow-fs-read=${require.resolve('../services/lab/indicator-usage')}`,
  `--allow-fs-read=${path.dirname(require.resolve('acorn/package.json'))}`,
  '--max-old-space-size=256',
  // node:sqlite abre ficheros sin consultar --permission (Node 22 y 24).
  '--no-experimental-sqlite',
  '--disable-sigusr1',
  // Menos hilos por hijo: pids_limit del contenedor los cuenta todos.
  '--v8-pool-size=1',
  CHILD_PATH,
];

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

const tooLarge = (type) => new ValidationError(
  `El resultado del script supera el máximo de ${RESULT_LIMITS[type].bytes / MB} MB`,
);
const unreadable = () => new ValidationError('El script devolvió un resultado que no se puede leer');

const tooComplex = (reason) => new ValidationError(`El resultado del script es demasiado complejo: ${reason}`);

// Semilla por proceso: un script no puede preparar cadenas que colisionen.
const HASH_SEED = randomInt(2 ** 31);
const HASH_SLOTS = 2 ** 20;
// Cuánto revisa assertSafeResult antes de ceder el turno.
const SCAN_SLICE = 256 * 1024;
const mix = (hash, value) => Math.imul(hash ^ value, 0x01000193);

/** Apunta un hash y dice si es la primera vez que aparece. */
function isNew(seen, hash) {
  const slot = (hash ^ (hash >>> 15)) & (HASH_SLOTS - 1);
  if (seen[slot]) return false;
  seen[slot] = 1;
  return true;
}

/**
 * Longitud de la secuencia de escape en `i` si es la que escribe
 * JSON.stringify, o 0. Admitir otras dejaría disfrazar claves: "\\u0039" es "9".
 */
function canonicalEscape(buffer, i) {
  const code = buffer[i + 1];
  if (code !== 0x75) return '"\\bfnrt'.includes(String.fromCharCode(code)) ? 2 : 0;
  const hex = buffer.toString('latin1', i + 2, i + 6);
  return /^(00[01][0-9a-f]|d[89a-f][0-9a-f]{2})$/.test(hex) ? 6 : 0;
}

/**
 * Recorre los bytes de un resultado sin crear objetos y estima la memoria que
 * ocuparía al interpretarlo, con los costes medidos en V8. Solo admite JSON
 * compacto y canónico, como el de JSON.stringify: así cada valor tiene una
 * única escritura y lo que se cuenta aquí es lo que luego se crea.
 * Devuelve la estimación en bytes.
 *
 * Cede el turno cada SCAN_SLICE: en el servidor, las coberturas corren en este mismo
 * proceso. Hasta que termina, el resultado no se puede usar. Al abortar `signal`,
 * JobAbortedError.
 */
async function assertSafeResult(buffer, type, { maxMemory = Infinity, signal } = {}) {
  const limits = RESULT_LIMITS[type];
  if (buffer.length > limits.bytes) throw tooLarge(type);
  if (!isUtf8(buffer)) throw unreadable();

  const memoryLimit = Math.min(limits.memory, maxMemory);
  const seenStrings = new Uint8Array(HASH_SLOTS);
  const seenShapes = new Uint8Array(HASH_SLOTS);
  // Por nivel abierto: elementos y, en los objetos, hash de sus claves en orden.
  const lengths = new Uint32Array(MAX_JSON_DEPTH + 2);
  const shapes = new Int32Array(MAX_JSON_DEPTH + 2);
  const keys = Array.from({ length: MAX_JSON_DEPTH + 2 }, () => []);
  let literal = 0;
  let memory = 0;
  let strings = 0;
  let shapeCount = 0;
  let depth = 0;
  let sliceEnd = SCAN_SLICE;
  const pause = async (i) => {
    sliceEnd = i + SCAN_SLICE;
    await yieldLoop();
    if (signal?.aborted) throw new JobAbortedError();
  };
  for (let i = 0; i < buffer.length; i += 1) {
    if (i >= sliceEnd) await pause(i);
    const byte = buffer[i];
    if (byte === 0x22) {
      literal = 0;
      const start = i + 1;
      let hash = HASH_SEED;
      let wide = false;
      for (i = start; i < buffer.length && buffer[i] !== 0x22; i += 1) {
        if (i >= sliceEnd) await pause(i);
        hash = mix(hash, buffer[i]);
        if (buffer[i] >= 0x80) wide = true;
        else if (buffer[i] === 0x5c) {
          const length = canonicalEscape(buffer, i);
          if (!length) throw unreadable();
          if (length === 6) wide = true;
          for (let k = 1; k < length; k += 1) hash = mix(hash, buffer[i + k]);
          i += length - 1;
        }
      }
      const size = 32 + ((i - start) * (wide ? 2 : 1));
      if (buffer[i + 1] === 0x3a) {
        // Una clave numérica crea una tabla aparte, de hasta 313 bytes.
        if (buffer[start] >= 0x30 && buffer[start] <= 0x39) memory += 320;
        // Cada orden nuevo de claves crea una estructura interna.
        shapes[depth] = mix(shapes[depth], hash);
        if (isNew(seenShapes, shapes[depth])) {
          // Repetir claves es lento de interpretar y JSON.stringify no lo hace.
          // Basta mirarlo la primera vez que aparece cada secuencia.
          if (keys[depth].includes(hash)) throw unreadable();
          shapeCount += 1;
          memory += 400 + size;
        }
        keys[depth].push(hash);
      } else {
        memory += size;
        if (isNew(seenStrings, hash)) strings += 1;
      }
    } else if (byte === 0x2c) {
      literal = 0;
      lengths[depth] += 1;
      // Con muchas claves, los objetos pasan a una tabla más cara.
      memory += lengths[depth] > 64 && shapes[depth] !== 0 ? 96 : 24;
    } else if (byte === 0x5b || byte === 0x7b) {
      literal = 0;
      memory += 88;
      depth += 1;
      keys[depth] = [];
      lengths[depth] = 1;
      shapes[depth] = byte === 0x7b ? HASH_SEED : 0;
    } else if (byte === 0x5d || byte === 0x7d) {
      literal = 0;
      depth -= 1;
    } else if (byte !== 0x3a) {
      // Números y literales.
      literal += 1;
      if (byte <= 0x20 || literal > MAX_NUMBER_LENGTH) throw unreadable();
    }
    if (depth < 0) throw unreadable();
    if (depth > MAX_JSON_DEPTH) throw tooComplex(`tiene más de ${MAX_JSON_DEPTH} niveles anidados`);
    if (lengths[depth] > MAX_LIST_LENGTH) throw tooComplex(`una lista tiene más de ${MAX_LIST_LENGTH} elementos`);
    if (shapeCount > MAX_SHAPES) throw tooComplex(`usa más de ${MAX_SHAPES} combinaciones de claves distintas`);
    if (strings > MAX_DISTINCT_STRINGS) throw tooComplex(`tiene más de ${MAX_DISTINCT_STRINGS} textos distintos`);
    if (memory > memoryLimit) {
      throw tooComplex(`ocuparía más de ${Math.round(memoryLimit / MB)} MB de memoria, el máximo para este trabajo`);
    }
  }
  return memory;
}

/** Interpreta lo que ya pasó por assertSafeResult. */
function parseResult(buffer) {
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    throw unreadable();
  }
}

// El kernel da siempre los tiempos de /proc en centésimas.
const TICK_MS = 10;
const IDLE_CHECK_MS = 200;
const IDLE_CHECKS = 5;
const MAX_CHECK_MS = 5_000;

/**
 * CPU que ha gastado un proceso y si alguno de sus hilos quiere más: corriendo,
 * esperando turno (R) o disco (D). Null si no se puede leer.
 */
function readProcessUsage(pid) {
  // El nombre va entre paréntesis y puede llevar espacios.
  const fields = (file) => {
    const text = fs.readFileSync(file, 'latin1');
    return text.slice(text.lastIndexOf(')') + 2).split(' ');
  };
  try {
    const stat = fields(`/proc/${pid}/stat`);
    const states = fs.readdirSync(`/proc/${pid}/task`).map((tid) => fields(`/proc/${pid}/task/${tid}/stat`)[0]);
    return {
      cpuMs: (Number(stat[11]) + Number(stat[12])) * TICK_MS,
      isWaiting: states.some((state) => state === 'R' || state === 'D'),
    };
  } catch {
    return null;
  }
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

/**
 * Resuelve con la primera línea que escribe el hijo, sin interpretarla, cuando
 * el proceso ya no existe. Usa tuberías y no el canal IPC de `fork`: Node
 * acumula los mensajes IPC sin límite antes de entregarlos.
 * `onSpawn` recibe el mando para congelar, seguir o soltar al hijo. `onState`,
 * lo que le pasa: 'started', 'frozen' o 'resumed'. `wallMs`: ver maxWallMs.
 */
function runChild({
  execPath, type, body, timeoutMs, wallMs, busyError, readUsage, nice, killFirst, uid, signal, onSpawn, onState,
}) {
  return new Promise((resolve, reject) => {
    let child;
    let outcome = null;
    let started = false;
    let chunks = [];
    let size = 0;
    let frozen = false;
    const deadline = createDeadline();

    // Un SIGKILL antes de la primera salida del hijo ocurre antes de que corra
    // código del usuario (arranque), así que no se achaca al script: 'unreachable'.
    // Solo se marca 'killed' al hijo que ya empezó (ver `close` más abajo).
    const notStarted = (cause) => new RunnerUnavailableError(
      'No se pudo ejecutar el script', { cause }, cause === 'SIGKILL' ? 'killed' : 'unreachable',
    );
    const finish = () => {
      deadline.clear();
      signal?.removeEventListener('abort', onAbort);
      runningChildren.delete(child);
      if (outcome.error) reject(outcome.error);
      else resolve(outcome.line);
    };
    /** Fija el resultado y mata al hijo; `close` lo entrega. */
    const settle = (value) => {
      if (outcome) return;
      outcome = value;
      chunks = [];
      deadline.clear();
      child.kill('SIGKILL');
      child.stdout?.destroy();
    };
    const onAbort = () => settle({ error: notStarted('cancelado') });
    const timeOut = () => settle({ error: new ValidationError('La ejecución del script excedió el timeout permitido') });

    /**
     * Vigila el plazo en CPU. Si el hijo no gasta y ninguno de sus hilos quiere
     * CPU, duerme porque quiere: se le aplica el reloj. Si la quiere y no se la
     * dan, sigue hasta `wallMs`, y entonces la culpa es de la máquina.
     */
    function watchCpu() {
      const base = readUsage(child.pid)?.cpuMs ?? 0;
      let activeMs = 0;
      let lastCpu = null;
      let idle = 0;
      const arm = (ms) => deadline.set(() => {
        activeMs += ms;
        const usage = readUsage(child.pid);
        const used = usage ? usage.cpuMs - base : activeMs;
        idle = usage && !usage.isWaiting && used === lastCpu ? idle + 1 : 0;
        lastCpu = used;
        if (used >= timeoutMs || idle >= IDLE_CHECKS) timeOut();
        else if (activeMs >= wallMs) settle({ error: busyError() });
        else {
          const next = usage.isWaiting ? Math.min(MAX_CHECK_MS, timeoutMs - used) : 0;
          arm(Math.min(Math.max(next, IDLE_CHECK_MS), wallMs - activeMs));
        }
      }, ms);
      arm(timeoutMs);
    }

    try {
      child = spawn('/bin/sh', [...launcher(nice, killFirst, timeoutMs), execPath, ...CHILD_ARGV, type, String(onSpawn || wallMs > timeoutMs ? NO_VM_TIMEOUT_MS : timeoutMs)], {
        cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'ignore'],
        // Al cambiar de usuario, Node vacía también los grupos suplementarios.
        ...(uid === undefined ? {} : { uid, gid: uid }),
      });
    } catch (error) {
      reject(notStarted(error.code));
      return;
    }
    runningChildren.add(child);
    child.on('error', (error) => {
      settle({ error: notStarted(error.code) });
      // Sin proceso no habrá `close` (p. ej. EMFILE, que tampoco crea tuberías).
      if (child.pid === undefined) finish();
    });
    if (child.pid === undefined) return;

    child.on('close', (_code, killedBy) => {
      // Congelado no hace nada: quien lo mata es el kernel, por la memoria.
      if (frozen && killedBy === 'SIGKILL') settle({ error: new RunnerRequeueError() });
      else if (!started) settle({ error: notStarted('arranque') });
      // Esa señal no es nuestra: la manda el kernel al faltar memoria.
      else if (killedBy === 'SIGKILL') settle({ error: notStarted('SIGKILL') });
      else settle({ error: new ValidationError('El script terminó sin devolver un resultado (¿memoria agotada?)') });
      finish();
    });
    child.stdin.on('error', () => {}); // el hijo puede morir sin leer la entrada
    child.stdout.on('error', () => {}); // le sigue `close`
    child.stdout.on('data', (chunk) => {
      if (outcome) return;
      // El código de usuario no ha llegado aún: lo primero es el aviso de child.js.
      if (!started) {
        started = true;
        if (wallMs > timeoutMs) watchCpu();
        else deadline.set(timeOut, timeoutMs);
        child.stdin.end(body);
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

    deadline.set(() => settle({ error: notStarted('arranque') }), BOOT_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort);
    if (signal?.aborted) onAbort();
    if (!outcome) onState?.('started');
    onSpawn?.({
      pid: child.pid,
      pause() {
        if (outcome || frozen) return;
        frozen = true;
        child.kill('SIGSTOP');
        deadline.pause();
        onState?.('frozen');
      },
      resume() {
        if (outcome || !frozen) return;
        frozen = false;
        deadline.resume();
        child.kill('SIGCONT');
        onState?.('resumed');
      },
      // SIGKILL también mata a un proceso congelado.
      requeue: () => settle({ error: new RunnerRequeueError() }),
    });
  });
}

/**
 * `lanes`: carriles que atiende. Rechaza los demás en vez de mezclarlos.
 * `childUid`: con él, cada hueco ejecuta a sus hijos con un usuario propio
 * (childUid, childUid + 1…), que no alcanza a este proceso ni a los de otros
 * huecos. Exige ser root. Sin él (modo `embedded`), los hijos comparten usuario
 * con este proceso y solo los contiene --permission.
 * `governor`: cuántos hijos de los carriles `governed` pueden avanzar a la vez
 * (governor.js). Los que sobran se congelan, empezando por el más reciente.
 * `readUsage`: de dónde sale la CPU de cada hijo.
 */
function createRunner({ lanes = LANES, execPath = process.execPath, childUid, governor, readUsage = readProcessUsage } = {}) {
  let slotCount = 0;
  const states = new Map(Object.entries(lanes).map(([name, { slots }]) => {
    const freeSlots = Array.from({ length: slots }, () => slotCount++);
    return [name, { freeSlots, queue: [], pendingBytes: 0 }];
  }));
  let pendingBytes = 0;
  const busy = () => new RunnerUnavailableError('El ejecutor de estrategias está ocupado');
  // Los de la cola vuelven a ella; a quien espera en pantalla se le dice.
  const starvedError = (lane) => {
    const message = 'La máquina está muy ocupada y el script no ha podido terminar. Vuelve a lanzarlo más tarde.';
    return lane === 'batch' ? new RunnerRequeueError(message) : new RunnerUnavailableError(message, null, 'busy');
  };
  const governed = []; // hijos que se pueden congelar, del más antiguo al más reciente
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
    governed.forEach((child, index) => (index < slots ? child.resume() : child.pause()));
    Object.keys(lanes).filter(isGoverned).forEach(next);
  }
  governor?.onChange(regulate);
  governor?.onShed(() => governed.at(-1)?.requeue());

  /** runChild de un carril regulado. */
  async function runGoverned(options) {
    let control;
    try {
      return await runChild({
        ...options,
        onSpawn(child) {
          control = child;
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
   * nunca hay más resultados en memoria que huecos. `onState`: ver runChild.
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
        const uid = childUid === undefined ? undefined : childUid + slot;
        const { nice, killFirst } = lanes[lane];
        const line = await (isGoverned(lane) ? runGoverned : runChild)({
          execPath, type, body, timeoutMs, wallMs: maxWallMs(lanes[lane], timeoutMs), busyError: () => starvedError(lane), readUsage,
          nice, killFirst, uid, signal, onState,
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

  return { run, batchPids: () => governed.map(({ pid }) => pid) };
}

module.exports = {
  LANES, MAX_CANDLES, MAX_LIST_LENGTH, MAX_REQUEST_BYTES, RESULT_LIMITS, UNSUPPORTED_TYPE,
  assertJob, assertSafeResult, createRunner, lanesWithBatchSlots, maxWallMs, parseResult,
};
