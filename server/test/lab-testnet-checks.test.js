/**
 * Salvaguardas del script de comprobaciones en testnet. Nada sale a la red: el
 * exchange es de mentira y el script real solo se lanza para ver que se niega.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '../src/scripts/lab-testnet-checks.js');
const checks = require(SCRIPT);
const { EventEmitter } = require('node:events');

const {
  CHECKS, TESTNET_API_URL, assertSigningTestnet, assertTestnetUrl, connect, createExchange, formatTable, minOrderSize, readAddressFile,
  readKeyFile, redact, resolveAccount, runChecks, runGuarded, wirePrice,
} = checks;

const KEY = `0x${'ab12'.repeat(16)}`;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-testnet-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Un entorno sin nada de Hyperliquid ni de la base: el hijo solo ve lo que se le da. */
function cleanEnv(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(HL_|DATABASE_URL|PG|DOTENV)/.test(name)));
  return { ...env, ...extra };
}

const runScript = (cwd, env, args = []) => spawnSync(process.execPath, [SCRIPT, ...args], {
  cwd, env: cleanEnv(env), encoding: 'utf8', timeout: 30_000,
});

// ── Red ──────────────────────────────────────────────────────────────────────

test('solo la URL exacta de testnet', () => {
  assertTestnetUrl(TESTNET_API_URL);
  for (const url of [undefined, '', 'https://api.hyperliquid.xyz', `${TESTNET_API_URL}/`, 'http://api.hyperliquid-testnet.xyz',
    ' https://api.hyperliquid-testnet.xyz', 'https://api.hyperliquid-testnet.xyz.evil.test', 'HTTPS://API.HYPERLIQUID-TESTNET.XYZ']) {
    assert.throws(() => assertTestnetUrl(url), checks.RefusedError, String(url));
  }
});

test('la configuración tiene que firmar para testnet y apuntar a testnet', () => {
  assertSigningTestnet({ hyperliquid: { apiUrl: TESTNET_API_URL, isTestnet: true } });
  assert.throws(() => assertSigningTestnet({ hyperliquid: { apiUrl: TESTNET_API_URL, isTestnet: false } }), checks.RefusedError);
  assert.throws(() => assertSigningTestnet({ hyperliquid: { apiUrl: 'https://api.hyperliquid.xyz', isTestnet: true } }), checks.RefusedError);
  assert.throws(() => assertSigningTestnet({}), checks.RefusedError);
});

test('el script con mainnet, o sin URL, se niega sin tocar la red ni leer la clave', (t) => {
  const dir = tempDir(t);
  const keyFile = path.join(dir, 'clave');
  fs.writeFileSync(keyFile, KEY, { mode: 0o600 });
  for (const url of ['https://api.hyperliquid.xyz', undefined]) {
    const result = runScript(dir, { ...(url && { HL_API_URL: url }), HL_TESTNET_KEY_FILE: keyFile });
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stdout, /HL_API_URL tiene que ser exactamente/);
    assert.doesNotMatch(result.stdout + result.stderr, /ab12ab12/);
  }
});

// ── .env ─────────────────────────────────────────────────────────────────────

test('no lee .env: ni para la URL ni para la clave, aunque esté en la carpeta', (t) => {
  const dir = tempDir(t);
  const keyFile = path.join(dir, 'clave');
  fs.writeFileSync(keyFile, KEY, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, '.env'), `HL_API_URL=${TESTNET_API_URL}\nHL_TESTNET_KEY_FILE=${keyFile}\n`);
  const result = runScript(dir, {});
  assert.equal(result.status, 2);
  assert.match(result.stdout, /HL_API_URL tiene que ser exactamente/);
});

