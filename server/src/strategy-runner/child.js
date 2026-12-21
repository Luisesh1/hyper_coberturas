/**
 * Proceso del motor: un solo trabajo. No ejecuta código de usuario: se lo pregunta
 * al proceso de la estrategia (strategy-child.js) por el descriptor 3. Aun así,
 * quien lo lanza trata su salida como dato no fiable.
 */
const { createChannel } = require('./channel');
const { StrategyGoneError, createStrategyClient } = require('./strategy-client');
const {
  runBacktest, runDescription, runIndicatorValidation, runValidation,
} = require('../services/strategy-engine.core');

const STRATEGY_FD = 3;

const JOBS = {
  validate: runValidation,
  backtest: runBacktest,
  indicator: runIndicatorValidation,
  describe: runDescription,
  // Solo lee el código, no lo ejecuta. Se carga aquí: los demás no lo necesitan.
  analyze: ({ source }) => ({ slugs: require('../services/lab/indicator-usage').readUsedSlugs(source) }),
};

async function main() {
  const [type, timeoutMs] = process.argv.slice(2);
  let ask = null;
  if (type !== 'analyze') {
    const channel = createChannel(STRATEGY_FD);
    // Antes de que empiece a contar el plazo, los dos procesos están en marcha.
    if (channel.read({ maxBytes: 16, tooLong: () => new StrategyGoneError() }) === null) process.exit(1);
    ask = createStrategyClient((line, options) => (channel.write(line) ? channel.read(options) : null));
  }
  process.stdout.write('ready\n');

  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);

  let message;
  try {
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const result = await JOBS[type]({ ...payload, timeout: Number(timeoutMs) }, ask);
    message = JSON.stringify({ ok: true, result });
  } catch (error) {
    // Por qué murió la estrategia solo lo sabe run-job.js.
    if (error instanceof StrategyGoneError) process.exit(1);
    message = JSON.stringify({ ok: false, error: { message: String(error?.message || error) } });
  }
  process.stdout.write(`${message}\n`);
}

main();
