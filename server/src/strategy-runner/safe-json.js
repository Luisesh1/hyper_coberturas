/**
 * Límites y lectura segura del JSON que sale de un proceso no fiable. Lo usan el
 * motor con las respuestas de la estrategia, el ejecutor con el resultado del
 * motor y el servidor principal con lo que le llega del ejecutor.
 */
const { isUtf8 } = require('node:buffer');
const { randomInt } = require('node:crypto');
const { setImmediate: yieldLoop } = require('node:timers/promises');
const { JobAbortedError, ValidationError } = require('../errors/app-error');

const MB = 1024 * 1024;

// `bytes`: tamaño del texto. `memory`: lo que ocuparía ya interpretado, según
// assertSafeResult. Un backtest de 20.000 velas con los 13 indicadores en
// pantalla mide 27 MB y se estima en 72 MB. `validate` devuelve una señal;
// `indicator`, una muestra; `analyze`, los slugs que usa un código; `describe`, lo que declara.
const RESULT_LIMITS = {
  validate: { bytes: 1 * MB, memory: 4 * MB },
  indicator: { bytes: 4 * MB, memory: 16 * MB },
  analyze: { bytes: 1 * MB, memory: 4 * MB },
  describe: { bytes: 1 * MB, memory: 4 * MB },
  backtest: { bytes: 32 * MB, memory: 160 * MB },
};
const MAX_CANDLES = 20_000;
// Operaciones: cada una es una posición. Una estrategia que abre y cierra varias veces
// en cada vela puede pasar de aquí: su resultado se rechaza, con un mensaje claro.
const MAX_LIST_LENGTH = (2 * MAX_CANDLES) + 1;
const MAX_JSON_DEPTH = 32;
const MAX_SHAPES = 5_000;
const MAX_NUMBER_LENGTH = 32; // JSON.stringify no pasa de 25
const MAX_DISTINCT_STRINGS = 100_000;

const tooLarge = (type) => new ValidationError(
  `El resultado del script supera el máximo de ${RESULT_LIMITS[type].bytes / MB} MB`,
);
const unreadable = () => new ValidationError('El script devolvió un resultado que no se puede leer');

const tooComplex = (reason) => new ValidationError(`El resultado del script es demasiado complejo: ${reason}`);

const tooDeep = () => tooComplex(`tiene más de ${MAX_JSON_DEPTH} niveles anidados`);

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
    if (depth > MAX_JSON_DEPTH) throw tooDeep();
    if (lengths[depth] > MAX_LIST_LENGTH) throw tooComplex(`una lista tiene más de ${MAX_LIST_LENGTH} elementos`);
    if (shapeCount > MAX_SHAPES) throw tooComplex(`usa más de ${MAX_SHAPES} combinaciones de claves distintas`);
    if (strings > MAX_DISTINCT_STRINGS) throw tooComplex(`tiene más de ${MAX_DISTINCT_STRINGS} textos distintos`);
    if (memory > memoryLimit) {
      throw tooComplex(`ocuparía más de ${Math.round(memoryLimit / MB)} MB de memoria, el máximo para este trabajo`);
    }
  }
  return memory;
}

/** Solo la parte de los niveles, para respuestas pequeñas: con miles, recorrerla agota la pila. */
function assertDepth(buffer) {
  let depth = 0;
  let isText = false;
  for (let i = 0; i < buffer.length; i += 1) {
    const byte = buffer[i];
    if (isText) {
      if (byte === 0x5c) i += 1;
      else if (byte === 0x22) isText = false;
    } else if (byte === 0x22) isText = true;
    else if (byte === 0x5b || byte === 0x7b) depth += 1;
    else if (byte === 0x5d || byte === 0x7d) depth -= 1;
    if (depth > MAX_JSON_DEPTH) throw tooDeep();
  }
}

/** Interpreta lo que ya pasó por assertSafeResult o assertDepth. */
function parseResult(buffer) {
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    throw unreadable();
  }
}

module.exports = {
  MAX_CANDLES, MAX_LIST_LENGTH, RESULT_LIMITS, assertDepth, assertSafeResult, parseResult, tooLarge, unreadable,
};
