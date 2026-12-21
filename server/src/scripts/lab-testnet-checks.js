#!/usr/bin/env node
/**
 * Comprobaciones en TESTNET de Hyperliquid de lo que el operador de bots da por
 * supuesto (fase 4, lista de testnet: 1, 2, 3 y 12) y de la parada de la fase 5
 * (¿un SL/TP sigue vivo tras cerrar por señal?). Nunca mainnet.
 *
 * USO (desde server/, sin .env: este script no lo lee)
 *
 *   HL_API_URL=https://api.hyperliquid-testnet.xyz \
 *   HL_TESTNET_KEY_FILE=/ruta/fuera/del/repo/clave-testnet \
 *   [HL_TESTNET_ADDRESS_FILE=/ruta/fuera/del/repo/cuenta] \
 *     node src/scripts/lab-testnet-checks.js [--asset BTC] [--only 1,2,3,12,sltp]
 *
 * Salvaguardas, cada una con su prueba (test/lab-testnet-checks.test.js):
 *   - HL_API_URL tiene que ser exactamente https://api.hyperliquid-testnet.xyz, y la
 *     firma sale con el origen de testnet; si no, no hace nada.
 *   - La clave solo se lee del archivo de HL_TESTNET_KEY_FILE: ruta absoluta, chmod 600,
 *     fuera de cualquier checkout de git y de la propia aplicación, que no se llame
 *     .env*. Nunca de .env (dotenv queda anulado antes de cargar la configuración),
 *     nunca se escribe ni se registra.
 *   - Antes de cualquier orden se pregunta al exchange el papel de la clave: si es una
 *     wallet de API, todo se lee y se limpia en su cuenta principal. Si se da
 *     HL_TESTNET_ADDRESS_FILE, tiene que ser esa cuenta. Si no se sabe, no se hace nada.
 *   - Ctrl-C, SIGTERM o SIGHUP (las veces que sea) no cortan: se salta lo que queda y se
 *     limpia. Un error que se escape también limpia antes de salir.
 *   - Si la cuenta ya tiene posición u órdenes en ese activo, no toca nada.
 *   - Tamaños mínimos que admite el exchange (10 USD y un poco de margen).
 *   - Al acabar cada comprobación, y al final aunque algo falle o se interrumpa,
 *     cancela sus órdenes y cierra la posición del activo.
 *   - Imprime una tabla de resultados, OK o FALLO por comprobación.
 *
 * Salida: 0 todo OK; 1 alguna comprobación o la limpieza falló; 2 se negó a empezar.
 */

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const TESTNET_API_URL = 'https://api.hyperliquid-testnet.xyz';
const TESTNET_WS_URL = 'wss://api.hyperliquid-testnet.xyz/ws';
const MIN_ORDER_USD = 10;
const SIZE_MARGIN = 1.1; // por encima del mínimo, para que un tick de precio no lo deje corto
const SLIPPAGE = 0.05; // precio límite de una orden «a mercado» (IOC)
const POLL_MS = 200; // consultas de estado mientras se envía: sin rozar el límite de peticiones
const KEY_PATTERN = /^(0x)?[0-9a-fA-F]{64}$/;
const ASSET_PATTERN = /^[A-Z0-9]{2,12}$/;

class RefusedError extends Error {}

// ── Salvaguardas ─────────────────────────────────────────────────────────────

/** Solo la URL exacta de testnet: ni mainnet, ni otra, ni con barra final. */
function assertTestnetUrl(apiUrl) {
  if (apiUrl !== TESTNET_API_URL) {
    throw new RefusedError(`HL_API_URL tiene que ser exactamente ${TESTNET_API_URL}: no se hace nada`);
  }
}

/** La configuración ya cargada firma para testnet y contra testnet. */
function assertSigningTestnet(config) {
  if (config?.hyperliquid?.apiUrl !== TESTNET_API_URL || config.hyperliquid.isTestnet !== true) {
    throw new RefusedError('La configuración no firma para testnet: no se hace nada');
  }
}

