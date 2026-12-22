/**
 * Cadena falsa para probar los planes de Uniswap sin red.
 *
 * Sustituye el provider de `onChainManager` por uno cuyo `call()` responde
 * por ABI: cada contrato se declara con su ABI y sus métodos, y Multicall3 se
 * resuelve llamando a esos mismos contratos. Así corren de verdad los
 * cargadores de contexto, `getContract`, `aggregate` y el quoter; lo único
 * falso es lo que la cadena contestaría.
 *
 * Cualquier lectura no declarada lanza, y el precio nativo (que en producción
 * sale de Hyperliquid) se fija aquí: estos tests nunca salen a la red.
 */

const { mock } = require('node:test');
const { ethers } = require('ethers');

const onChainManager = require('../../src/services/onchain-manager.service');
const marketService = require('../../src/services/market.service');

const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MULTICALL3_IFACE = new ethers.Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
  'function getEthBalance(address addr) view returns (uint256 balance)',
]);

/** `prices`: lo que devolvería `marketService.getAllPrices()` (mids de Hyperliquid). */
function createFakeChain({ gasPrice = 10_000_000n, nativeUsdPrice = 3000, prices = null } = {}) {
  const contracts = new Map();
  const nativeBalances = new Map();
  const reads = [];
  // Lecturas a contratos o métodos no declarados: el código puede tragarse el
  // error (allowFailure, catch), así que el test puede comprobar cuáles hubo.
  const misses = [];

  /** Saldo nativo (ETH) de una dirección, para getEthBalance y getBalance. */
  function setNativeBalance(address, amount) {
    nativeBalances.set(ethers.getAddress(address).toLowerCase(), BigInt(amount));
  }
  const nativeBalanceOf = (address) => nativeBalances.get(ethers.getAddress(address).toLowerCase()) ?? 0n;

  /** `methods[name](...args)` devuelve el array de salidas del ABI. */
  function define(address, abi, methods) {
    const key = ethers.getAddress(address).toLowerCase();
    const entry = contracts.get(key) || { ifaces: [], methods: {} };
    entry.ifaces.push(new ethers.Interface(abi));
    Object.assign(entry.methods, methods);
    contracts.set(key, entry);
  }

  async function call(tx) {
    const to = ethers.getAddress(tx.to).toLowerCase();
    if (to === MULTICALL3_ADDRESS.toLowerCase()) {
      const parsed = MULTICALL3_IFACE.parseTransaction({ data: tx.data });
      if (parsed?.name === 'getEthBalance') {
        reads.push(`getEthBalance(${parsed.args[0]})`);
        return MULTICALL3_IFACE.encodeFunctionResult('getEthBalance', [nativeBalanceOf(parsed.args[0])]);
      }
      const [subcalls] = parsed.args;
      const results = [];
      for (const sub of subcalls) {
        try {
          results.push([true, await call({ to: sub.target, data: sub.callData })]);
        } catch (err) {
          if (!sub.allowFailure) throw err;
          results.push([false, '0x']);
        }
      }
      return MULTICALL3_IFACE.encodeFunctionResult('aggregate3', [results]);
    }
    const entry = contracts.get(to);
    if (!entry) {
      misses.push(`${String(tx.data).slice(0, 10)}@${ethers.getAddress(tx.to)}`);
      throw new Error(`cadena falsa: no hay contrato en ${tx.to}`);
    }
    for (const iface of entry.ifaces) {
      const parsed = iface.parseTransaction({ data: tx.data });
      if (!parsed) continue;
      const handler = entry.methods[parsed.name];
      if (!handler) {
        misses.push(`${parsed.name}@${ethers.getAddress(tx.to)}`);
        throw new Error(`cadena falsa: ${parsed.name} no está declarado en ${tx.to}`);
      }
      reads.push(`${parsed.name}@${ethers.getAddress(tx.to)}`);
      return iface.encodeFunctionResult(parsed.fragment, await handler(...parsed.args));
    }
    misses.push(`${String(tx.data).slice(0, 10)}@${ethers.getAddress(tx.to)}`);
    throw new Error(`cadena falsa: llamada desconocida a ${tx.to}`);
  }

  const provider = {
    call,
    getFeeData: async () => ({ gasPrice, maxFeePerGas: null, maxPriorityFeePerGas: null }),
    estimateGas: async () => { throw new Error('cadena falsa: estimateGas no está declarado'); },
    getBalance: async (address) => nativeBalanceOf(address),
  };

  /** Instala la cadena; devuelve la función que la retira. */
  function install() {
    const mocks = [
      mock.method(onChainManager, 'buildProvider', () => { throw new Error('cadena falsa: provider real pedido'); }),
      mock.method(onChainManager, 'getProvider', () => provider),
      mock.method(marketService, 'getAllPrices', async () => ({ ...(prices || { ETH: String(nativeUsdPrice) }) })),
    ];
    return () => mocks.forEach((m) => m.mock.restore());
  }

  return { define, setNativeBalance, install, provider, reads, misses };
}

module.exports = { createFakeChain, MULTICALL3_ADDRESS };
