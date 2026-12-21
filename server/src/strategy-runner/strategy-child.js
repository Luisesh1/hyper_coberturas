/**
 * Proceso de la estrategia: el único que ejecuta código de usuario. Recibe del
 * motor (child.js) velas ya cerradas y contesta por el mismo socket. No tiene
 * acceso a la serie completa, a cuántas velas quedan, al resultado ni al ejecutor.
 */
const fs = require('node:fs/promises');
const os = require('node:os');
const v8 = require('node:v8');
const { createChannel } = require('./channel');
const { createStrategyHost } = require('./strategy-host');

// --permission no cubre las señales ni las prioridades, y fuera del contenedor
// todo corre con el mismo usuario. Defensa adicional, no la frontera.
for (const name of ['kill', '_kill', '_debugProcess', '_debugEnd']) delete process[name];
delete os.setPriority;
delete v8.setFlagsFromString;

async function main() {
  // libuv fija sus hilos en el primer uso: con uno, un script no puede pedir
  // más después y agotar la CPU o los pids del contenedor.
  process.env.UV_THREADPOOL_SIZE = '1';
  await fs.stat(__filename);
  delete process.env.UV_THREADPOOL_SIZE;

  const channel = createChannel(0);
  const handle = createStrategyHost();
  channel.write('ready');
  for (;;) {
    const line = channel.read();
    if (line === null || !channel.write(await handle(line.toString('utf8')))) process.exit(0);
  }
}

main();