/** La carpeta de algún checkout de git que contiene `file`, o null. */
function repoContaining(file) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

/**
 * La clave del archivo `keyFile`. Nada del contenido aparece en ningún error.
 * `repos`: otras carpetas que cuentan como checkout aunque no tengan .git a la vista.
 */
function readKeyFile(keyFile, { repos = [] } = {}) {
  if (!keyFile) throw new RefusedError('Falta HL_TESTNET_KEY_FILE: el archivo con la clave de testnet');
  if (!path.isAbsolute(keyFile)) throw new RefusedError('HL_TESTNET_KEY_FILE tiene que ser una ruta absoluta');
  let real;
  try {
    real = fs.realpathSync(keyFile);
  } catch {
    throw new RefusedError('No se encuentra el archivo de HL_TESTNET_KEY_FILE');
  }
  if (/^\.env/i.test(path.basename(real)) || /^\.env/i.test(path.basename(keyFile))) {
    throw new RefusedError('La clave no se lee de un archivo .env');
  }
  const inside = [keyFile, real].map(repoContaining).find(Boolean)
    || repos.map((repo) => path.resolve(repo)).filter((repo) => repo !== path.parse(repo).root)
      .find((repo) => real === repo || real.startsWith(`${repo}${path.sep}`));
  if (inside) throw new RefusedError('El archivo de la clave está dentro de un repositorio o de la aplicación: muévelo fuera');
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new RefusedError('HL_TESTNET_KEY_FILE no es un archivo');
  // eslint-disable-next-line no-bitwise
  if (stat.mode & 0o077) throw new RefusedError('El archivo de la clave lo pueden leer otros: chmod 600');
  const key = fs.readFileSync(real, 'utf8').trim();
  if (!KEY_PATTERN.test(key)) throw new RefusedError('El archivo de la clave no contiene una clave privada válida (64 hexadecimales)');
  return key.startsWith('0x') ? key : `0x${key}`;
}

const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;

/** La cuenta del archivo de HL_TESTNET_ADDRESS_FILE (opcional): una dirección, nada más. */
function readAddressFile(addressFile) {
  if (!addressFile) return null;
  if (!path.isAbsolute(addressFile)) throw new RefusedError('HL_TESTNET_ADDRESS_FILE tiene que ser una ruta absoluta');
  let text;
  try {
    text = fs.readFileSync(addressFile, 'utf8').trim();
  } catch {
    throw new RefusedError('No se encuentra el archivo de HL_TESTNET_ADDRESS_FILE');
  }
  if (!ADDRESS_PATTERN.test(text)) throw new RefusedError('HL_TESTNET_ADDRESS_FILE no contiene una dirección (0x y 40 hexadecimales)');
  return text;
}

/**
 * La cuenta sobre la que actúan las órdenes que firma `signer`, según su papel en el
 * exchange (`userRole`): la suya si es una cuenta, la principal si es una wallet de API.
 * Si se dio una dirección, tiene que ser esa. Cualquier otra cosa: no se hace nada.
 */
function resolveAccount({ signer, role, given = null }) {
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  let account;
  if (role?.role === 'user') account = signer;
  else if (role?.role === 'agent' && ADDRESS_PATTERN.test(role.data?.user ?? '')) account = role.data.user;
  else throw new RefusedError(`No se sabe sobre qué cuenta actúa la clave (papel: ${role?.role ?? 'desconocido'}): no se hace nada`);
  if (given && !same(given, account)) {
    throw new RefusedError('HL_TESTNET_ADDRESS_FILE no es la cuenta sobre la que actúa la clave: no se hace nada');
  }
  return account;
}

/**
 * Anula dotenv antes de que la configuración lo cargue: este script nunca lee .env.
 * `require('dotenv').config()` queda sin efecto en este proceso.
 */
