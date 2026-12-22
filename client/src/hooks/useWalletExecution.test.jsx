import { renderHook, act, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useWalletExecution, WALLET_EXECUTION_STATE } from './useWalletExecution';

const { uniswapApi } = vi.hoisted(() => ({
  uniswapApi: {
    finalizePositionAction: vi.fn(),
    finalizeClaimFees: vi.fn(),
    getOperation: vi.fn(),
  },
}));

const walletMock = vi.hoisted(() => ({
  isConnected: true,
  address: '0x00000000000000000000000000000000000000ff',
  chainId: 42161,
  preflightTransaction: vi.fn(),
  submitTransactionDetailed: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
}));

vi.mock('../services/api', () => ({
  uniswapApi,
}));

vi.mock('./useWalletConnection', () => ({
  useWalletConnection: () => walletMock,
}));

describe('useWalletExecution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    walletMock.isConnected = true;
    walletMock.address = '0x00000000000000000000000000000000000000ff';
    walletMock.chainId = 42161;
    walletMock.preflightTransaction.mockResolvedValue({ gas: '0x5208' });
    walletMock.submitTransactionDetailed.mockResolvedValue({ hash: '0xaaaabbbbccccddddeeeeffff0000111122223333444455556666777788889999' });
    walletMock.waitForTransactionReceipt.mockResolvedValue({
      status: 1,
      transactionHash: '0xaaaabbbbccccddddeeeeffff0000111122223333444455556666777788889999',
    });
    uniswapApi.finalizePositionAction.mockResolvedValue({
      operationId: 17,
      status: 'queued',
      step: 'queued',
    });
    uniswapApi.finalizeClaimFees.mockResolvedValue({
      operationId: 18,
      status: 'queued',
      step: 'queued',
    });
    uniswapApi.getOperation.mockResolvedValue({
      operationId: 17,
      status: 'done',
      txHashes: ['0xaaaabbbbccccddddeeeeffff0000111122223333444455556666777788889999'],
      result: {
        refreshedSnapshot: { positionIdentifier: '123' },
      },
    });
  });

  it('ejecuta el plan, registra finalize asíncrono y materializa el resultado final', async () => {
    const { result } = renderHook(() => useWalletExecution());

    let executionResult;
    await act(async () => {
      executionResult = await result.current.runPlan({
        action: 'modify-range',
        chainId: 42161,
        txPlan: [{
          clientTxId: 'tx-1',
          label: 'Approve USDC',
          to: '0x00000000000000000000000000000000000000aa',
          data: '0x1234',
          value: '0x0',
        }],
        finalizePayload: {
          network: 'arbitrum',
          version: 'v3',
          walletAddress: walletMock.address,
          positionIdentifier: '123',
        },
      });
    });

    await waitFor(() => {
      expect(result.current.state).toBe(WALLET_EXECUTION_STATE.DONE);
    });

    expect(walletMock.preflightTransaction).toHaveBeenCalledTimes(1);
    expect(walletMock.submitTransactionDetailed).toHaveBeenCalledWith(expect.objectContaining({
      label: 'Approve USDC',
      gasEstimate: '0x5208',
    }), expect.objectContaining({
      actionKey: 'modify-range:0',
    }));
    expect(walletMock.waitForTransactionReceipt).toHaveBeenCalledWith(
      '0xaaaabbbbccccddddeeeeffff0000111122223333444455556666777788889999',
      expect.objectContaining({ chainId: 42161 })
    );
    expect(uniswapApi.finalizePositionAction).toHaveBeenCalledWith('modify-range', {
      network: 'arbitrum',
      version: 'v3',
      walletAddress: walletMock.address,
      positionIdentifier: '123',
      txHashes: ['0xaaaabbbbccccddddeeeeffff0000111122223333444455556666777788889999'],
    });
    expect(uniswapApi.getOperation).toHaveBeenCalledWith(17);
    expect(executionResult).toEqual(expect.objectContaining({
      refreshedSnapshot: { positionIdentifier: '123' },
      txHashes: ['0xaaaabbbbccccddddeeeeffff0000111122223333444455556666777788889999'],
      operationId: 17,
      status: 'done',
    }));
  });

  it('marca needs_reconcile cuando el backend termina en conciliación manual', async () => {
    uniswapApi.getOperation.mockResolvedValueOnce({
      operationId: 17,
      status: 'needs_reconcile',
      txHashes: ['0xaaaabbbbccccddddeeeeffff0000111122223333444455556666777788889999'],
      error: {
        code: 'FINALIZE_NEEDS_RECONCILE',
        message: 'Se confirmó la tx pero falló el refresh del snapshot.',
      },
      result: null,
    });

    const { result } = renderHook(() => useWalletExecution());

    let executionResult;
    await act(async () => {
      executionResult = await result.current.runPlan({
        action: 'increase-liquidity',
        chainId: 42161,
        txPlan: [{
          clientTxId: 'tx-1',
          label: 'Increase liquidity',
          to: '0x00000000000000000000000000000000000000aa',
          data: '0xabcd',
          value: '0x0',
        }],
        finalizePayload: {
          network: 'arbitrum',
          version: 'v3',
          walletAddress: walletMock.address,
          positionIdentifier: '123',
        },
      });
    });

    await waitFor(() => {
      expect(result.current.state).toBe(WALLET_EXECUTION_STATE.NEEDS_RECONCILE);
    });

    expect(result.current.normalizedError).toEqual(expect.objectContaining({
      code: 'server_finalize_pending',
    }));
    expect(executionResult).toEqual(expect.objectContaining({
      status: 'needs_reconcile',
      txHashes: ['0xaaaabbbbccccddddeeeeffff0000111122223333444455556666777788889999'],
    }));
  });
  // El plan se arma contra la wallet duena del LP. Firmarlo con otra cuenta
  // reventaba en el PositionManager de v4 con `NotApproved`, que la wallet
  // mostraba como "Execution reverted for an unknown reason".
  it('no firma nada si la wallet conectada no es la del plan', async () => {
    const { result } = renderHook(() => useWalletExecution());

    let executionResult;
    await act(async () => {
      executionResult = await result.current.runPlan({
        action: 'close-keep-assets',
        chainId: 42161,
        txPlan: [{
          clientTxId: 'tx-1',
          label: 'Close LP and keep assets (v4)',
          to: '0x00000000000000000000000000000000000000aa',
          data: '0x1234',
          value: '0x0',
        }],
        finalizePayload: {
          network: 'arbitrum',
          version: 'v4',
          walletAddress: '0x00000000000000000000000000000000000000e1',
          positionIdentifier: '123',
        },
        expectedWallet: '0x00000000000000000000000000000000000000e1',
      });
    });

    await waitFor(() => {
      expect(result.current.state).toBe(WALLET_EXECUTION_STATE.FAILED);
    });

    expect(executionResult).toBeNull();
    expect(walletMock.preflightTransaction).not.toHaveBeenCalled();
    expect(walletMock.submitTransactionDetailed).not.toHaveBeenCalled();
    expect(result.current.normalizedError).toEqual(expect.objectContaining({
      code: 'wallet_mismatch',
      expectedWallet: '0x00000000000000000000000000000000000000e1',
      connectedWallet: walletMock.address,
    }));
  });

  // Con los mínimos por slippage, un retiro de LP que se mina cuando el precio
  // ya salió de la banda revierte. El receipt no dice por qué; para esas txs
  // se explica la causa probable y qué hacer. El mint del redespliegue v3 se
  // firma todavía sin mínimos, así que su revert no es por slippage.
  it('un retiro de LP o el mint v3 revertidos en cadena sugieren el slippage; otra tx no', async () => {
    walletMock.waitForTransactionReceipt.mockResolvedValue({ status: 0, transactionHash: '0xdead' });
    const plan = (kind) => ({
      action: 'close-keep-assets',
      chainId: 42161,
      txPlan: [{ clientTxId: 'tx-1', label: 'Tx', kind, to: '0x00000000000000000000000000000000000000aa', data: '0x1234', value: '0x0' }],
      finalizePayload: { network: 'arbitrum', version: 'v3', walletAddress: walletMock.address, positionIdentifier: '1' },
    });

    // El mint v3 entra: el de la fase 2 del redespliegue firma los mínimos de la banda.
    for (const kind of ['mint_position', 'decrease_liquidity', 'decrease_liquidity_v4', 'close_keep_assets_v4', 'close_to_usdc_v4_withdraw']) {
      const { result } = renderHook(() => useWalletExecution());
      await act(async () => { await result.current.runPlan(plan(kind)); });
      await waitFor(() => expect(result.current.state).toBe(WALLET_EXECUTION_STATE.FAILED));
      expect(result.current.normalizedError.code).toBe('tx_reverted');
      expect(result.current.normalizedError.message).toMatch(/slippage/);
      expect(result.current.normalizedError.message).toMatch(/Volvé a preparar/);
    }

    for (const kind of ['mint_position_v4', 'approve']) {
      const { result } = renderHook(() => useWalletExecution());
      await act(async () => { await result.current.runPlan(plan(kind)); });
      await waitFor(() => expect(result.current.state).toBe(WALLET_EXECUTION_STATE.FAILED));
      expect(result.current.normalizedError.message).not.toMatch(/slippage/);
    }
  });

  it('firma normalmente cuando expectedWallet coincide sin importar el case', async () => {
    const { result } = renderHook(() => useWalletExecution());

    await act(async () => {
      await result.current.runPlan({
        action: 'close-keep-assets',
        chainId: 42161,
        txPlan: [{
          clientTxId: 'tx-1',
          label: 'Close LP and keep assets (v4)',
          to: '0x00000000000000000000000000000000000000aa',
          data: '0x1234',
          value: '0x0',
        }],
        finalizePayload: {
          network: 'arbitrum',
          version: 'v4',
          walletAddress: walletMock.address,
          positionIdentifier: '123',
        },
        expectedWallet: walletMock.address.toUpperCase().replace('0X', '0x'),
      });
    });

    await waitFor(() => {
      expect(result.current.state).toBe(WALLET_EXECUTION_STATE.DONE);
    });
    expect(walletMock.submitTransactionDetailed).toHaveBeenCalledTimes(1);
  });
  it('antepone al finalize los hashes de un intento anterior que se retoma', async () => {
    const { result } = renderHook(() => useWalletExecution());
    const priorHash = '0x1111111111111111111111111111111111111111111111111111111111111111';

    await act(async () => {
      await result.current.runPlan({
        action: 'modify-range',
        chainId: 42161,
        txPlan: [{
          clientTxId: 'tx-1',
          label: 'Mint rebalanced v4 position',
          to: '0x00000000000000000000000000000000000000aa',
          data: '0x1234',
          value: '0x0',
        }],
        finalizePayload: {
          network: 'arbitrum',
          version: 'v4',
          walletAddress: walletMock.address,
          positionIdentifier: '123',
        },
        priorTxHashes: [priorHash],
      });
    });

    await waitFor(() => {
      expect(uniswapApi.finalizePositionAction).toHaveBeenCalled();
    });
    expect(uniswapApi.finalizePositionAction).toHaveBeenCalledWith('modify-range', expect.objectContaining({
      txHashes: [priorHash, '0xaaaabbbbccccddddeeeeffff0000111122223333444455556666777788889999'],
    }));
  });
});
