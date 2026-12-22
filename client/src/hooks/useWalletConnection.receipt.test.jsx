import { render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// `waitForTransactionReceipt` se prueba como lo usan las pantallas que firman:
// a través de <WalletProvider> y useWalletConnection(). Solo se sustituyen los
// bordes de red (wagmi y el cliente público de viem); la normalización del
// estado del recibo y el rescate tras un error son el código real.
const { publicClients, account } = vi.hoisted(() => ({
  publicClients: new Map(),
  account: { address: '0x00000000000000000000000000000000000000ff', chainId: 84532 },
}));

vi.mock('wagmi', () => ({
  WagmiProvider: ({ children }) => children,
  createConfig: () => ({}),
  useAccount: () => ({ address: account.address, chainId: account.chainId, connector: null, isConnected: true }),
  useConnect: () => ({ connectors: [], connectAsync: vi.fn() }),
  useDisconnect: () => ({ disconnectAsync: vi.fn(() => Promise.resolve()) }),
  useSwitchChain: () => ({ switchChainAsync: vi.fn() }),
  useReconnect: () => ({ reconnectAsync: vi.fn(() => Promise.resolve()) }),
}));
vi.mock('wagmi/connectors', () => ({ injected: () => ({}), walletConnect: () => ({}) }));
vi.mock('../lib/wallet/clients', () => ({
  SUPPORTED_CHAINS: [],
  buildWagmiTransports: () => ({}),
  getPublicClientForChain: (chainId) => publicClients.get(Number(chainId)) || null,
}));

import { WalletProvider, useWalletConnection } from './useWalletConnection';

const HASH = '0x1111111111111111111111111111111111111111111111111111111111111111';

async function renderWallet() {
  const ref = { current: null };
  function Probe() {
    ref.current = useWalletConnection();
    return null;
  }
  render(<WalletProvider><Probe /></WalletProvider>);
  await waitFor(() => expect(ref.current?.waitForTransactionReceipt).toBeTypeOf('function'));
  return ref;
}

function clientReturning(receipt) {
  return {
    waitForTransactionReceipt: vi.fn().mockResolvedValue(receipt),
    getTransactionReceipt: vi.fn(),
  };
}

beforeEach(() => {
  publicClients.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('waitForTransactionReceipt: estado del recibo normalizado', () => {
  // Cada forma en que un RPC o viem puede devolver `status`. El contrato del
  // hook: 1 = éxito, 0 = revertida, null = desconocido (no es fallo).
  const CASES = [
    ['success', 1], ['reverted', 0],
    ['  SUCCESS ', 1], ['failed', 0], ['true', 1], ['false', 0],
    ['0x1', 1], ['0x0', 0], ['0x01', 1], ['0x2', 0],
    ['1', 1], ['0', 0], ['2', 0],
    [1, 1], [0, 0], [2, 0],
    [1n, 1], [0n, 0],
    [true, 1], [false, 0],
    [null, null], [undefined, null], ['pending', null], ['0xzz', null], [{}, null],
  ];

  const label = (v) => (typeof v === 'bigint' ? `${v}n` : JSON.stringify(v) ?? String(v));
  it.each(CASES.map(([raw, expected]) => ({ raw, expected, name: `${label(raw)} → ${label(expected)}` })))(
    'status del recibo $name', async ({ raw, expected }) => {
    const client = clientReturning({ transactionHash: HASH, blockNumber: 7n, status: raw });
    publicClients.set(84532, client);
    const wallet = await renderWallet();

    const receipt = await wallet.current.waitForTransactionReceipt(HASH, { chainId: 84532, pollMs: 10, timeoutMs: 50 });

    expect(receipt).toEqual({ transactionHash: HASH, blockNumber: 7n, status: expected });
    expect(client.waitForTransactionReceipt).toHaveBeenCalledWith(expect.objectContaining({
      hash: HASH, pollingInterval: 10, timeout: 50, confirmations: 1,
    }));
    },
  );

  it('usa la red conectada si no se pide otra, y completa el hash si el recibo no lo trae', async () => {
    publicClients.set(84532, clientReturning({ status: 'success' }));
    const wallet = await renderWallet();

    const receipt = await wallet.current.waitForTransactionReceipt(HASH);

    expect(receipt).toEqual({ transactionHash: HASH, status: 1 });
  });
});

describe('waitForTransactionReceipt: errores y rescate', () => {
  it('si la espera falla pero el nodo sí tiene el recibo, lo devuelve en vez de dar la tx por fallida', async () => {
    const client = {
      waitForTransactionReceipt: vi.fn().mockRejectedValue(new Error('Transaction receipt could not be found')),
      getTransactionReceipt: vi.fn().mockResolvedValue({ status: 'success', blockNumber: 9n }),
    };
    publicClients.set(84532, client);
    const wallet = await renderWallet();

    const receipt = await wallet.current.waitForTransactionReceipt(HASH, { chainId: 84532 });

    expect(receipt).toEqual({ transactionHash: HASH, blockNumber: 9n, status: 1 });
    expect(client.getTransactionReceipt).toHaveBeenCalledWith({ hash: HASH });
  });

  it('un recibo rescatado que dice revertida se entrega como 0', async () => {
    publicClients.set(84532, {
      waitForTransactionReceipt: vi.fn().mockRejectedValue(new Error('timeout')),
      getTransactionReceipt: vi.fn().mockResolvedValue({ transactionHash: HASH, status: 'reverted' }),
    });
    const wallet = await renderWallet();

    await expect(wallet.current.waitForTransactionReceipt(HASH, { chainId: 84532 }))
      .resolves.toEqual({ transactionHash: HASH, status: 0 });
  });

  it('si ni la espera ni el rescate encuentran el recibo, lanza un error normalizado de fase receipt', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const client = {
      waitForTransactionReceipt: vi.fn().mockRejectedValue(new Error('Timed out while waiting for transaction')),
      getTransactionReceipt: vi.fn().mockResolvedValue(null),
    };
    publicClients.set(84532, client);
    const wallet = await renderWallet();

    const pending = wallet.current.waitForTransactionReceipt(HASH, { chainId: 84532 });
    const outcome = pending.then(() => null, (err) => err);
    await vi.advanceTimersByTimeAsync(10_000);
    const err = await outcome;

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBeTruthy();
    expect(err.normalizedError).toEqual(expect.objectContaining({ message: err.message }));
    expect(client.getTransactionReceipt).toHaveBeenCalledTimes(5);
    await waitFor(() => expect(wallet.current.error).toBe(err.message));
  });

  it('sin cliente para la red pedida lanza chain_mismatch y no consulta nada', async () => {
    const wallet = await renderWallet();

    const err = await wallet.current.waitForTransactionReceipt(HASH, { chainId: 999 }).catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.normalizedError?.code).toBe('chain_mismatch');
    expect(err.message).toBe(err.normalizedError.message);
  });

  it('sin txHash lanza antes de tocar la red', async () => {
    const client = clientReturning({ status: 'success' });
    publicClients.set(84532, client);
    const wallet = await renderWallet();

    await expect(wallet.current.waitForTransactionReceipt(null, { chainId: 84532 }))
      .rejects.toThrow('txHash es requerido');
    expect(client.waitForTransactionReceipt).not.toHaveBeenCalled();
  });
});