function blockDotenv() {
  const id = require.resolve('dotenv');
  const blocked = { config: () => ({ parsed: {} }), parse: () => ({}) };
  require.cache[id] = { id, filename: id, loaded: true, exports: blocked };
}

/** Quita de un texto la clave y cualquier cosa con forma de clave privada. */
function redact(text, secrets = []) {
  let out = String(text);
  for (const secret of secrets.filter(Boolean)) {
    const bare = secret.replace(/^0x/, '');
    out = out.split(secret).join('[oculto]').split(bare).join('[oculto]');
  }
  return out.replace(/(0x)?[0-9a-fA-F]{64}/g, '[oculto]');
}

// ── Tamaños y precios ────────────────────────────────────────────────────────

const decimalsOf = (step) => Math.max(0, Math.round(-Math.log10(step)));

/** El tamaño más pequeño que admite el exchange a este precio, con margen. */
function minOrderSize(price, szDecimals) {
  const step = 10 ** -szDecimals;
  const steps = Math.ceil(((MIN_ORDER_USD * SIZE_MARGIN) / price) / step - 1e-9);
  return Number((steps * step).toFixed(decimalsOf(step)));
}

/** Precio válido para Hyperliquid: 5 cifras significativas y como mucho 6 − szDecimals decimales. */
function wirePrice(price, szDecimals) {
  const significant = Number(price.toPrecision(5));
  return Number(significant.toFixed(Math.max(0, 6 - szDecimals)));
}

const newCloid = () => `0x${randomBytes(16).toString('hex')}`;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Repite `check` hasta que devuelva algo o pase el plazo. Un error (un 429, la red)
 * no corta: se espera más, hasta 4 s, y se vuelve a mirar.
 */
async function waitFor(check, { timeoutMs = 20_000, everyMs = 500 } = {}) {
  const until = Date.now() + timeoutMs;
  let pause = everyMs;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
      pause = everyMs;
    } catch {
      pause = Math.min(pause * 2, 4_000);
    }
    if (Date.now() > until) return null;
    await sleep(pause);
  }
}

// ── Exchange ─────────────────────────────────────────────────────────────────

/**
 * Lo que usan las comprobaciones, sobre el cliente del servidor. `client`: un
 * HyperliquidService con la clave de testnet. Las pruebas usan uno de mentira.
 */
async function createExchange(client, asset, account = client.address) {
  // Las lecturas y la limpieza son de la cuenta sobre la que actúan las órdenes.
  if (!client.address || client.address.toLowerCase() !== account.toLowerCase()) {
    throw new RefusedError('El cliente no lee la cuenta sobre la que actúan las órdenes');
  }
  const meta = await client.getAssetMeta(asset);
  const send = async (order) => {
    const result = await client._sendAction({ type: 'order', orders: [order], grouping: 'na' });
    return result?.response?.data?.statuses?.[0] ?? { error: JSON.stringify(result) };
  };
  return {
    asset,
    szDecimals: meta.szDecimals,
    async mid() {
      const mids = await client.getAllMids();
      const mid = Number(mids?.[asset]);
      if (!(mid > 0)) throw new Error(`Sin precio de ${asset} en testnet`);
      return mid;
    },
    account,
    async position() {
      const state = await client.getClearinghouseState(account);
      const entry = (state?.assetPositions || []).find(({ position }) => position?.coin === asset);
      return entry ? Number(entry.position.szi) : 0;
    },
    async openOrders() {
      const orders = await client.getFrontendOpenOrders(account);
      return (orders || []).filter((order) => order.coin === asset);
    },
    order: ({ isBuy, size, price, tif = 'Ioc', reduceOnly = false, cloid = newCloid() }) => send(client._buildLimitOrder({
      assetIndex: meta.index, isBuy, size: String(size), price: String(wirePrice(price, meta.szDecimals)), reduceOnly, tif, cloid,
    })),
    trigger: ({ isBuy, size, triggerPx, tpsl, cloid = newCloid() }) => {
      const px = wirePrice(triggerPx, meta.szDecimals);
      return send(client._buildTriggerOrder({
        assetIndex: meta.index, isBuy, price: String(px), size: String(size), reduceOnly: true, isMarket: true, triggerPx: String(px), tpsl, cloid,
      }));
    },
    cancel: (oid) => client.cancelOrder(meta.index, oid),
    status: (oidOrCloid) => client.getOrderStatus(oidOrCloid),
    async fillsSince(time) {
      const fills = await client.getUserFillsByTime({ startTime: time });
      return (fills || []).filter((fill) => fill.coin === asset);
    },
  };
}

