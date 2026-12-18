/**
 * Ajusta los backtests de la cola (`batch`) a lo que la máquina tenga libre:
 *
 *   normal  los huecos configurados
 *   ahorro  uno
 *   espera  ninguno: los que estén en marcha se congelan
 *
 * Solo decide cuántos caben (`slots`); quien congela es run-job.js. Mira la
 * máquina entera, no el contenedor. `live` e `interactive` no pasan por aquí.
 */
const fs = require('node:fs');
const os = require('node:os');

const MB = 1024 * 1024;

const DEFAULTS = {
  maxSlots: 1,
  // Memoria que se deja libre para el resto de la máquina.
  reserveBytes: 512 * MB,
  // Lo más que llega a ocupar un backtest: 256 MB de datos y lo propio de Node.
  // Uno de 20.000 velas con SQZMOM mide 163 MB.
  jobBytes: 320 * MB,
  // `some avg10` de la CPU: % del tiempo en que alguna tarea espera turno. En el
  // servidor, compartido con unos 30 contenedores, ronda el 20 % sin que nadie
  // lo note. `full` no existe para la CPU de la máquina: siempre vale 0.
  cpuSave: 40,
  cpuWait: 70,
  // `full avg10` de la memoria: todo parado a la vez esperando páginas. `some`
  // sube con que un solo contenedor apure su propio límite.
  memorySave: 5,
  memoryWait: 20,
  // Para acelerar hay que bajar del umbral con holgura y mantenerse.
  cpuMargin: 5,
  memoryMarginBytes: 32 * MB,
  calmMs: 15_000,
  // Congelar no libera memoria: si sigue bajando, o no vuelve, se suelta uno.
  fallingMs: 30_000,
  fallingBytes: 16 * MB,
  memoryGiveUpMs: 10 * 60_000,
  // Si la CPU la ocupan otros durante horas, uno avanza a ratos.
  turnEveryMs: 5 * 60_000,
  turnMs: 60_000,
  // El kernel actualiza avg10 cada 2 s.
  sampleMs: 2_000,
};

const NORMAL = 0;
const SAVE = 1;
const WAIT = 2;
const MODES = ['normal', 'ahorro', 'espera'];

const attempt = (read) => {
  try { return read() ?? null; } catch { return null; }
};
const matchNumber = (text, pattern) => {
  const found = text.match(pattern);
  return found ? Number(found[1]) : null;
};
const readText = (file) => fs.readFileSync(file, 'utf8');

const parseAvailableMemory = (text) => {
  const kilobytes = matchNumber(text, /^MemAvailable:\s+(\d+) kB/m);
  return kilobytes === null ? null : kilobytes * 1024;
};
const parsePressure = (text, kind) => matchNumber(text, new RegExp(`^${kind} avg10=([\\d.]+)`, 'm'));

const readMachineMemory = () => parseAvailableMemory(readText('/proc/meminfo'));

/**
 * Sin /proc/pressure (kernel sin PSI), carga por núcleo a escala: una tarea por
 * núcleo es un 50 %. Es de 1 minuto: reacciona más tarde.
 * `cores`: los de la máquina; os.availableParallelism() daría los del contenedor.
 */
function readMachinePressure({ readFile = readText, cores = os.cpus().length } = {}) {
  const read = (file, kind) => attempt(() => parsePressure(readFile(file), kind));
  const cpu = read('/proc/pressure/cpu', 'some')
    ?? attempt(() => Math.min(100, (parseFloat(readFile('/proc/loadavg')) / cores) * 50));
  return { cpu, memory: read('/proc/pressure/memory', 'full') ?? 0 };
}

/** Memoria propia de esos procesos, sin las páginas de código que comparten. */
function readProcessMemory(pids) {
  return pids.reduce((total, pid) => total
    + ((attempt(() => matchNumber(readText(`/proc/${pid}/status`), /^RssAnon:\s+(\d+) kB/m)) ?? 0) * 1024), 0);
}