test('tras prepararse, la configuración no carga .env y firma para testnet', (t) => {
  const dir = tempDir(t);
  const keyFile = path.join(dir, 'clave');
  fs.writeFileSync(keyFile, KEY, { mode: 0o600 });
  // Si se leyera, la red sería mainnet y aparecería el centinela.
  fs.writeFileSync(path.join(dir, '.env'), 'HL_API_URL=https://api.hyperliquid.xyz\nHL_NETWORK=mainnet\nCENTINELA_ENV=leido\n');
  const probe = `
    const s = require(${JSON.stringify(SCRIPT)});
    s.prepare(process.env, []);
    require(require.resolve('dotenv', { paths: [${JSON.stringify(path.dirname(SCRIPT))}] })).config();
    const config = require(${JSON.stringify(path.join(__dirname, '../src/config'))});
    s.assertSigningTestnet(config);
    process.stdout.write(JSON.stringify({ centinela: process.env.CENTINELA_ENV ?? null, url: config.hyperliquid.apiUrl, testnet: config.hyperliquid.isTestnet }));`;
  const result = spawnSync(process.execPath, ['-e', probe], {
    cwd: dir, env: cleanEnv({ HL_API_URL: TESTNET_API_URL, HL_TESTNET_KEY_FILE: keyFile, NODE_ENV: 'test' }), encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)), { centinela: null, url: TESTNET_API_URL, testnet: true });
});

// ── La clave ─────────────────────────────────────────────────────────────────

test('la clave solo de un archivo con ruta absoluta, fuera de cualquier repositorio', (t) => {
  const dir = tempDir(t);
  const outside = path.join(dir, 'clave-testnet');
  fs.writeFileSync(outside, `${KEY}\n`, { mode: 0o600 });
  assert.equal(readKeyFile(outside), KEY);
  fs.writeFileSync(outside, KEY.slice(2));
  assert.equal(readKeyFile(outside), KEY, 'sin 0x también vale');

  assert.throws(() => readKeyFile(undefined), /Falta HL_TESTNET_KEY_FILE/);
  assert.throws(() => readKeyFile('clave-testnet'), /ruta absoluta/);
  assert.throws(() => readKeyFile(path.join(dir, 'no-existe')), /No se encuentra/);

  // Dentro de un checkout (hay un .git más arriba), también por un enlace desde fuera.
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'server'));
  const inside = path.join(repo, 'server', 'clave');
  fs.writeFileSync(inside, KEY);
  assert.throws(() => readKeyFile(inside), /dentro de un repositorio/);
  const link = path.join(dir, 'enlace');
  fs.symlinkSync(inside, link);
  assert.throws(() => readKeyFile(link), /dentro de un repositorio/);
  // Un worktree tiene .git como archivo.
  const worktree = path.join(dir, 'worktree');
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: /otro/sitio');
  fs.writeFileSync(path.join(worktree, 'clave'), KEY);
  assert.throws(() => readKeyFile(path.join(worktree, 'clave')), /dentro de un repositorio/);
  // Y las carpetas que se le digan, aunque no tengan .git.
  const plain = path.join(dir, 'copia');
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(plain, 'clave'), KEY);
  assert.throws(() => readKeyFile(path.join(plain, 'clave'), { repos: [plain] }), /dentro de un repositorio/);
  // La raíz del sistema no cuenta como «repositorio» (en la imagen, server/../.. es /).
  assert.equal(readKeyFile(outside, { repos: ['/'] }), KEY);

  for (const name of ['.env', '.env.testnet']) {
    fs.writeFileSync(path.join(dir, name), KEY);
    assert.throws(() => readKeyFile(path.join(dir, name)), /\.env/);
  }
});

test('un archivo que no es una clave se rechaza sin enseñar lo que contiene', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'clave');
  fs.writeFileSync(file, '', { mode: 0o600 });
  for (const content of ['secreto-que-no-es-clave', `${KEY}00`, `PRIVATE_KEY=${KEY}`]) {
    fs.writeFileSync(file, content);
    assert.throws(() => readKeyFile(file), (error) => /clave privada válida/.test(error.message)
      && !error.message.includes('secreto') && !error.message.includes('ab12'));
  }
});

