import { renderHook, act, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usePositionActionFlow, POSITION_ACTION_STEP } from './usePositionActionFlow';

const { uniswapApi } = vi.hoisted(() => ({
  uniswapApi: { preparePositionAction: vi.fn(), finalizePositionAction: vi.fn(), getOperation: vi.fn() },
}));
const walletMock = vi.hoisted(() => ({
  isConnected: true,
  address: '0x00000000000000000000000000000000000000ff',
  chainId: 8453,
  preflightTransaction: vi.fn(),
  submitTransactionDetailed: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
}));
vi.mock('../../../services/api', () => ({ uniswapApi }));
vi.mock('../../../hooks/useWalletConnection', () => ({ useWalletConnection: () => walletMock }));

const H = (c) => `0x${c.repeat(64)}`;
const tx = (label) => ({ kind: label, label, to: '0x00000000000000000000000000000000000000aa', data: '0x12', value: '0x0', chainId: 8453 });
const PLAN = {
  network: 'base', version: 'v3', walletAddress: walletMock.address, positionIdentifier: '77',
  conversionAfterTx: 0,
  txPlan: [tx('withdraw'), tx('approve-estimado'), tx('swap-estimado')],
  quoteSummary: {},
};
const conversion = (txPlan, priorTxHashes) => ({ ...PLAN, conversionAfterTx: undefined, txPlan, priorTxHashes });
const buildPayload = (_action, form) => ({ ...form });
// El formulario trae otra posición: manda la del plan firmado.
const initialFormState = { network: 'base', version: 'v3', positionIdentifier: 'vieja', slippageBps: 100 };

function setup(onFinalized = vi.fn()) {
  const hook = renderHook(() => usePositionActionFlow({
    action: 'close-to-usdc', initialFormState, buildPayload, prefilledPrepareResult: PLAN, onFinalized,
  }));
  return { ...hook, onFinalized };
}
const sentLabels = () => walletMock.submitTransactionDetailed.mock.calls.map(([sent]) => sent.label);

describe('usePositionActionFlow · cierre a estable', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    walletMock.preflightTransaction.mockResolvedValue({ gas: '0x5208' });
    uniswapApi.finalizePositionAction.mockResolvedValue({ operationId: 1, status: 'done', result: {} });
    const hashes = ['a', 'b', 'c', 'd', 'e'].map(H);
    walletMock.submitTransactionDetailed.mockImplementation(async () => ({ hash: hashes.shift() }));
    walletMock.waitForTransactionReceipt.mockImplementation(async (hash) => ({ status: 1, transactionHash: hash }));
  });

  it('minado el retiro, firma los swaps rehechos y no los estimados', async () => {
    uniswapApi.preparePositionAction.mockResolvedValueOnce(conversion([tx('swap-real')], [H('a')]));
    const { result, onFinalized } = setup();
    await act(() => result.current.handleExecute());
    expect(uniswapApi.preparePositionAction).toHaveBeenCalledTimes(1);
    expect(uniswapApi.preparePositionAction).toHaveBeenCalledWith('close-to-usdc', expect.objectContaining({
      positionIdentifier: '77', slippageBps: 100, withdrawTxHashes: [H('a')],
    }));
    expect(sentLabels()).toEqual(['withdraw', 'swap-real']);
    expect(uniswapApi.finalizePositionAction).toHaveBeenCalledWith('close-to-usdc', expect.objectContaining({ txHashes: [H('a'), H('b')] }));
    expect(onFinalized).toHaveBeenCalledTimes(1);
  });

  it('si el swap revierte, no finaliza (no archiva) y Reintentar solo convierte', async () => {
    uniswapApi.preparePositionAction.mockResolvedValueOnce(conversion([tx('swap-real')], [H('a')]));
    walletMock.waitForTransactionReceipt
      .mockResolvedValueOnce({ status: 1, transactionHash: H('a') })
      .mockResolvedValueOnce({ status: 0, transactionHash: H('b') });
    const { result, onFinalized } = setup();
    await act(() => result.current.handleExecute());
    await waitFor(() => expect(result.current.step).toBe(POSITION_ACTION_STEP.ERROR));
    expect(result.current.canResume).toBe(true);
    expect(onFinalized).not.toHaveBeenCalled();

    uniswapApi.preparePositionAction.mockResolvedValueOnce(conversion([tx('swap-2')], [H('a')]));
    await act(() => result.current.handlePrepare());
    expect(uniswapApi.preparePositionAction).toHaveBeenLastCalledWith('close-to-usdc', expect.objectContaining({
      positionIdentifier: '77', withdrawTxHashes: [H('a'), H('b')],
    }));
    await act(() => result.current.handleExecute());
    expect(sentLabels()).toEqual(['withdraw', 'swap-real', 'swap-2']);
    expect(uniswapApi.finalizePositionAction).toHaveBeenCalledWith('close-to-usdc', expect.objectContaining({ txHashes: [H('a'), H('c')] }));
    expect(onFinalized).toHaveBeenCalledTimes(1);
  });

  it('si no se puede preparar la conversión, no firma los swaps estimados', async () => {
    uniswapApi.preparePositionAction.mockRejectedValueOnce(new Error('RPC caído'));
    const { result, onFinalized } = setup();
    await act(() => result.current.handleExecute());
    await waitFor(() => expect(result.current.step).toBe(POSITION_ACTION_STEP.ERROR));
    expect(result.current.error).toBe('RPC caído');
    expect(result.current.canResume).toBe(true);
    expect(sentLabels()).toEqual(['withdraw']);
    expect(onFinalized).not.toHaveBeenCalled();
  });

  it('si ya estaba todo convertido, termina sin firmar nada más', async () => {
    uniswapApi.preparePositionAction.mockResolvedValueOnce(conversion([tx('swap-real')], [H('a')]));
    uniswapApi.finalizePositionAction.mockRejectedValueOnce(new Error('red'));
    const { result, onFinalized } = setup();
    await act(() => result.current.handleExecute());
    await waitFor(() => expect(result.current.step).toBe(POSITION_ACTION_STEP.ERROR));
    uniswapApi.preparePositionAction.mockResolvedValueOnce(conversion([], [H('a'), H('b')]));
    await act(() => result.current.handlePrepare());
    await act(() => result.current.handleExecute());
    expect(sentLabels()).toEqual(['withdraw', 'swap-real']);
    expect(uniswapApi.finalizePositionAction).toHaveBeenLastCalledWith('close-to-usdc', expect.objectContaining({ txHashes: [H('a'), H('b')] }));
    expect(onFinalized).toHaveBeenCalledTimes(1);
  });

  it('si el retiro revierte, Reintentar prepara el cierre entero', async () => {
    walletMock.waitForTransactionReceipt.mockResolvedValueOnce({ status: 0, transactionHash: H('a') });
    const { result } = setup();
    await act(() => result.current.handleExecute());
    await waitFor(() => expect(result.current.step).toBe(POSITION_ACTION_STEP.ERROR));
    expect(result.current.canResume).toBe(false);
  });

  it('la preparación automática (cobrar fees) se lanza una sola vez', async () => {
    uniswapApi.preparePositionAction.mockImplementation(async () => ({ ...PLAN, conversionAfterTx: undefined }));
    const { result } = renderHook(() => usePositionActionFlow({
      action: 'collect-fees', initialFormState, buildPayload, autoPrepare: true,
    }));
    await waitFor(() => expect(result.current.step).toBe(POSITION_ACTION_STEP.REVIEW));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(uniswapApi.preparePositionAction).toHaveBeenCalledTimes(1);
  });
});
