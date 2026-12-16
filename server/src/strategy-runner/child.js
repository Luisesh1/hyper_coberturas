/**
 * Proceso de un solo trabajo. Corre código de usuario, así que todo lo que
 * salga de aquí es dato no fiable: el aislamiento lo dan los flags con que lo
 * lanza run-job.js y el contenedor, no este fichero.
 */
const fs = require('node:fs/promises');
const os = require('node:os');
const v8 = require('node:v8');
const { runBacktest, runIndicatorValidation, runValidation } = require('../services/strategy-engine.core');

const JOBS = {
  validate: runValidation,
  backtest: runBacktest,
  indicator: runIndicatorValidation,
  // Solo lee el código, no lo ejecuta. Se carga aquí: los demás no lo necesitan.
  analyze: ({ source }) => ({ slugs: require('../services/lab/indicator-usage').readUsedSlugs(source) }),
};

// --permission no cubre las señales ni las prioridades, y los demás hijos y el
// ejecutor corren con el mismo usuario. Defensa adicional, no la frontera.
for (const name of ['kill', '_kill', '_debugProcess', '_debugEnd']) delete process[name];
delete os.setPriority;
delete v8.setFlagsFromString;

async function main() {
  const [type, timeoutMs] = process.argv.slice(2);
  // libuv fija sus hilos en el primer uso: con uno, un script no puede pedir
  // más después y agotar la CPU o los pids del contenedor.
  process.env.UV_THREADPOOL_SIZE = '1';
  await fs.stat(__filename);
  delete process.env.UV_THREADPOOL_SIZE;
  process.stdout.write('ready\n');

  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);

  let message;
  try {
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const result = await JOBS[type]({ ...payload, timeout: Number(timeoutMs) });
    message = JSON.stringify({ ok: true, result });
  } catch (error) {
    message = JSON.stringify({ ok: false, error: { message: String(error?.message || error) } });
  }
  process.stdout.write(`${message}\n`);
}

main();