test('el archivo de la clave dentro de la propia aplicación (server/): el script se niega, haya o no .git', () => {
  const inside = path.join(__dirname, 'lab-testnet-checks.test.js');
  const result = runScript(os.tmpdir(), { HL_API_URL: TESTNET_API_URL, HL_TESTNET_KEY_FILE: inside });
  assert.equal(result.status, 2);
  assert.match(result.stdout, /dentro de un repositorio/);
});

test('una clave que pueden leer otros se rechaza: tiene que ser chmod 600', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'clave');
  fs.writeFileSync(file, KEY, { mode: 0o600 });
  assert.equal(readKeyFile(file), KEY);
  for (const mode of [0o644, 0o640, 0o604, 0o660]) {
    fs.chmodSync(file, mode);
    assert.throws(() => readKeyFile(file), /chmod 600/, mode.toString(8));
  }
});

test('la salida nunca lleva la clave, con o sin 0x, ni nada con su forma', () => {
  const text = `fallo con ${KEY} y ${KEY.slice(2)} y 0x${'f'.repeat(64)}`;
  const clean = redact(text, [KEY]);
  assert.doesNotMatch(clean, /ab12|ffff/);
  assert.equal(clean.match(/\[oculto\]/g).length, 3);
  assert.equal(redact('dirección 0x1234567890abcdef1234567890abcdef12345678'), 'dirección 0x1234567890abcdef1234567890abcdef12345678');
});

// ── Tamaños ──────────────────────────────────────────────────────────────────

