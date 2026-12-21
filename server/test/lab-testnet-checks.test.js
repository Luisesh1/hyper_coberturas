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
const {
  CHECKS, TESTNET_API_URL, assertSigningTestnet, assertTestnetUrl, formatTable, minOrderSize, readKeyFile, redact, runChecks, wirePrice,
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
  fs.writeFileSync(keyFile, KEY);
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
  fs.writeFileSync(keyFile, KEY);
  fs.writeFileSync(path.join(dir, '.env'), `HL_API_URL=${TESTNET_API_URL}\nHL_TESTNET_KEY_FILE=${keyFile}\n`);
  const result = runScript(dir, {});
  assert.equal(result.status, 2);
  assert.match(result.stdout, /HL_API_URL tiene que ser exactamente/);
});

test('tras prepararse, la configuración no carga .env y firma para testnet', (t) => {
  const dir = tempDir(t);
  const keyFile = path.join(dir, 'clave');
  fs.writeFileSync(keyFile, KEY);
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
  fs.writeFileSync(outside, `${KEY}\n`);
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

  for (const name of ['.env', '.env.testnet']) {
    fs.writeFileSync(path.join(dir, name), KEY);
    assert.throws(() => readKeyFile(path.join(dir, name)), /\.env/);
  }
});

test('un archivo que no es una clave se rechaza sin enseñar lo que contiene', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'clave');
  for (const content of ['secreto-que-no-es-clave', `${KEY}00`, `PRIVATE_KEY=${KEY}`]) {
    fs.writeFileSync(file, content);
    assert.throws(() => readKeyFile(file), (error) => /clave privada válida/.test(error.message)
      && !error.message.includes('secreto') && !error.message.includes('ab12'));
  }
});

test('el archivo de la clave dentro de este repositorio: el script se niega', () => {
  const inside = path.join(__dirname, 'lab-testnet-checks.test.js');
  const result = runScript(os.tmpdir(), { HL_API_URL: TESTNET_API_URL, HL_TESTNET_KEY_FILE: inside });
  assert.equal(result.status, 2);
  assert.match(result.stdout, /dentro de un repositorio/);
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