/** Abre a mercado y espera a ver la posición. Devuelve el tamaño con signo. */
async function openMarket(ex, isBuy, size) {
  const before = await ex.position();
  const mid = await ex.mid();
  const status = await ex.order({ isBuy, size, price: mid * (isBuy ? 1 + SLIPPAGE : 1 - SLIPPAGE), cloid: newCloid() });
  if (status.error) throw new Error(`No se pudo abrir: ${status.error}`);
  const target = before + (isBuy ? size : -size);
  const seen = await waitFor(async () => {
    const now = await ex.position();
    return Math.abs(now - target) < size / 1e6 ? { now } : null;
  });
  if (!seen) throw new Error('La posición abierta no apareció');
  return seen.now;
}

/** Cierra (reduce-only) `size` de la posición, o toda. */
async function closeMarket(ex, size = null) {
  const pos = await ex.position();
  if (pos === 0) return;
  const amount = size ?? Math.abs(pos);
  const mid = await ex.mid();
  const isBuy = pos < 0;
  const status = await ex.order({
    isBuy, size: amount, price: mid * (isBuy ? 1 + SLIPPAGE : 1 - SLIPPAGE), reduceOnly: true, cloid: newCloid(),
  });
  if (status.error) throw new Error(`No se pudo cerrar: ${status.error}`);
}

/** Cancela todas las órdenes del activo y deja la posición a cero. { ok, detail }. */
async function cleanup(ex) {
  let lastError = null;
  for (let round = 0; round < 3; round += 1) {
    try {
      for (const order of await ex.openOrders()) await ex.cancel(order.oid);
      if ((await ex.position()) !== 0) await closeMarket(ex);
      const flat = await waitFor(async () => (await ex.position()) === 0 && (await ex.openOrders()).length === 0, { timeoutMs: 10_000 });
      if (flat) return { ok: true, detail: 'sin posición ni órdenes' };
    } catch (error) {
      lastError = error;
    }
  }
  return { ok: false, detail: `no quedó limpio${lastError ? `: ${lastError.message}` : ''}. Revísalo a mano en testnet` };
}

// ── Comprobaciones ───────────────────────────────────────────────────────────

const statusName = (response) => response?.order?.status ?? response?.status ?? 'sin respuesta';
const describeStatus = (status) => (status.error ? `error «${status.error}»` : Object.keys(status).join(', '));

/** 1. Un SL reduce-only del doble de la posición cierra justo la posición, sin dar la vuelta. */
async function checkOversizedTrigger(ex) {
  const lines = [];
  let ok = true;
  const fire = async (label, { open, reduce = null, stop }) => {
    await openMarket(ex, true, open);
    if (reduce) await closeMarket(ex, reduce);
    const position = await ex.position();
    const mid = await ex.mid();
    // Ya cruzado (por encima del precio, para un largo): salta enseguida.
    const status = await ex.trigger({ isBuy: false, size: stop, triggerPx: mid * 1.002, tpsl: 'sl', cloid: newCloid() });
    if (status.error) {
      ok = false;
      lines.push(`${label}: SL de ${stop} con posición ${position} rechazado: ${status.error}`);
      return;
    }
    const flat = await waitFor(async () => (await ex.position()) === 0, { timeoutMs: 30_000 });
    await sleep(3_000);
    const after = await ex.position();
    const fine = Boolean(flat) && after === 0;
    ok = ok && fine;
    lines.push(`${label}: SL de ${stop} con posición ${position} → posición ${after}${fine ? ', cerrada justo' : ' (NO cerrada justo)'}`);
  };
  const size = minOrderSize(await ex.mid(), ex.szDecimals);
  const double = Number((size * 2).toFixed(ex.szDecimals));
  await fire('SL del doble de la posición', { open: size, stop: double });
  await cleanup(ex);
  await fire('tras reducir a la mitad, SL viejo', { open: double, reduce: size, stop: double });
  return { ok, detail: lines.join('; ') };
}

