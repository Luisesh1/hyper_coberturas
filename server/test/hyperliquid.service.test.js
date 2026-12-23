const test = require('node:test');
const assert = require('node:assert/strict');

const httpClient = require('../src/shared/platform/http/http-client');
const HyperliquidService = require('../src/services/hyperliquid.service');

test('HyperliquidService reintenta lecturas /info cuando recibe 429', async () => {
  const originalPost = httpClient.post;
  let attempts = 0;

  httpClient.post = async () => {
    attempts += 1;
    if (attempts === 1) {
      const err = new Error('rate limited');
      err.response = {
        status: 429,
        headers: { 'retry-after': '0.01' },
        data: { error: 'rate limited' },
      };
      throw err;
    }
    return { data: { BTC: '100000' } };
  };

  try {
    const service = new HyperliquidService({});
    const mids = await service.getAllMids();

    assert.equal(attempts, 2);
    assert.deepEqual(mids, { BTC: '100000' });
  } finally {
    httpClient.post = originalPost;
  }
});

test('getFrontendOpenOrders pide las ordenes con datos de trigger y propaga el fallo', async () => {
  const originalPost = httpClient.post;
  const bodies = [];
  httpClient.post = async (_url, body) => { bodies.push(body); return { data: [{ oid: 1 }] }; };
  try {
    const service = new HyperliquidService({});
    assert.deepEqual(await service.getFrontendOpenOrders('0xabc'), [{ oid: 1 }]);
    assert.deepEqual(bodies, [{ type: 'frontendOpenOrders', user: '0xabc' }]);
    httpClient.post = async () => ({ data: { status: 'err', response: 'nope' } });
    await assert.rejects(service.getFrontendOpenOrders('0xabc'));
  } finally {
    httpClient.post = originalPost;
  }
});

// ------------------------------------------------------------------
// Firma por red: 'a' = mainnet, 'b' = testnet
// ------------------------------------------------------------------
const { ethers } = require('ethers');
const { encode: msgpackEncode } = require('@msgpack/msgpack');
const config = require('../src/config');

// Clave desechable solo para tests (no corresponde a ninguna cuenta real).
const THROWAWAY_KEY = '0x' + '11'.repeat(32);
const SIGN_DOMAIN = {
  name: 'Exchange',
  version: '1',
  chainId: 1337,
  verifyingContract: '0x0000000000000000000000000000000000000000',
};
const SIGN_TYPES = {
  Agent: [
    { name: 'source', type: 'string' },
    { name: 'connectionId', type: 'bytes32' },
  ],
};

function expectedConnectionId(action, nonce) {
  const packed = msgpackEncode(action);
  const data = new Uint8Array(packed.length + 8 + 1);
  data.set(packed);
  new DataView(data.buffer).setBigUint64(packed.length, BigInt(nonce), false);
  return ethers.keccak256(data);
}

async function signWith(isTestnet) {
  const original = config.hyperliquid.isTestnet;
  config.hyperliquid.isTestnet = isTestnet;
  try {
    const service = new HyperliquidService({ privateKey: THROWAWAY_KEY });
    const action = { type: 'cancel', cancels: [{ a: 0, o: 1 }] };
    const nonce = 1700000000000;
    const sig = await service._signAction(action, nonce);
    return { sig, connectionId: expectedConnectionId(action, nonce), address: service.signerAddress };
  } finally {
    config.hyperliquid.isTestnet = original;
  }
}

test('la firma en testnet usa source "b" y recupera la wallet', async () => {
  const { sig, connectionId, address } = await signWith(true);
  const signature = ethers.Signature.from(sig).serialized;
  assert.equal(ethers.verifyTypedData(SIGN_DOMAIN, SIGN_TYPES, { source: 'b', connectionId }, signature), address);
  assert.notEqual(ethers.verifyTypedData(SIGN_DOMAIN, SIGN_TYPES, { source: 'a', connectionId }, signature), address);
});

test('la firma en mainnet usa source "a" y recupera la wallet', async () => {
  const { sig, connectionId, address } = await signWith(false);
  const signature = ethers.Signature.from(sig).serialized;
  assert.equal(ethers.verifyTypedData(SIGN_DOMAIN, SIGN_TYPES, { source: 'a', connectionId }, signature), address);
  assert.notEqual(ethers.verifyTypedData(SIGN_DOMAIN, SIGN_TYPES, { source: 'b', connectionId }, signature), address);
});

