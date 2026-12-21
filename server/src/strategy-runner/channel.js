/**
 * Canal entre el motor y la estrategia: una línea por mensaje sobre un socket,
 * leído y escrito de forma síncrona. Van por turnos (una pregunta, una respuesta)
 * vela a vela, y así cada vuelta cuesta decenas de microsegundos.
 */
const fs = require('node:fs');

const NEW_LINE = 0x0a;
const MAX_CHUNKS = 4_096;

/** Sin datos o sin sitio en un descriptor que no bloquea: espera 1 ms. */
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);

function retrying(operation) {
  for (;;) {
    try {
      return operation();
    } catch (error) {
      if (error.code !== 'EAGAIN') throw error;
      pause();
    }
  }
}

function createChannel(fd) {
  const buffer = Buffer.allocUnsafeSlow(64 * 1024);
  let pending = Buffer.alloc(0);

  return {
    /** La siguiente línea, o null si el otro lado cerró. Lanza `tooLong()` al pasar de `maxBytes`. */
    read({ maxBytes = Infinity, tooLong } = {}) {
      let chunks = [];
      let size = 0;
      let part = pending;
      for (;;) {
        const end = part.indexOf(NEW_LINE);
        const piece = end === -1 ? part : part.subarray(0, end);
        size += piece.length;
        if (size > maxBytes) throw tooLong();
        chunks.push(Buffer.from(piece));
        if (end !== -1) {
          pending = Buffer.from(part.subarray(end + 1));
          return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
        }
        // Miles de escrituras de un byte costarían mucha más memoria que sus datos.
        if (chunks.length > MAX_CHUNKS) chunks = [Buffer.concat(chunks, size)];
        let length;
        try {
          length = retrying(() => fs.readSync(fd, buffer));
        } catch (error) {
          if (error.code === 'ECONNRESET') return null;
          throw error;
        }
        if (length === 0) return null;
        part = buffer.subarray(0, length);
      }
    },
    /** false si el otro lado ya no está. */
    write(line) {
      let rest = Buffer.from(`${line}\n`);
      try {
        while (rest.length) rest = rest.subarray(retrying(() => fs.writeSync(fd, rest)));
        return true;
      } catch (error) {
        if (['EPIPE', 'ECONNRESET'].includes(error.code)) return false;
        throw error;
      }
    },
  };
}

module.exports = { createChannel };
