const test = require('node:test');
const assert = require('node:assert/strict');

const { resolveHyperliquidNetwork } = require('../src/config/hyperliquid-network');
const { ConfigError } = require('../src/errors/app-error');

const MAIN = { apiUrl: 'https://api.hyperliquid.xyz', wsUrl: 'wss://api.hyperliquid.xyz/ws' };
const TEST = { apiUrl: 'https://api.hyperliquid-testnet.xyz', wsUrl: 'wss://api.hyperliquid-testnet.xyz/ws' };

test('hosts oficiales sin HL_NETWORK resuelven su red', () => {
  assert.deepEqual(resolveHyperliquidNetwork(MAIN), { isTestnet: false });
  assert.deepEqual(resolveHyperliquidNetwork(TEST), { isTestnet: true });
});

test('HL_NETWORK coincidente con el host oficial se acepta', () => {
  assert.equal(resolveHyperliquidNetwork({ ...MAIN, network: 'mainnet' }).isTestnet, false);
  assert.equal(resolveHyperliquidNetwork({ ...TEST, network: 'testnet' }).isTestnet, true);
});

test('HL_NETWORK que contradice un host oficial lanza ConfigError', () => {
  assert.throws(() => resolveHyperliquidNetwork({ ...MAIN, network: 'testnet' }), ConfigError);
  assert.throws(() => resolveHyperliquidNetwork({ ...TEST, network: 'mainnet' }), ConfigError);
});

test('REST y WS de redes distintas lanzan ConfigError', () => {
  assert.throws(() => resolveHyperliquidNetwork({ apiUrl: MAIN.apiUrl, wsUrl: TEST.wsUrl }), ConfigError);
  assert.throws(
    () => resolveHyperliquidNetwork({ apiUrl: TEST.apiUrl, wsUrl: MAIN.wsUrl, network: 'testnet' }),
    ConfigError
  );
});

test('host desconocido exige HL_NETWORK=mainnet|testnet', () => {
  const custom = { apiUrl: 'https://hl-proxy.example.com', wsUrl: 'wss://hl-proxy.example.com/ws' };
  assert.throws(() => resolveHyperliquidNetwork(custom), ConfigError);
  assert.throws(() => resolveHyperliquidNetwork({ ...custom, network: '' }), ConfigError);
  assert.equal(resolveHyperliquidNetwork({ ...custom, network: 'testnet' }).isTestnet, true);
  assert.equal(resolveHyperliquidNetwork({ ...custom, network: 'mainnet' }).isTestnet, false);
});

test('un host oficial con un WS desconocido usa la red del host oficial', () => {
  const r = resolveHyperliquidNetwork({ apiUrl: TEST.apiUrl, wsUrl: 'wss://ws-proxy.example.com/ws' });
  assert.equal(r.isTestnet, true);
});

test('se comparan hostnames parseados, no subcadenas', () => {
  const spoof = {
    apiUrl: 'https://api.hyperliquid.xyz.evil.com',
    wsUrl: 'wss://evil.com/api.hyperliquid.xyz/ws',
  };
  assert.throws(() => resolveHyperliquidNetwork(spoof), ConfigError);
  assert.equal(resolveHyperliquidNetwork({ ...spoof, network: 'testnet' }).isTestnet, true);
  // userinfo engañoso: el host real es evil.com
  assert.throws(
    () => resolveHyperliquidNetwork({ apiUrl: 'https://api.hyperliquid.xyz@evil.com', wsUrl: 'wss://evil.com/ws' }),
    ConfigError
  );
});

test('HL_NETWORK con otro valor o una URL inválida lanza ConfigError', () => {
  assert.throws(() => resolveHyperliquidNetwork({ ...MAIN, network: 'devnet' }), ConfigError);
  assert.throws(() => resolveHyperliquidNetwork({ apiUrl: 'no es una url', wsUrl: MAIN.wsUrl }), ConfigError);
});