/** 2. El mismo cloid dos veces: la segunda se rechaza. Se apunta el texto exacto. */
async function checkDuplicateCloid(ex) {
  const lines = [];
  let ok = true;
  const twice = async (label, send) => {
    const cloid = newCloid();
    const first = await send(cloid);
    const second = await send(cloid);
    const rejected = Boolean(second.error);
    ok = ok && !first.error && rejected;
    lines.push(`${label}: 1.ª ${describeStatus(first)}; 2.ª ${describeStatus(second)}`);
  };
  const mid = await ex.mid();
  const size = minOrderSize(mid, ex.szDecimals);
  await twice('IOC a mercado', (cloid) => ex.order({ isBuy: true, size, price: mid * (1 + SLIPPAGE), cloid }));
  await sleep(1_000);
  const position = await ex.position();
  if (Math.abs(position - size) > size / 1e6) {
    ok = false;
    lines.push(`posición ${position} tras dos IOC con el mismo cloid (se esperaba ${size})`);
  }
  await twice('límite en reposo', (cloid) => ex.order({ isBuy: true, size, price: mid * 0.8, tif: 'Gtc', cloid }));
  await twice('disparador (SL)', (cloid) => ex.trigger({ isBuy: false, size, triggerPx: mid * 0.8, tpsl: 'sl', cloid }));
  return { ok, detail: lines.join('; ') };
}

/** 3. Un cloid nunca enviado da unknownOid; uno aceptado no vuelve a darlo. */
async function checkUnknownOid(ex) {
  const never = statusName(await ex.status(newCloid()));
  const mid = await ex.mid();
  const size = minOrderSize(mid, ex.szDecimals);
  const cloid = newCloid();
  const before = [];
  let answered = false;
  // Un error al consultar (un 429) se apunta y no rompe nada: nunca queda una promesa sin atender.
  const ask = async (list) => {
    try {
      list.push(statusName(await ex.status(cloid)));
      return POLL_MS;
    } catch {
      list.push('error');
      return POLL_MS * 4;
    }
  };
  const polling = (async () => {
    while (!answered) await sleep(await ask(before));
  })();
  let sent;
  try {
    sent = await ex.order({ isBuy: true, size, price: mid * 0.8, tif: 'Gtc', cloid });
  } finally {
    answered = true;
    await polling;
  }
  const after = [];
  for (const end = Date.now() + 2_000; Date.now() < end;) await sleep(await ask(after));
  const ok = never === 'unknownOid' && !sent.error && !after.includes('unknownOid') && after.some((name) => name !== 'error');
  const count = (list) => [...new Set(list)].map((name) => `${name}×${list.filter((each) => each === name).length}`).join(' ');
  return {
    ok,
    detail: `nunca enviado: ${never}; envío: ${describeStatus(sent)}; mientras se enviaba: ${count(before) || '—'}; después: ${count(after)}`,
  };
}