// Carga la config REAL en un proceso hijo con un entorno explicito (sin heredar
// el del desarrollador ni server/.env), firma una accion con una clave
// desechable, intercepta el POST y devuelve lo que se habria enviado.
function signInChild(env) {
  const { spawnSync } = require('node:child_process');
  const script = `
    const httpClient = require('./src/shared/platform/http/http-client');
    const posted = [];
    httpClient.post = async (url, body) => { posted.push({ url, body }); return { data: { status: 'ok' } }; };
    const config = require('./src/config');
    const HyperliquidService = require('./src/services/hyperliquid.service');
    (async () => {
      const service = new HyperliquidService({ privateKey: ${JSON.stringify(THROWAWAY_KEY)} }).withOrigin('manual');
      const action = { type: 'cancel', cancels: [{ a: 0, o: 1 }] };
      await service._sendAction(action);
      console.log(JSON.stringify({ isTestnet: config.hyperliquid.isTestnet, address: service.signerAddress, posted }));
    })().catch((e) => { console.error(e.stack); process.exit(1); });
  `;
  return spawnSync(process.execPath, ['-e', script], {
    cwd: require('node:path').join(__dirname, '..'),
    encoding: 'utf8',
    // dotenv no pisa variables ya definidas y config trata '' como no definida:
    // asi un server/.env local no contamina el hijo.
    env: { NODE_ENV: 'development', HL_API_URL: '', HL_WS_URL: '', HL_NETWORK: '', ...env },
  });
}

function recoverSource(out) {
  const { address, posted } = out;
  const { action, nonce, signature } = posted[0].body;
  const connectionId = expectedConnectionId(action, nonce);
  const serialized = ethers.Signature.from(signature).serialized;
  const sources = ['a', 'b'].filter(
    (source) => ethers.verifyTypedData(SIGN_DOMAIN, SIGN_TYPES, { source, connectionId }, serialized) === address
  );
  return sources;
}

test('config real: hosts testnet firman con source "b" en el POST', () => {
  const r = signInChild({
    HL_API_URL: 'https://api.hyperliquid-testnet.xyz',
    HL_WS_URL: 'wss://api.hyperliquid-testnet.xyz/ws',
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.isTestnet, true);
  assert.equal(out.posted[0].url, 'https://api.hyperliquid-testnet.xyz/exchange');
  assert.deepEqual(recoverSource(out), ['b']);
});

test('config real: HL_NETWORK=testnet con host propio firma con "b"', () => {
  const r = signInChild({
    HL_API_URL: 'https://hl-proxy.example.com',
    HL_WS_URL: 'wss://hl-proxy.example.com/ws',
    HL_NETWORK: 'testnet',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(recoverSource(JSON.parse(r.stdout.trim().split('\n').pop())), ['b']);
});

test('config real: sin HL_* (valores por defecto) firma con source "a"', () => {
  const r = signInChild({});
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.isTestnet, false);
  assert.equal(out.posted[0].url, 'https://api.hyperliquid.xyz/exchange');
  assert.deepEqual(recoverSource(out), ['a']);
});

test('config real: hosts mainnet explicitos firman con "a"', () => {
  const r = signInChild({
    HL_API_URL: 'https://api.hyperliquid.xyz',
    HL_WS_URL: 'wss://api.hyperliquid.xyz/ws',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(recoverSource(JSON.parse(r.stdout.trim().split('\n').pop())), ['a']);
});

test('config real: host desconocido sin HL_NETWORK impide arrancar', () => {
  const r = signInChild({ HL_API_URL: 'https://hl-testnet-proxy.example.com' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /HL_NETWORK/);
});

// Revision money-path m-4: un 200 sin `assetPositions` no dice "plano". Se
// trata como lectura fallida (la misma regla de "posicion desconocida").
test('money-path m-4: getPosition con un estado sin assetPositions lanza en vez de devolver "sin posicion"', async () => {
  const service = new HyperliquidService({});
  service.address = `0x${'b'.repeat(40)}`;
  for (const state of [null, {}, { assetPositions: null }, { marginSummary: {} }, 'oops']) {
    service.getClearinghouseState = async () => state;
    await assert.rejects(service.getPosition('ETH'), /assetPositions/, `estado ${JSON.stringify(state)}`);
  }
});

test('money-path m-4: getPosition con assetPositions valido sigue igual (vacio = sin posicion)', async () => {
  const service = new HyperliquidService({});
  service.address = `0x${'b'.repeat(40)}`;
  service.getClearinghouseState = async () => ({ assetPositions: [] });
  assert.equal(await service.getPosition('ETH'), null);
  service.getClearinghouseState = async () => ({ assetPositions: [{ position: { coin: 'ETH', szi: '0' } }] });
  assert.equal(await service.getPosition('ETH'), null);
  service.getClearinghouseState = async () => ({ assetPositions: [{ position: { coin: 'eth', szi: '-0.5' } }] });
  assert.deepEqual(await service.getPosition('ETH'), { coin: 'eth', szi: '-0.5' });
});