function createGovernor({
  readMemory = readMachineMemory,
  readPressure = readMachinePressure,
  readOwnMemory = () => 0,
  now = () => performance.now(),
  config = {},
} = {}) {
  const settings = { ...DEFAULTS, ...config };
  // Más tiempo sin muestras es un parón de este proceso: no se sabe qué pasó.
  const maxGapMs = 3 * settings.sampleMs;
  let level = null;
  let reason = 'Sin lecturas todavía';
  let calmSince = null;
  let waited = 0; // ms parado desde el último turno o rato largo de margen
  let ran = 0; // ms seguidos con algún hueco
  let turnUntil = null;
  let wasShort = false; // faltó memoria en algún momento de `waited`
  let mark = null; // { at, available, low } con que comparar si la memoria baja
  let lastTime = null;
  let onChange = () => {};
  let onShed = () => {};
  let timer = null;

  /** Nivel que piden las lecturas. `margin`: 0 para frenar, 1 para acelerar. */
  function assess({ available, own, cpu, memory }, margin) {
    const megabytes = `${Math.round((available ?? 0) / MB)} MB libres`;
    const spare = available === null ? null : available - (margin * settings.memoryMarginBytes) - settings.reserveBytes;
    // Cuenta también lo que ya ocupan los backtests: no se frenan a sí mismos.
    const fits = spare === null ? null : Math.floor((spare + own) / settings.jobBytes);
    const cpuNow = cpu === null ? null : cpu + (margin * settings.cpuMargin);
    const cpuText = `CPU ocupada: presión del ${Math.round(cpu ?? 0)} %`;

    if (spare !== null && (spare < 0 || fits < 1)) {
      return { level: WAIT, short: true, reason: `Falta memoria: ${megabytes} y hay que dejar ${Math.round(settings.reserveBytes / MB)} MB al resto` };
    }
    if (memory !== null && memory >= settings.memoryWait) {
      return { level: WAIT, short: true, reason: `Falta memoria: la máquina pasa el ${Math.round(memory)} % del tiempo parada por ella` };
    }
    if (cpuNow !== null && cpuNow >= settings.cpuWait) return { level: WAIT, reason: cpuText };
    if (fits === 1) return { level: SAVE, reason: `Memoria justa: ${megabytes}, solo cabe un backtest` };
    if (memory !== null && memory >= settings.memorySave) return { level: SAVE, reason: 'Memoria justa: la máquina se para a ratos por ella' };
    if (cpuNow !== null && cpuNow >= settings.cpuSave) return { level: SAVE, reason: cpuText };
    if (fits === null || cpuNow === null) return { level: SAVE, reason: 'No se puede leer el estado de la máquina' };
    return { level: NORMAL, reason: 'La máquina tiene margen' };
  }

  /** Frenar es inmediato; acelerar, de un nivel en uno y tras `calmMs` de margen. */
  function updateLevel(reading, time) {
    const strict = assess(reading, 0);
    const relaxed = assess(reading, 1);
    if (level === null || strict.level >= level) {
      level = strict.level;
      reason = strict.reason;
      calmSince = null;
    } else if (relaxed.level >= level) {
      reason = relaxed.reason;
      calmSince = null;
    } else {
      calmSince ??= time;
      if (time - calmSince >= settings.calmMs) {
        level -= 1;
        calmSince = time;
      }
      reason = relaxed.level < level ? 'La máquina vuelve a tener margen; se confirma antes de acelerar' : relaxed.reason;
    }
    return level === WAIT && Boolean(strict.short);
  }

  /**
   * Cuánto llevan parados los backtests. Una lectura suelta, buena o mala, no pone
   * la cuenta a cero: solo un turno entero o el mismo tiempo seguido en marcha.
   */
  function updateWaited(elapsed) {
    if (slots() > 0) {
      ran += elapsed;
      if (ran < settings.turnMs) return;
      waited = 0;
      wasShort = false;
    } else {
      ran = 0;
      waited += elapsed;
    }
  }

  function updateTurn(short, time) {
    if (level !== WAIT || short || (turnUntil !== null && time >= turnUntil)) turnUntil = null;
    else if (turnUntil === null && waited >= settings.turnEveryMs) turnUntil = time + settings.turnMs;
  }

  /**
   * Si la memoria baja mientras falta: nuevo mínimo tras `fallingMs` faltando sin
   * parar, sin recuperar lo que había al empezar a faltar. Con memoria de sobra,
   * congelado por CPU, una bajada no cuenta.
   */
  function isFalling(short, available, time) {
    if (!short || available === null) {
      mark = null;
      return false;
    }
    if (mark === null || available > mark.available) mark = { at: time, available, low: available };
    const isLow = available < mark.low;
    mark.low = Math.min(mark.low, available);
    return isLow && time - mark.at >= settings.fallingMs && mark.available - available >= settings.fallingBytes;
  }

  /** Si hay que soltar un backtest para que su memoria vuelva a la máquina. */
  function mustShed(short, available, time) {
    wasShort ||= short;
    const falling = isFalling(short, available, time);
    const isStuck = level === WAIT && turnUntil === null && wasShort && waited >= settings.memoryGiveUpMs;
    if (!falling && !isStuck) return false;
    if (isStuck) {
      waited = 0;
      wasShort = short;
    }
    mark = available === null || !short ? null : { at: time, available, low: available };
    return true;
  }

  function slots() {
    if (level === NORMAL) return settings.maxSlots;
    if (level === WAIT) return turnUntil === null ? 0 : 1;
    return 1;
  }

  const mode = () => MODES[level ?? SAVE];

  function sample() {
    const time = now();
    const elapsed = lastTime === null ? 0 : time - lastTime;
    lastTime = time;
    if (elapsed > maxGapMs) {
      calmSince = null;
      mark = null;
    }
    const pressure = attempt(readPressure);
    const reading = {
      available: attempt(readMemory),
      own: attempt(readOwnMemory) ?? 0,
      cpu: pressure?.cpu ?? null,
      memory: pressure?.memory ?? null,
    };
    const before = { mode: mode(), slots: slots() };
    updateWaited(Math.min(elapsed, maxGapMs));
    const short = updateLevel(reading, time);
    updateTurn(short, time);
    if (mode() !== before.mode || slots() !== before.slots) onChange({ mode: mode(), reason });
    if (mustShed(short, reading.available, time)) onShed();
  }

  return {
    mode,
    slots,
    status: () => ({ mode: mode(), reason: turnUntil === null ? reason : `${reason}. Los backtests avanzan a ratos` }),
    /** Cambió el modo o los huecos. */
    onChange(fn) { onChange = fn; },
    /** Hay que soltar el backtest más reciente: congelado sigue ocupando memoria. */
    onShed(fn) { onShed = fn; },
    sample,
    start() {
      sample();
      timer ??= setInterval(sample, settings.sampleMs).unref();
    },
  };
}