/** 12. Ciclo de un TP reduce-only que salta: estados por cloid y qué orden lleva el fill. */
async function checkTriggerLifecycle(ex) {
  const mid = await ex.mid();
  const size = minOrderSize(mid, ex.szDecimals);
  await openMarket(ex, true, size);
  const start = Date.now() - 1_000;
  const cloid = newCloid();
  // TP de un largo por debajo del precio: ya cruzado, salta enseguida.
  const placed = await ex.trigger({ isBuy: false, size, triggerPx: mid * 0.998, tpsl: 'tp', cloid });
  if (placed.error) return { ok: false, detail: `TP rechazado: ${placed.error}` };
  const seen = [];
  let last = null;
  await waitFor(async () => {
    const response = await ex.status(cloid);
    const order = response?.order?.order;
    const name = statusName(response);
    const step = `${name}${order ? ` (oid ${order.oid}, sz ${order.sz}, origSz ${order.origSz})` : ''}`;
    if (seen.at(-1) !== step) seen.push(step);
    last = { name, oid: order?.oid };
    return name === 'filled' && (await ex.position()) === 0;
  }, { timeoutMs: 30_000, everyMs: 500 });
  const fills = await ex.fillsSince(start);
  const exits = fills.filter((fill) => fill.side === 'A');
  const carrier = exits.map((fill) => `oid ${fill.oid}${fill.oid === last?.oid ? ' (el del TP)' : ' (otro)'}${fill.cloid ? `, cloid ${fill.cloid === cloid ? 'el del TP' : 'otro'}` : ''}`);
  return {
    ok: last?.name === 'filled',
    detail: `estados: ${seen.join(' → ') || '—'}; fills de salida: ${carrier.join('; ') || 'ninguno'}`,
  };
}

/** Fase 5. Tras cerrar a mercado, ¿siguen vivos el SL y el TP reduce-only sueltos? */
async function checkProtectionAfterClose(ex) {
  const mid = await ex.mid();
  const size = minOrderSize(mid, ex.szDecimals);
  await openMarket(ex, true, size);
  const sl = newCloid();
  const tp = newCloid();
  const placed = [
    await ex.trigger({ isBuy: false, size, triggerPx: mid * 0.8, tpsl: 'sl', cloid: sl }),
    await ex.trigger({ isBuy: false, size, triggerPx: mid * 1.2, tpsl: 'tp', cloid: tp }),
  ];
  const refused = placed.find((status) => status.error);
  if (refused) return { ok: false, detail: `SL/TP rechazado: ${refused.error}` };
  await closeMarket(ex);
  const flat = await waitFor(async () => (await ex.position()) === 0);
  if (!flat) return { ok: false, detail: 'la posición no se cerró' };
  await sleep(2_000);
  const resting = (await ex.openOrders()).map((order) => order.cloid);
  const alive = [sl, tp].filter((cloid) => resting.includes(cloid));
  const answer = alive.length === 2 ? 'siguen vivos los dos' : alive.length ? `sigue vivo ${alive[0] === sl ? 'el SL' : 'el TP'}` : 'se cancelaron los dos';
  const states = await Promise.all([sl, tp].map(async (cloid) => statusName(await ex.status(cloid))));
  return { ok: true, detail: `tras cerrar a mercado ${answer} (SL: ${states[0]}, TP: ${states[1]})` };
}

const CHECKS = [
  { key: '1', name: 'SL reduce-only mayor que la posición', run: checkOversizedTrigger },
  { key: '2', name: 'Mismo cloid dos veces', run: checkDuplicateCloid },
  { key: '3', name: 'unknownOid por cloid', run: checkUnknownOid },
  { key: '12', name: 'Ciclo de un TP reduce-only', run: checkTriggerLifecycle },
  { key: 'sltp', name: 'SL/TP tras cerrar por señal (fase 5)', run: checkProtectionAfterClose },
];

/**
 * Cada comprobación y su limpieza; la limpieza final, pase lo que pase. Un fallo
 * no para las siguientes. Devuelve las filas de la tabla.
 */
