/**
 * Comprueba desde dentro que el proceso de la estrategia está aislado: run-job.js lo
 * lanza igual que a ella, pero con este fichero. Sale con 0 si el kernel niega todo lo
 * que debe; si no, escribe qué ha quedado abierto.
 */
const dgram = require('node:dgram');
const net = require('node:net');

/** Código de error de la primera señal de fallo, o null si funciona. */
const errorOf = (emitter, ...doneEvents) => new Promise((resolve) => {
  emitter.once('error', ({ code }) => resolve(code));
  for (const event of doneEvents) emitter.once(event, () => resolve(null));
});

async function main() {
  const open = [];
  const check = (name, code) => { if (code !== 'EPERM') open.push(`${name} (${code ?? 'permitido'})`); };

  check('conectar por TCP', await errorOf(net.connect({ host: '127.0.0.1', port: 1 }), 'connect'));
  check('escuchar por TCP', await errorOf(net.createServer().listen({ host: '127.0.0.1', port: 0 }), 'listening'));
  check('sockets abstractos', await errorOf(net.connect({ path: '\0strategy-probe' }), 'connect'));
  const udp = dgram.createSocket('udp4');
  const udpError = errorOf(udp, 'listening');
  udp.bind({ address: '127.0.0.1', port: 0 });
  check('UDP', await udpError);
  let killError = null;
  try { process.kill(process.pid, 0); } catch ({ code }) { killError = code; }
  check('mandar señales', killError);

  process.stdout.write(open.join(', '), () => process.exit(open.length ? 1 : 0));
}

main();