/** Configuración por entorno; `null` si está apagado. Lanza si algo no es válido. */
function parseGovernorConfig({
  STRATEGY_RUNNER_GOVERNOR: enabled,
  STRATEGY_RUNNER_RESERVE: reserve,
  STRATEGY_RUNNER_CPU_SAVE: save,
  STRATEGY_RUNNER_CPU_WAIT: wait,
}) {
  if (enabled && !['on', 'off'].includes(enabled)) throw new Error(`STRATEGY_RUNNER_GOVERNOR debe ser on u off y vale "${enabled}"`);
  const percent = (name, value, fallback) => {
    if (!value) return fallback;
    if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100) {
      throw new Error(`${name} debe ser un entero de 1 a 100 y vale "${value}"`);
    }
    return Number(value);
  };
  const cpuSave = percent('STRATEGY_RUNNER_CPU_SAVE', save, DEFAULTS.cpuSave);
  const cpuWait = percent('STRATEGY_RUNNER_CPU_WAIT', wait, DEFAULTS.cpuWait);
  if (cpuSave >= cpuWait) {
    const name = wait ? 'STRATEGY_RUNNER_CPU_WAIT debe ser mayor que STRATEGY_RUNNER_CPU_SAVE' : 'STRATEGY_RUNNER_CPU_SAVE debe ser menor que STRATEGY_RUNNER_CPU_WAIT';
    throw new Error(`${name}: valen ${cpuWait} y ${cpuSave}`);
  }
  let reserveBytes = DEFAULTS.reserveBytes;
  if (reserve) {
    const [, amount, unit] = reserve.match(/^([1-9]\d*)([mg])$/i) || [];
    if (!amount) throw new Error(`STRATEGY_RUNNER_RESERVE debe ser un entero mayor que 0 con m o g y vale "${reserve}"`);
    reserveBytes = Number(amount) * (unit.toLowerCase() === 'g' ? 1024 : 1) * MB;
  }
  return enabled === 'off' ? null : { reserveBytes, cpuSave, cpuWait };
}

module.exports = {
  createGovernor, parseAvailableMemory, parseGovernorConfig, parsePressure, readMachinePressure, readProcessMemory,
};