async function runChecks(ex, checks, { say = () => {} } = {}) {
  const rows = [];
  try {
    for (const check of checks) {
      say(`→ ${check.key}. ${check.name}…`);
      let result;
      try {
        result = await check.run(ex);
      } catch (error) {
        result = { ok: false, detail: `error: ${error.message}` };
      }
      const clean = await cleanup(ex);
      rows.push({ key: check.key, name: check.name, ok: result.ok && clean.ok, detail: clean.ok ? result.detail : `${result.detail}; LIMPIEZA: ${clean.detail}` });
    }
  } finally {
    const clean = await cleanup(ex);
    rows.push({ key: 'fin', name: 'Limpieza final', ok: clean.ok, detail: clean.detail });
  }
  return rows;
}

/** La tabla de resultados, en texto plano. */
function formatTable(rows) {
  const head = ['#', 'Comprobación', 'Resultado', 'Detalle'];
  const body = rows.map((row) => [row.key, row.name, row.ok ? 'OK' : 'FALLO', row.detail]);
  const widths = head.slice(0, 3).map((title, i) => Math.max(title.length, ...body.map((cells) => String(cells[i]).length)));
  const line = (cells) => cells.map((cell, i) => (i < 3 ? String(cell).padEnd(widths[i]) : cell)).join(' | ');
  return [line(head), widths.map((width) => '-'.repeat(width)).concat('-------').join('-|-'), ...body.map(line)].join('\n');
}

function parseArgs(argv) {
  const value = (name) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const asset = (value('--asset') ?? 'BTC').toUpperCase();
  if (!ASSET_PATTERN.test(asset)) throw new RefusedError('--asset: el nombre de un perpetuo, como BTC o ETH');
  const only = value('--only')?.split(',').map((each) => each.trim());
  const checks = only ? CHECKS.filter(({ key }) => only.includes(key)) : CHECKS;
  if (!checks.length) throw new RefusedError(`--only: alguna de ${CHECKS.map(({ key }) => key).join(', ')}`);
  return { asset, checks };
}

/**
 * Las salvaguardas, antes de cargar nada del servidor. Devuelve lo necesario para
 * crear el cliente.
 */
function prepare(env, argv) {
  assertTestnetUrl(env.HL_API_URL);
  const args = parseArgs(argv);
  // El checkout y la propia aplicación (server/): en la imagen, /app no tiene .git.
  const roots = [path.resolve(__dirname, '../..'), path.resolve(__dirname, '../../..')];
  const privateKey = readKeyFile(env.HL_TESTNET_KEY_FILE, { repos: roots });
  const given = readAddressFile(env.HL_TESTNET_ADDRESS_FILE);
  blockDotenv();
  // Que la configuración firme y lea solo en testnet, aunque venga otra cosa en el entorno.
  Object.assign(env, { HL_API_URL: TESTNET_API_URL, HL_WS_URL: TESTNET_WS_URL, HL_NETWORK: 'testnet' });
  return { ...args, privateKey, given };
}

/**
 * El cliente que firma con la clave y lee la cuenta sobre la que actúan sus órdenes.
 * `makeClient({ privateKey, address })` crea un cliente con `signerAddress` y
 * `userRole(dirección)`. Antes de cualquier orden: si no se sabe la cuenta, se niega.
 */
async function connect({ privateKey, given = null, makeClient }) {
  const probe = makeClient({ privateKey });
  if (!probe.signerAddress) throw new RefusedError('La clave no es válida');
  let role;
  try {
    role = await probe.userRole(probe.signerAddress);
  } catch (error) {
    throw new RefusedError(`No se pudo saber el papel de la clave en el exchange (${error.message}): no se hace nada`);
  }
  const account = resolveAccount({ signer: probe.signerAddress, role, given });
  return { client: makeClient({ privateKey, address: account }), account, signer: probe.signerAddress, role: role.role };
}

/**
 * runChecks con salvaguardas del proceso: Ctrl-C, SIGTERM o SIGHUP (las veces que
 * sea) solo marcan la interrupción, y lo que queda se salta; un error que se escape
 * (promesa sin atender, excepción) limpia antes de salir con 1.
 */
