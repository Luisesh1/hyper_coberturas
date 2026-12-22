/**
 * Suplanta al motor para probar qué hacen el ejecutor y el servidor principal con
 * una salida hostil: escribe el resultado de la expresión `payload.output`.
 * `node --test` también carga este fichero: sin el argumento no hace nada.
 */
const fs = require('node:fs');

if (process.argv[2] === 'engine') {
  fs.writeSync(1, 'ready\n');
  const { output } = JSON.parse(fs.readFileSync(0, 'utf8'));
  let rest = Buffer.from(new Function('req', `return ${output}`)(require));
  while (rest.length) {
    try { rest = rest.subarray(fs.writeSync(1, rest)); } catch (error) { if (error.code !== 'EAGAIN') throw error; }
  }
  setInterval(() => {}, 1_000); // lo mata el ejecutor
}