/** Generador con semilla fija (mulberry32). */
function seeded(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let r = Math.imul(a ^ (a >>> 15), 1 | a);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

test('el tamaño es el mínimo que admite el exchange: 10 USD con margen, ni un paso más', () => {
  const random = seeded(20261221);
  for (let i = 0; i < 2_000; i += 1) {
    const szDecimals = Math.floor(random() * 6);
    const price = 10 ** (random() * 6 - 1); // de 0,1 a 100.000
    const size = minOrderSize(price, szDecimals);
    const step = 10 ** -szDecimals;
    assert.ok(size * price >= 10, `${size} a ${price}: ${size * price} USD`);
    assert.ok((size - step) * price < 11 + 1e-6, `${size} a ${price}: sobra un paso`);
    assert.ok(Math.abs(size / step - Math.round(size / step)) < 1e-6, `${size} no es múltiplo de ${step}`);
  }
});

test('los precios van con 5 cifras significativas y los decimales que admite el activo', () => {
  const random = seeded(7);
  for (let i = 0; i < 2_000; i += 1) {
    const szDecimals = Math.floor(random() * 6);
    const price = wirePrice(10 ** (random() * 6 - 1), szDecimals);
    const [, decimals = ''] = String(price).split('.');
    assert.ok(decimals.length <= 6 - szDecimals, `${price} con szDecimals ${szDecimals}`);
    assert.ok(String(price).replace('.', '').replace(/^0+/, '').length <= 5 || Number.isInteger(price), `${price}`);
  }
});

// ── Limpieza ─────────────────────────────────────────────────────────────────

/**
 * Exchange de mentira: posición, órdenes en reposo, disparadores que saltan si ya
 * están cruzados, reduce-only recortado a la posición y cloids únicos.
 */
function fakeExchange({ mid = 100_000, szDecimals = 5 } = {}) {
  let oid = 0;
  const state = { pos: 0, orders: [], cloids: new Set(), statuses: new Map(), fills: [], cancels: 0, failCancel: false };
  const round = (value) => Number(value.toFixed(8));
  const fill = (isBuy, size, reduceOnly, id) => {
    const amount = reduceOnly ? Math.min(size, Math.abs(state.pos)) : size;
    if (reduceOnly && (state.pos === 0 || (state.pos > 0) === isBuy)) return 0;
    state.pos = round(state.pos + (isBuy ? amount : -amount));
    state.fills.push({ coin: 'BTC', side: isBuy ? 'B' : 'A', sz: amount, oid: id, time: Date.now() });
    return amount;
  };
  const ex = {
    asset: 'BTC',
    szDecimals,
    state,
    mid: async () => mid,
    position: async () => state.pos,
    openOrders: async () => state.orders.map((order) => ({ coin: 'BTC', oid: order.oid, cloid: order.cloid })),
    async order({ isBuy, size, tif = 'Ioc', reduceOnly = false, cloid }) {
      if (state.cloids.has(cloid)) return { error: 'Order has duplicate cloid' };
      state.cloids.add(cloid);
      oid += 1;
      if (tif === 'Ioc') {
        fill(isBuy, size, reduceOnly, oid);
        state.statuses.set(cloid, { oid, status: 'filled', sz: 0, origSz: size });
        return { filled: { oid, totalSz: String(size), avgPx: String(mid) } };
      }
      state.orders.push({ oid, cloid, isBuy, size });
      state.statuses.set(cloid, { oid, status: 'open', sz: size, origSz: size });
      return { resting: { oid } };
    },
    async trigger({ isBuy, size, triggerPx, tpsl, cloid }) {
      if (state.cloids.has(cloid)) return { error: 'Order has duplicate cloid' };
      state.cloids.add(cloid);
      oid += 1;
      const crossed = isBuy ? false : (tpsl === 'sl' ? triggerPx >= mid : triggerPx <= mid);
      if (crossed) {
        fill(isBuy, size, true, oid);
        state.statuses.set(cloid, { oid, status: 'filled', sz: 0, origSz: size });
      } else {
        state.orders.push({ oid, cloid, isBuy, size });
        state.statuses.set(cloid, { oid, status: 'open', sz: size, origSz: size });
      }
      return { resting: { oid } };
    },
    async cancel(id) {
      if (state.failCancel) throw new Error('rechazado');
      state.cancels += 1;
      const order = state.orders.find((each) => each.oid === id);
      state.orders = state.orders.filter((each) => each.oid !== id);
      if (order) state.statuses.set(order.cloid, { ...state.statuses.get(order.cloid), status: 'canceled' });
    },
    async status(cloid) {
      const known = state.statuses.get(cloid);
      if (!known) return { status: 'unknownOid' };
      return { status: 'order', order: { status: known.status, order: { oid: known.oid, sz: String(known.sz), origSz: String(known.origSz) } } };
    },
    fillsSince: async (time) => state.fills.filter((each) => each.time >= time),
  };
  return ex;
}

test('si una comprobación falla a medias, se cancelan sus órdenes, se cierra su posición y siguen las demás', async () => {
  const ex = fakeExchange();
  const said = [];
  const rows = await runChecks(ex, [
    {
      key: 'a',
      name: 'se rompe',
      run: async (exchange) => {
        await exchange.order({ isBuy: true, size: 0.0002, cloid: 'c1' });
        await exchange.order({ isBuy: true, size: 0.0002, tif: 'Gtc', cloid: 'c2' });
        throw new Error('se cortó la red');
      },
    },
    { key: 'b', name: 'va bien', run: async (exchange) => ({ ok: (await exchange.position()) === 0, detail: 'empieza limpio' }) },
  ], { say: (text) => said.push(text) });
  assert.deepEqual(rows.map(({ key, ok }) => [key, ok]), [['a', false], ['b', true], ['fin', true]]);
  assert.match(rows[0].detail, /se cortó la red/);
  assert.deepEqual([ex.state.pos, ex.state.orders.length], [0, 0]);
  assert.equal(said.length, 2);
  assert.match(formatTable(rows), /a\s+\| se rompe\s+\| FALLO\s+\| error: se cortó la red/);
});

test('si no se puede limpiar, lo dice y cuenta como fallo', async () => {
  const ex = fakeExchange();
  const rows = await runChecks(ex, [{
    key: 'a',
    name: 'deja una orden',
    run: async (exchange) => {
      await exchange.order({ isBuy: true, size: 0.0002, tif: 'Gtc', cloid: 'c1' });
      exchange.state.failCancel = true;
      return { ok: true, detail: 'hecho' };
    },
  }]);
  assert.deepEqual(rows.map(({ ok }) => ok), [false, false]);
  assert.match(rows[0].detail, /LIMPIEZA: no quedó limpio: rechazado/);
}, { timeout: 120_000 });

test('las comprobaciones reales, contra el exchange de mentira: acaban limpias y con su tabla', { timeout: 120_000 }, async () => {
  const ex = fakeExchange();
  const rows = await runChecks(ex, CHECKS);
  assert.deepEqual(rows.map(({ key }) => key), ['1', '2', '3', '12', 'sltp', 'fin']);
  assert.ok(rows.every(({ ok }) => ok), formatTable(rows));
  assert.deepEqual([ex.state.pos, ex.state.orders.length], [0, 0]);
  const byKey = Object.fromEntries(rows.map((row) => [row.key, row.detail]));
  assert.match(byKey['2'], /2\.ª error «Order has duplicate cloid»/);
  assert.match(byKey['3'], /nunca enviado: unknownOid/);
  assert.match(byKey.sltp, /siguen vivos los dos/);
  // Todas las órdenes, del tamaño mínimo o su doble.
  const minimum = minOrderSize(100_000, 5);
  assert.ok(ex.state.fills.every(({ sz }) => sz <= 2 * minimum + 1e-9), JSON.stringify(ex.state.fills));
});

// ── La cuenta ────────────────────────────────────────────────────────────────

const SIGNER = `0x${'1'.repeat(40)}`;
const MASTER = `0x${'2'.repeat(40)}`;

test('la cuenta sale del papel de la clave en el exchange; si no se sabe, no se hace nada', (t) => {
  assert.equal(resolveAccount({ signer: SIGNER, role: { role: 'user' } }), SIGNER);
  assert.equal(resolveAccount({ signer: SIGNER, role: { role: 'agent', data: { user: MASTER } } }), MASTER);
  assert.equal(resolveAccount({ signer: SIGNER, role: { role: 'agent', data: { user: MASTER } }, given: MASTER.toUpperCase().replace('0X', '0x') }), MASTER);
  assert.throws(() => resolveAccount({ signer: SIGNER, role: { role: 'agent', data: { user: MASTER } }, given: SIGNER }), /no es la cuenta/);
  assert.throws(() => resolveAccount({ signer: SIGNER, role: { role: 'user' }, given: MASTER }), /no es la cuenta/);
  for (const role of [undefined, {}, { role: 'missing' }, { role: 'vault' }, { role: 'subAccount', data: { master: MASTER } }, { role: 'agent', data: {} }]) {
    assert.throws(() => resolveAccount({ signer: SIGNER, role }), checks.RefusedError, JSON.stringify(role));
  }
  const dir = tempDir(t);
  const file = path.join(dir, 'cuenta');
  assert.equal(readAddressFile(undefined), null);
  fs.writeFileSync(file, `${MASTER}\n`);
  assert.equal(readAddressFile(file), MASTER);
  fs.writeFileSync(file, 'no es una dirección');
  assert.throws(() => readAddressFile(file), /no contiene una dirección/);
  assert.throws(() => readAddressFile('cuenta'), /ruta absoluta/);
});

/**
 * Un cliente de Hyperliquid de mentira, con una cuenta por dirección. Lo que firma
 * una wallet de API actúa sobre su cuenta principal, como en el exchange.
 */
function fakeHyperliquid({ roles = { [SIGNER]: { role: 'agent', data: { user: MASTER } } } } = {}) {
  const accounts = new Map();
  const of = (address) => {
    if (!accounts.has(address)) accounts.set(address, { pos: 0, orders: [] });
    return accounts.get(address);
  };
  let oid = 0;
  const statuses = new Map();
  const make = ({ address = null } = {}) => ({
    signerAddress: SIGNER,
    address: address ?? SIGNER,
    userRole: async (user) => {
      if (!roles[user]) throw new Error('sin respuesta');
      return roles[user];
    },
    getAssetMeta: async () => ({ index: 0, szDecimals: 5 }),
    getAllMids: async () => ({ BTC: '100000' }),
    getClearinghouseState: async (user) => ({ assetPositions: of(user).pos ? [{ position: { coin: 'BTC', szi: String(of(user).pos) } }] : [] }),
    getFrontendOpenOrders: async (user) => of(user).orders.map((order) => ({ coin: 'BTC', oid: order.oid, cloid: order.c })),
    _buildLimitOrder: (order) => ({ ...order, kind: 'limit' }),
    _buildTriggerOrder: (order) => ({ ...order, kind: 'trigger' }),
    async _sendAction(action) {
      const target = of(roles[SIGNER]?.role === 'agent' ? roles[SIGNER].data.user : SIGNER);
      const [order] = action.orders;
      oid += 1;
      statuses.set(order.cloid, oid);
      if (order.kind === 'limit' && order.tif === 'Ioc') {
        const size = Number(order.size) * (order.isBuy ? 1 : -1);
        target.pos = order.reduceOnly ? Number((target.pos + Math.max(-Math.abs(target.pos), Math.min(Math.abs(target.pos), size))).toFixed(8)) : Number((target.pos + size).toFixed(8));
        return { response: { data: { statuses: [{ filled: { oid, totalSz: order.size } }] } } };
      }
      target.orders.push({ oid, c: order.cloid });
      return { response: { data: { statuses: [{ resting: { oid } }] } } };
    },
    async cancelOrder(_index, id) {
      for (const account of accounts.values()) account.orders = account.orders.filter((order) => order.oid !== id);
    },
    getOrderStatus: async (cloid) => (statuses.has(cloid) ? { status: 'order', order: { status: 'open', order: { oid: statuses.get(cloid) } } } : { status: 'unknownOid' }),
    getUserFillsByTime: async () => [],
  });
  return { make, of };
}

test('con la clave de una wallet de API, todo se lee y se limpia en la cuenta principal', async () => {
  const hl = fakeHyperliquid();
  const { client, account, role } = await connect({ privateKey: KEY, makeClient: hl.make });
  assert.deepEqual([account, role, client.address], [MASTER, 'agent', MASTER]);
  const ex = await createExchange(client, 'BTC', account);
  const rows = await runChecks(ex, [{
    key: 'a',
    name: 'abre y deja órdenes',
    run: async (exchange) => {
      await exchange.order({ isBuy: true, size: 0.0002, price: 105_000, cloid: '0xa' });
      await exchange.order({ isBuy: true, size: 0.0002, price: 80_000, tif: 'Gtc', cloid: '0xb' });
      await exchange.trigger({ isBuy: false, size: 0.0002, triggerPx: 80_000, tpsl: 'sl', cloid: '0xc' });
      return { ok: (await exchange.position()) > 0, detail: 'abierta' };
    },
  }]);
  assert.ok(rows.every(({ ok }) => ok), formatTable(rows));
  assert.deepEqual([hl.of(MASTER).pos, hl.of(MASTER).orders.length], [0, 0], 'la principal queda limpia');
  // Un cliente que leyera la dirección de la clave no vería nada que limpiar: se rechaza.
  await assert.rejects(createExchange(hl.make({}), 'BTC', MASTER), checks.RefusedError);
});

test('si no se sabe el papel de la clave, no se crea nada que pueda enviar órdenes', async () => {
  const hl = fakeHyperliquid({ roles: {} });
  let made = 0;
  await assert.rejects(connect({ privateKey: KEY, makeClient: (options) => { made += 1; return hl.make(options); } }), /No se pudo saber el papel/);
  assert.equal(made, 1, 'solo el de consulta');
  const wrong = fakeHyperliquid({ roles: { [SIGNER]: { role: 'user' } } });
  await assert.rejects(connect({ privateKey: KEY, given: MASTER, makeClient: wrong.make }), /no es la cuenta/);
});

// ── Lo que se escapa ─────────────────────────────────────────────────────────

test('un 429 al consultar el estado mientras se envía la orden no tumba nada: todo acaba cancelado', async () => {
  const ex = fakeExchange();
  const send = ex.order;
  let pending = false;
  ex.order = async (input) => {
    pending = input.tif === 'Gtc';
    try {
      if (pending) await new Promise((resolve) => { setTimeout(resolve, 700); });
      return await send(input);
    } finally {
      pending = false;
    }
  };
  const status = ex.status;
  ex.status = async (cloid) => {
    if (pending) throw Object.assign(new Error('429 Too Many Requests'), { status: 429 });
    return status(cloid);
  };
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  try {
    const rows = await runChecks(ex, CHECKS.filter(({ key }) => key === '3'));
    assert.deepEqual(rows.map(({ key }) => key), ['3', 'fin']);
    assert.match(rows[0].detail, /mientras se enviaba: [^;]*error×/);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, []);
  assert.deepEqual([ex.state.pos, ex.state.orders.length], [0, 0]);
  assert.ok(ex.state.cancels >= 1);
});

test('si la orden falla mientras se consulta, la consulta se para y se limpia', async () => {
  const ex = fakeExchange();
  ex.order = async () => { throw new Error('se cayó la red'); };
  const rows = await Promise.race([
    runChecks(ex, CHECKS.filter(({ key }) => key === '3')),
    new Promise((_resolve, reject) => { setTimeout(() => reject(new Error('no acabó: la consulta siguió')), 20_000); }),
  ]);
  assert.match(rows[0].detail, /se cayó la red/);
});

function fakeProcess() {
  const proc = new EventEmitter();
  proc.exits = [];
  proc.exit = (code) => proc.exits.push(code);
  return proc;
}

test('un error que se escapa a mitad limpia antes de salir con 1', async () => {
  const ex = fakeExchange();
  const proc = fakeProcess();
  const said = [];
  let release;
  const running = runGuarded(ex, [{
    key: 'a',
    name: 'se queda colgada',
    run: async (exchange) => {
      await exchange.order({ isBuy: true, size: 0.0002, cloid: 'c1' });
      await exchange.order({ isBuy: true, size: 0.0002, tif: 'Gtc', cloid: 'c2' });
      await new Promise((resolve) => { release = resolve; });
      return { ok: true, detail: '' };
    },
  }], { say: (text) => said.push(text), proc });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  proc.emit('unhandledRejection', new Error('429 sin atender'));
  proc.emit('uncaughtException', new Error('otra más'));
  await new Promise((resolve) => { setTimeout(resolve, 500); });
  assert.deepEqual(proc.exits, [1], 'una sola salida');
  assert.deepEqual([ex.state.pos, ex.state.orders.length], [0, 0]);
  assert.ok(said.some((text) => /Error inesperado \(429 sin atender\)/.test(text)));
  release();
  await running;
  assert.equal(proc.listenerCount('unhandledRejection'), 0);
});

test('Ctrl-C dos veces, o SIGHUP, no corta: se salta lo que queda y se limpia', async () => {
  const ex = fakeExchange();
  const proc = fakeProcess();
  const ran = [];
  const rows = await runGuarded(ex, [
    {
      key: 'a',
      name: 'primera',
      run: async (exchange) => {
        ran.push('a');
        await exchange.order({ isBuy: true, size: 0.0002, cloid: 'c1' });
        proc.emit('SIGINT');
        proc.emit('SIGINT');
        proc.emit('SIGHUP');
        return { ok: true, detail: 'hecha' };
      },
    },
    { key: 'b', name: 'segunda', run: async () => { ran.push('b'); return { ok: true, detail: '' }; } },
  ], { proc });
  assert.deepEqual(ran, ['a']);
  assert.deepEqual(rows.map(({ key, ok }) => [key, ok]), [['a', true], ['b', false], ['fin', true]]);
  assert.deepEqual([proc.exits, ex.state.pos], [[], 0]);
  assert.equal(proc.listenerCount('SIGINT') + proc.listenerCount('SIGHUP') + proc.listenerCount('SIGTERM'), 0);
});