async function runGuarded(ex, checks, { say = () => {}, proc = process } = {}) {
  let interrupted = false;
  let crashing = false;
  const onSignal = () => {
    say(interrupted ? 'Ya se está limpiando: espera…' : 'Interrumpido: se limpia antes de salir…');
    interrupted = true;
  };
  const onFatal = (error) => {
    if (crashing) return;
    crashing = true;
    say(`Error inesperado (${error?.message ?? error}): se limpia antes de salir…`);
    cleanup(ex).then(
      (clean) => say(`Limpieza: ${clean.ok ? 'OK' : 'FALLO'}, ${clean.detail}`),
      (cleanupError) => say(`Limpieza: FALLO, ${cleanupError.message}. Revísalo a mano en testnet`),
    ).finally(() => proc.exit(1));
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  signals.forEach((name) => proc.on(name, onSignal));
  proc.on('unhandledRejection', onFatal);
  proc.on('uncaughtException', onFatal);
  try {
    const running = checks.map((check) => ({
      ...check,
      run: (exchange) => (interrupted ? Promise.resolve({ ok: false, detail: 'no se hizo: interrumpido' }) : check.run(exchange)),
    }));
    return await runChecks(ex, running, { say });
  } finally {
    signals.forEach((name) => proc.removeListener(name, onSignal));
    proc.removeListener('unhandledRejection', onFatal);
    proc.removeListener('uncaughtException', onFatal);
  }
}

async function main({ env = process.env, argv = process.argv.slice(2), out = process.stdout } = {}) {
  let secrets = [];
  const say = (text) => out.write(`${redact(text, secrets)}\n`);
  let prepared;
  try {
    prepared = prepare(env, argv);
  } catch (error) {
    say(`No se hace nada: ${error instanceof RefusedError ? error.message : 'error al prepararse'}`);
    return 2;
  }
  const { asset, checks, privateKey, given } = prepared;
  secrets = [privateKey];

  const config = require('../config');
  try {
    assertSigningTestnet(config);
  } catch (error) {
    say(`No se hace nada: ${error.message}`);
    return 2;
  }
  const HyperliquidService = require('../services/hyperliquid.service');
  // Sin base de datos: el permiso por propósito de la wallet es del servidor, no de testnet.
  class TestnetClient extends HyperliquidService {
    async _assertAllowed() {}

    userRole(user) {
      return this._post(`${TESTNET_API_URL}/info`, { type: 'userRole', user }, { endpoint: 'userRole' });
    }
  }

  let ex;
  try {
    const { client, account, signer, role } = await connect({ privateKey, given, makeClient: (options) => new TestnetClient(options) });
    say(`Testnet ${TESTNET_API_URL} · firma ${signer} (${role}) · cuenta ${account} · activo ${asset}`);
    ex = await createExchange(client, asset, account);
    const busy = (await ex.position()) !== 0 || (await ex.openOrders()).length > 0;
    if (busy) {
      say(`No se hace nada: la cuenta ya tiene posición u órdenes en ${asset}`);
      return 2;
    }
  } catch (error) {
    say(`No se hace nada: ${error instanceof RefusedError ? error.message : `no se pudo leer la cuenta (${error.message})`}`);
    return 2;
  }

  const rows = await runGuarded(ex, checks, { say });
  say('');
  say(formatTable(rows));
  return rows.every((row) => row.ok) ? 0 : 1;
}

module.exports = {
  CHECKS, MIN_ORDER_USD, RefusedError, TESTNET_API_URL,
  assertSigningTestnet, assertTestnetUrl, blockDotenv, cleanup, connect, createExchange, formatTable, main, minOrderSize,
  prepare, readAddressFile, readKeyFile, redact, repoContaining, resolveAccount, runChecks, runGuarded, wirePrice,
};

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    process.stdout.write(`${redact(`Error: ${error.message}`)}\n`);
    process.exitCode = 1;
  });
}
