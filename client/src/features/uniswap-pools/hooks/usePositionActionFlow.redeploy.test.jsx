import { renderHook, act, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usePositionActionFlow, POSITION_ACTION_STEP } from './usePositionActionFlow';

// Redespliegue v3 en dos fases: la fase 1 (retiro + swap) se registra en el
// servidor en vez de finalizarse; la fase 2 (mint) se prepara con el precio de
// ese momento. Entre las dos el LP no existe y los fondos están en la wallet.

const { uniswapApi } = vi.hoisted(() => ({
  uniswapApi: {
    preparePositionAction: vi.fn(),
    finalizePositionAction: vi.fn(),
    finalizeClaimFees: vi.fn(),
    getOperation: vi.fn(),
    recordRedeployWithdrawn: vi.fn(),
    prepareRedeployMint: vi.fn(),
    abandonRedeploy: vi.fn(),
    markRedeployMintSent: vi.fn(),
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

vi.mock('../../../services/api', () => ({ uniswapApi }));
vi.mock('../../../hooks/useWalletConnection', () => ({ useWalletConnection: () => walletMock }));

const DECREASE_HASH = `0x${'d'.repeat(64)}`;
const APPROVE_HASH = `0x${'e'.repeat(64)}`;
const SWAP_HASH = `0x${'5'.repeat(64)}`;
const MINT_APPROVE_HASH = `0x${'b'.repeat(64)}`;
const MINT_HASH = `0x${'a'.repeat(64)}`;

const tx = (kind) => ({ kind, label: kind, to: '0x00000000000000000000000000000000000000aa', data: '0x12', value: '0x0', chainId: 42161 });

const PHASE1_PLAN = {
  network: 'arbitrum',
  version: 'v3',
  walletAddress: walletMock.address,
  positionIdentifier: '777',
  txPlan: [tx('decrease_liquidity'), tx('approval'), tx('swap')],
  quoteSummary: {
    redeploy: { phase: 1, phases: 2, tickLower: -198000, tickUpper: -197000, slippageBps: 50 },
    redeployFunding: { amount0Raw: '100', amount1Raw: '200' },
  },
};

const REDEPLOY_ROW = {
  id: 5,
  action: 'modify-range',
  network: 'arbitrum',
  version: 'v3',
  walletAddress: walletMock.address,
  positionIdentifier: '777',
  phase: 'redeploying',
  released: { amount0Raw: '100', amount1Raw: '200' },
  withdrawTxHashes: [DECREASE_HASH, APPROVE_HASH, SWAP_HASH],
  createdAt: 1_000,
};

const PHASE2_PLAN = {
  action: 'modify-range',
  network: 'arbitrum',
  version: 'v3',
  walletAddress: walletMock.address,
  positionIdentifier: '777',
  priorTxHashes: [DECREASE_HASH, APPROVE_HASH, SWAP_HASH],
  quoteSummary: { redeploy: { id: 5, phase: 2, slippageBps: 50 } },
  txPlan: [tx('approval'), tx('mint_position')],
};

const buildPayload = (action, formState) => ({ ...formState });
const initialFormState = { network: 'arbitrum', version: 'v3', positionIdentifier: '777', rangeLowerPrice: 1800, rangeUpperPrice: 2200 };

function mineAll(...hashes) {
  for (const hash of hashes) {
    walletMock.submitTransactionDetailed.mockResolvedValueOnce({ hash });
    walletMock.waitForTransactionReceipt.mockResolvedValueOnce({ status: 1, transactionHash: hash });
  }
}

function renderFlow(extra = {}) {
  return renderHook(() => usePositionActionFlow({
    action: 'modify-range',
    initialFormState,
    buildPayload,
    prefilledPrepareResult: PHASE1_PLAN,
    ...extra,
  }));
}

describe('usePositionActionFlow · redespliegue v3 en dos fases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    walletMock.preflightTransaction.mockResolvedValue({ gas: '0x5208' });
    uniswapApi.finalizePositionAction.mockResolvedValue({ operationId: 1, status: 'done', result: { newPositionIdentifier: '888' } });
    uniswapApi.recordRedeployWithdrawn.mockResolvedValue(REDEPLOY_ROW);
    uniswapApi.prepareRedeployMint.mockResolvedValue(PHASE2_PLAN);
    uniswapApi.abandonRedeploy.mockResolvedValue({ ...REDEPLOY_ROW, phase: 'abandoned', abandonReason: 'user' });
    uniswapApi.markRedeployMintSent.mockResolvedValue({ ...REDEPLOY_ROW, mintTxHash: MINT_HASH });
  });

  it('la fase 1 minada se registra en el servidor y deja el redespliegue pendiente', async () => {
    const onFinalized = vi.fn();
    mineAll(DECREASE_HASH, APPROVE_HASH, SWAP_HASH);
    const { result } = renderFlow({ onFinalized });

    await act(async () => { await result.current.handleExecute(); });
    await waitFor(() => expect(result.current.step).toBe(POSITION_ACTION_STEP.REDEPLOY_PENDING));

    expect(uniswapApi.finalizePositionAction).not.toHaveBeenCalled();
    expect(uniswapApi.recordRedeployWithdrawn).toHaveBeenCalledWith({
      action: 'modify-range',
      network: 'arbitrum',
      version: 'v3',
      walletAddress: walletMock.address,
      positionIdentifier: '777',
      tickLower: -198000,
      tickUpper: -197000,
      slippageBps: 50,
      txHashes: [DECREASE_HASH, APPROVE_HASH, SWAP_HASH],
    });
    expect(result.current.redeploy).toEqual(REDEPLOY_ROW);
    expect(onFinalized).not.toHaveBeenCalled();
  });

  it('Continuar prepara el mint y lo finaliza con los hashes de la fase 1 delante', async () => {
    const onFinalized = vi.fn();
    mineAll(DECREASE_HASH, APPROVE_HASH, SWAP_HASH);
    const { result } = renderFlow({ onFinalized });
    await act(async () => { await result.current.handleExecute(); });
    await waitFor(() => expect(result.current.step).toBe(POSITION_ACTION_STEP.REDEPLOY_PENDING));

    await act(async () => { await result.current.handleContinueRedeploy(); });
    expect(uniswapApi.prepareRedeployMint).toHaveBeenCalledWith(5);
    expect(result.current.step).toBe(POSITION_ACTION_STEP.REVIEW);
    expect(result.current.prepareData).toEqual(PHASE2_PLAN);

    mineAll(MINT_APPROVE_HASH, MINT_HASH);
    await act(async () => { await result.current.handleExecute(); });
    expect(uniswapApi.finalizePositionAction).toHaveBeenCalledWith('modify-range', expect.objectContaining({
      network: 'arbitrum',
      version: 'v3',
      positionIdentifier: '777',
      txHashes: [DECREASE_HASH, APPROVE_HASH, SWAP_HASH, MINT_APPROVE_HASH, MINT_HASH],
    }));
    await waitFor(() => expect(result.current.step).toBe(POSITION_ACTION_STEP.DONE));
    expect(onFinalized).toHaveBeenCalledTimes(1);
  });

  it('si el mint revierte, Reintentar vuelve a preparar el mint y no el ajuste entero', async () => {
    const { result } = renderFlow({ prefilledPrepareResult: null, pendingRedeploy: REDEPLOY_ROW });
    expect(result.current.step).toBe(POSITION_ACTION_STEP.REDEPLOY_PENDING);
    await act(async () => { await result.current.handleContinueRedeploy(); });

    walletMock.submitTransactionDetailed
      .mockResolvedValueOnce({ hash: MINT_APPROVE_HASH })
      .mockResolvedValueOnce({ hash: MINT_HASH });
    walletMock.waitForTransactionReceipt
      .mockResolvedValueOnce({ status: 1, transactionHash: MINT_APPROVE_HASH })
      .mockResolvedValueOnce({ status: 0, transactionHash: MINT_HASH });
    await act(async () => { await result.current.handleExecute(); });
    await waitFor(() => expect(result.current.step).toBe(POSITION_ACTION_STEP.ERROR));
    expect(result.current.error).toMatch(/slippage/);
    expect(result.current.canResume).toBe(true);

    // El aviso pide subir el slippage: el reintento lo lleva.
    act(() => { result.current.setFormState((prev) => ({ ...prev, slippageBps: '300' })); });
    await act(async () => { await result.current.handlePrepare(); });
    expect(uniswapApi.preparePositionAction).not.toHaveBeenCalled();
    expect(uniswapApi.prepareRedeployMint).toHaveBeenCalledTimes(2);
    expect(uniswapApi.prepareRedeployMint).toHaveBeenLastCalledWith(5, { slippageBps: 300 });
    expect(result.current.step).toBe(POSITION_ACTION_STEP.REVIEW);
  });

  it('dejar los fondos en la wallet abandona el redespliegue', async () => {
    const { result } = renderFlow({ prefilledPrepareResult: null, pendingRedeploy: REDEPLOY_ROW });

    await act(async () => { await result.current.handleAbandonRedeploy(); });
    expect(uniswapApi.abandonRedeploy).toHaveBeenCalledWith(5);
    expect(result.current.step).toBe(POSITION_ACTION_STEP.DONE);
    expect(result.current.redeployOutcome).toBe('abandoned');
  });

  it('si la fase 1 se corta tras minar el retiro, se registra lo minado y queda pendiente', async () => {
    walletMock.submitTransactionDetailed
      .mockResolvedValueOnce({ hash: DECREASE_HASH })
      .mockResolvedValueOnce({ hash: APPROVE_HASH })
      .mockResolvedValueOnce({ hash: SWAP_HASH });
    walletMock.waitForTransactionReceipt
      .mockResolvedValueOnce({ status: 1, transactionHash: DECREASE_HASH })
      .mockResolvedValueOnce({ status: 1, transactionHash: APPROVE_HASH })
      .mockResolvedValueOnce({ status: 0, transactionHash: SWAP_HASH });
    const { result } = renderFlow();

    await act(async () => { await result.current.handleExecute(); });
    await waitFor(() => expect(result.current.step).toBe(POSITION_ACTION_STEP.REDEPLOY_PENDING));
    expect(uniswapApi.recordRedeployWithdrawn).toHaveBeenCalledWith(expect.objectContaining({
      txHashes: [DECREASE_HASH, APPROVE_HASH],
    }));
    // El motivo del corte se sigue viendo: el swap no se hizo.
    expect(result.current.error).toMatch(/swap/);
  });

  it('si el retiro mismo revierte, no hay nada que registrar', async () => {
    walletMock.submitTransactionDetailed.mockResolvedValueOnce({ hash: DECREASE_HASH });
    walletMock.waitForTransactionReceipt.mockResolvedValueOnce({ status: 0, transactionHash: DECREASE_HASH });
    const { result } = renderFlow();

    await act(async () => { await result.current.handleExecute(); });
    await waitFor(() => expect(result.current.step).toBe(POSITION_ACTION_STEP.ERROR));
    expect(uniswapApi.recordRedeployWithdrawn).not.toHaveBeenCalled();
    expect(result.current.canResume).toBe(false);
  });

  it('si registrar la fase 1 falla, queda en error con un mensaje que dice dónde están los fondos', async () => {
    uniswapApi.recordRedeployWithdrawn.mockRejectedValue(new Error('timeout'));
    mineAll(DECREASE_HASH, APPROVE_HASH, SWAP_HASH);
    const { result } = renderFlow();

    await act(async () => { await result.current.handleExecute(); });
    await waitFor(() => expect(result.current.step).toBe(POSITION_ACTION_STEP.ERROR));
    expect(result.current.error).toMatch(/wallet/);
  });

  // ---- Revisión de B: nunca un segundo mint ----

  it('el hash del mint se registra en el servidor en cuanto la wallet lo devuelve, antes de minarse', async () => {
    const { result } = renderFlow({ prefilledPrepareResult: null, pendingRedeploy: REDEPLOY_ROW });
    await act(async () => { await result.current.handleContinueRedeploy(); });
    let recordedBeforeReceipt = false;
    walletMock.submitTransactionDetailed
      .mockResolvedValueOnce({ hash: MINT_APPROVE_HASH })
      .mockResolvedValueOnce({ hash: MINT_HASH });
    walletMock.waitForTransactionReceipt
      .mockResolvedValueOnce({ status: 1, transactionHash: MINT_APPROVE_HASH })
      .mockImplementationOnce(async () => {
        recordedBeforeReceipt = uniswapApi.markRedeployMintSent.mock.calls.length === 1;
        return { status: 1, transactionHash: MINT_HASH };
      });
    await act(async () => { await result.current.handleExecute(); });
    expect(uniswapApi.markRedeployMintSent).toHaveBeenCalledTimes(1);
    expect(uniswapApi.markRedeployMintSent).toHaveBeenCalledWith(5, MINT_HASH);
    expect(recordedBeforeReceipt).toBe(true);
  });

  it('si el mint se minó y el finalize falló, Reintentar no prepara otro mint: termina con el que ya existe', async () => {
    const onFinalized = vi.fn();
    const { result } = renderFlow({ prefilledPrepareResult: null, pendingRedeploy: REDEPLOY_ROW, onFinalized });
    await act(async () => { await result.current.handleContinueRedeploy(); });
    mineAll(MINT_APPROVE_HASH, MINT_HASH);
    uniswapApi.finalizePositionAction.mockRejectedValueOnce(new Error('red caída'));
    await act(async () => { await result.current.handleExecute(); });
    await waitFor(() => expect(result.current.step).toBe(POSITION_ACTION_STEP.ERROR));
    expect(result.current.canResume).toBe(true);

    const ALL = [DECREASE_HASH, APPROVE_HASH, SWAP_HASH, MINT_HASH];
    uniswapApi.prepareRedeployMint.mockResolvedValueOnce({
      alreadyMinted: true, newPositionIdentifier: '888', action: 'modify-range', network: 'arbitrum', version: 'v3',
      walletAddress: walletMock.address, positionIdentifier: '777',
      redeploy: { ...REDEPLOY_ROW, phase: 'done', newPositionIdentifier: '888' },
      finalize: { txHashes: ALL },
    });
    const signedBefore = walletMock.submitTransactionDetailed.mock.calls.length;
    await act(async () => { await result.current.handlePrepare(); });

    expect(walletMock.submitTransactionDetailed.mock.calls.length).toBe(signedBefore);
    expect(uniswapApi.finalizePositionAction).toHaveBeenLastCalledWith('modify-range', {
      network: 'arbitrum', version: 'v3', walletAddress: walletMock.address, positionIdentifier: '777', txHashes: ALL,
    });
    expect(result.current.step).toBe(POSITION_ACTION_STEP.DONE);
    expect(result.current.redeployOutcome).toBe('redeployed');
    expect(result.current.newPositionIdentifier).toBe('888');
    expect(onFinalized).toHaveBeenCalledTimes(1);
  });

  it('dejar los fondos cuando el LP nuevo ya existe termina como redesplegado, no como abandonado', async () => {
    uniswapApi.abandonRedeploy.mockResolvedValueOnce({
      ...REDEPLOY_ROW, phase: 'done', newPositionIdentifier: '888', alreadyMinted: true, finalize: null,
    });
    const { result } = renderFlow({ prefilledPrepareResult: null, pendingRedeploy: REDEPLOY_ROW });
    await act(async () => { await result.current.handleAbandonRedeploy(); });
    expect(result.current.step).toBe(POSITION_ACTION_STEP.DONE);
    expect(result.current.redeployOutcome).toBe('redeployed');
    expect(result.current.newPositionIdentifier).toBe('888');
  });

  it('si el LP nuevo se encontró sin hash (sin finalize), no avisa un finalize que no ocurrió', async () => {
    const onFinalized = vi.fn();
    uniswapApi.prepareRedeployMint.mockResolvedValueOnce({
      alreadyMinted: true, newPositionIdentifier: '888', action: 'modify-range', network: 'arbitrum', version: 'v3',
      walletAddress: walletMock.address, positionIdentifier: '777',
      redeploy: { ...REDEPLOY_ROW, phase: 'done' }, finalize: null, protectionMigrated: true,
    });
    const { result } = renderFlow({ prefilledPrepareResult: null, pendingRedeploy: REDEPLOY_ROW, onFinalized });
    await act(async () => { await result.current.handleContinueRedeploy(); });
    expect(result.current.step).toBe(POSITION_ACTION_STEP.DONE);
    expect(uniswapApi.finalizePositionAction).not.toHaveBeenCalled();
    expect(onFinalized).not.toHaveBeenCalled();
  });
});
