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

test('la configuración por defecto es mainnet', () => {
  assert.equal(config.hyperliquid.isTestnet, false);
});
