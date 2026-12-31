import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { uniswapApi } from '../../../services/api';
import { useWalletExecution, WALLET_EXECUTION_STATE } from '../../../hooks/useWalletExecution';
import { buildRedeployResume } from './redeployResume';
import { buildCloseResume, positionOfPlan } from './closeResume';

export const POSITION_ACTION_STEP = {
  FORM: 'form',
  PREPARING: 'preparing',
  REVIEW: 'review',
  SIGNING: 'signing',
  FINALIZING: 'finalizing',
  DONE: 'done',
  ERROR: 'error',
  // Redespliegue v3 entre fases: el LP viejo se retiró, falta el mint.
  REDEPLOY_PENDING: 'redeploy_pending',
};

function redeployPhase(prepareData) {
  return prepareData?.quoteSummary?.redeploy?.phase ?? null;
}

// Lo que POST /uniswap/redeploys necesita de un plan de fase 1.
function phase1RecordPayload(action, prepareData, txHashes) {
  const summary = prepareData.quoteSummary.redeploy;
  return {
    action,
    network: prepareData.network,
    version: 'v3',
    walletAddress: prepareData.walletAddress,
    positionIdentifier: prepareData.positionIdentifier,
    tickLower: summary.tickLower,
    tickUpper: summary.tickUpper,
    slippageBps: summary.slippageBps,
    ...(txHashes ? { txHashes } : {}),
  };
}

// Acciones que cambian el LP: las únicas que el servidor acepta en
// `action-started` (collect-fees y demás no abren ni cierran tramo).
const LP_CHANGING_ACTIONS = new Set([
  'modify-range', 'rebalance', 'increase-liquidity', 'decrease-liquidity',
  'reinvest-fees', 'close-to-usdc', 'close-keep-assets',
]);

export function usePositionActionFlow({
  action,
  initialFormState,
  buildPayload,
  onFinalized,
  onExecuteStarted,
  autoPrepare = false,
  prefilledPrepareResult = null,
  // Redespliegue v3 que quedó entre fases (p. ej. tras recargar la página):
  // el flujo arranca en REDEPLOY_PENDING.
  pendingRedeploy = null,
}) {
  const initialStepFor = () => {
    if (pendingRedeploy) return POSITION_ACTION_STEP.REDEPLOY_PENDING;
    if (prefilledPrepareResult) return POSITION_ACTION_STEP.REVIEW;
    return autoPrepare ? POSITION_ACTION_STEP.PREPARING : POSITION_ACTION_STEP.FORM;
  };
  const initialStep = initialStepFor();
  const [formState, setFormState] = useState(initialFormState);
  const [step, setStep] = useState(initialStep);
  const [prepareData, setPrepareData] = useState(prefilledPrepareResult);
  const [finalResult, setFinalResult] = useState(null);
  const execution = useWalletExecution();
  const [error, setError] = useState(null);
  // Si el plan se cortó después de minar el retiro, "Reintentar" retoma desde
  // el swap/mint con el capital que quedó en la wallet (ver redeployResume).
  const [resume, setResume] = useState(null);
  // Redespliegue v3 registrado (fila de lp_redeploys) y cómo terminó.
  const [redeploy, setRedeploy] = useState(pendingRedeploy);
  const [redeployOutcome, setRedeployOutcome] = useState(null);
  // Fase 1 minada que no se pudo registrar: "Reintentar" la registra.
  const [pendingRecord, setPendingRecord] = useState(null);
  // LP nuevo del redespliegue (también cuando ya existía al reintentar).
  const [newPositionIdentifier, setNewPositionIdentifier] = useState(null);

  // Mantenemos `execution.reset` y `execution.runPlan` en refs estables
  // para poder invocarlos desde effects/callbacks SIN agregar `execution`
  // a sus deps. Si lo pusiéramos en deps los callbacks/effects se
  // dispararían en cada render del hook (porque `execution` es una nueva
  // referencia cada vez que su estado interno cambia: PREPARING →
  // AWAITING_WALLET → BROADCAST_SUBMITTED…), y resetearían el modal a
  // STEP.FORM justo después de que el usuario clickeó "Preparar acción".
  const executionResetRef = useRef(execution.reset);
  const executionRunPlanRef = useRef(execution.runPlan);
  useEffect(() => { executionResetRef.current = execution.reset; }, [execution.reset]);
  useEffect(() => { executionRunPlanRef.current = execution.runPlan; }, [execution.runPlan]);

  useEffect(() => {
    setFormState(initialFormState);
    setStep(initialStepFor());
    setPrepareData(prefilledPrepareResult);
    setFinalResult(null);
    executionResetRef.current?.();
    setError(null);
    setResume(null);
    setRedeploy(pendingRedeploy);
    setRedeployOutcome(null);
    setPendingRecord(null);
    setNewPositionIdentifier(null);
    // Solo se re-inicializa cuando cambian las inputs externas del modal
    // (acción / pool / autoPrepare / prefill). NO incluir `execution` aquí.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPrepare, initialFormState, prefilledPrepareResult, pendingRedeploy]);

  // Registra una fase 1 minada (entera o cortada tras el retiro). Si falla,
  // los fondos ya están en la wallet: queda en error y "Reintentar" registra.
  const recordPhase1 = useCallback(async (payload) => {
    try {
      const row = await uniswapApi.recordRedeployWithdrawn(payload);
      setPendingRecord(null);
      setRedeploy(row);
      setStep(POSITION_ACTION_STEP.REDEPLOY_PENDING);
      return row;
    } catch (err) {
      setPendingRecord(payload);
      setError(`El retiro se minó, pero no se pudo registrar el redespliegue (${err.message}). `
        + 'Los fondos están en tu wallet, sin posición. Reintentá para registrarlo y crear la posición nueva.');
      setStep(POSITION_ACTION_STEP.ERROR);
      return null;
    }
  }, []);

  useEffect(() => {
    if (!execution.normalizedError?.message) return;
    setError(execution.normalizedError.message);
  }, [execution.normalizedError]);

  useEffect(() => {
    switch (execution.state) {
      case WALLET_EXECUTION_STATE.IDLE:
        break;
      case WALLET_EXECUTION_STATE.PREFLIGHT:
      case WALLET_EXECUTION_STATE.AWAITING_WALLET:
        setStep(POSITION_ACTION_STEP.SIGNING);
        break;
      case WALLET_EXECUTION_STATE.BROADCAST_SUBMITTED:
      case WALLET_EXECUTION_STATE.NETWORK_CONFIRMING:
      case WALLET_EXECUTION_STATE.FINALIZE_PENDING:
        setStep(POSITION_ACTION_STEP.FINALIZING);
        break;
      case WALLET_EXECUTION_STATE.DONE:
        if (execution.finalResult?.status === 'redeploy_pending') {
          setRedeploy(execution.finalResult.redeploy);
          setStep(POSITION_ACTION_STEP.REDEPLOY_PENDING);
          break;
        }
        if (redeployPhase(prepareData) === 2) {
          setRedeployOutcome('redeployed');
          setNewPositionIdentifier(execution.finalResult?.positionChanges?.newPositionIdentifier
            ?? execution.finalResult?.newPositionIdentifier ?? null);
        }
        setStep(POSITION_ACTION_STEP.DONE);
        break;
      case WALLET_EXECUTION_STATE.NEEDS_RECONCILE:
        setStep(POSITION_ACTION_STEP.ERROR);
        break;
      case WALLET_EXECUTION_STATE.FAILED:
        if (redeployPhase(prepareData) === 1) {
          const mined = execution.progress.completed;
          const hashes = execution.txHashes.slice(0, mined);
          if (execution.normalizedError?.code === 'server_finalize_failed') {
            // Todo minado, falló el registro: Reintentar lo registra.
            setPendingRecord(phase1RecordPayload(action, prepareData, hashes));
            setStep(POSITION_ACTION_STEP.ERROR);
          } else if (mined > 0) {
            // Cortada tras minar el retiro: el LP ya está vacío y los fondos
            // en la wallet. Se registra lo minado y se sigue con la fase 2.
            recordPhase1(phase1RecordPayload(action, prepareData, hashes));
          } else {
            setStep(POSITION_ACTION_STEP.ERROR);
          }
          break;
        }
        setResume((previous) => (action === 'close-to-usdc' ? buildCloseResume : buildRedeployResume)({
          action,
          prepareData,
          completed: execution.progress.completed,
          txHashes: execution.txHashes,
          errorCode: execution.normalizedError?.code,
          previous,
        }));
        setStep(POSITION_ACTION_STEP.ERROR);
        break;
      default:
        break;
    }
    // Solo reacciona al cambio de estado: progress y hashes se leen tal como
    // quedaron al fallar.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [execution.state]);

  // El servidor encontró en cadena el LP nuevo de este redespliegue (el mint
  // se minó pero el finalize no terminó): no se firma nada más. Con el hash
  // del mint se corre el finalize de siempre para migrar la protección.
  const finishAlreadyMinted = useCallback(async (data) => {
    setRedeploy(null);
    setRedeployOutcome('redeployed');
    setNewPositionIdentifier(data.newPositionIdentifier ?? data.redeploy?.newPositionIdentifier ?? null);
    const base = {
      alreadyMinted: true,
      newPositionIdentifier: data.newPositionIdentifier ?? null,
      oldPositionIdentifier: data.positionIdentifier ?? null,
      // El servidor ya movió la protección al LP nuevo (o no pudo: false).
      protectionMigrated: data.protectionMigrated ?? null,
      // Se minteó y la persona lo cerró fuera de la app (NFT quemado).
      burned: data.burned === true,
      protectionOnOldLp: data.protectionOnOldLp ?? null,
    };
    let result = { status: 'done', ...base };
    let finalized = false;
    if (data.finalize?.txHashes?.length) {
      try {
        const response = await uniswapApi.finalizePositionAction(data.action || action, {
          network: data.network,
          version: data.version,
          walletAddress: data.walletAddress,
          positionIdentifier: data.positionIdentifier,
          txHashes: data.finalize.txHashes,
        });
        result = { ...response, ...base };
        finalized = true;
      } catch (err) {
        // Solo importa si el servidor tampoco movió la protección.
        if (data.protectionMigrated === false) {
          result = { ...result, protectionMigrated: false };
        }
        console.warn('finalize del LP ya creado falló', err);
      }
    }
    setFinalResult(result);
    // Sin finalize no hay resultado que registrar (el orquestador lo
    // reconcilia solo); avisarlo daría una verificación falsa.
    if (finalized) onFinalized?.(result);
    setStep(POSITION_ACTION_STEP.DONE);
    return result;
  }, [action, onFinalized]);

  const prepareMint = useCallback(async (row, { slippageBps } = {}) => {
    setStep(POSITION_ACTION_STEP.PREPARING);
    setError(null);
    try {
      const data = slippageBps
        ? await uniswapApi.prepareRedeployMint(row.id, { slippageBps })
        : await uniswapApi.prepareRedeployMint(row.id);
      if (data?.alreadyMinted) return finishAlreadyMinted(data);
      setPrepareData(data);
      executionResetRef.current?.();
      setStep(POSITION_ACTION_STEP.REVIEW);
      return data;
    } catch (err) {
      setError(err.message);
      setStep(POSITION_ACTION_STEP.ERROR);
      return null;
    }
  }, [finishAlreadyMinted]);

  const handleContinueRedeploy = useCallback(
    () => (redeploy ? prepareMint(redeploy) : Promise.resolve(null)),
    [prepareMint, redeploy]
  );

  const handleAbandonRedeploy = useCallback(async () => {
    if (!redeploy) return null;
    setError(null);
    try {
      const row = await uniswapApi.abandonRedeploy(redeploy.id);
      // El servidor mira la cadena antes: si el LP nuevo ya existe no abandona
      // (la cobertura no se cierra) y lo da por redesplegado.
      if (row?.alreadyMinted || row?.phase === 'done') return finishAlreadyMinted(row);
      setRedeploy(null);
      setRedeployOutcome('abandoned');
      setStep(POSITION_ACTION_STEP.DONE);
      return row;
    } catch (err) {
      setError(err.message);
      return null;
    }
  }, [finishAlreadyMinted, redeploy]);

  const handlePrepare = useCallback(async () => {
    // Redespliegue v3 a medio camino: reintentar nunca vuelve a preparar el
    // ajuste entero (el LP ya está vacío); registra la fase 1 o el mint.
    if (pendingRecord) {
      setStep(POSITION_ACTION_STEP.PREPARING);
      setError(null);
      return recordPhase1(pendingRecord);
    }
    if (redeploy) {
      // Reintento tras un mint revertido: con el slippage que haya elegido
      // la persona en el campo (el aviso del revert pide subirlo).
      const bps = Number(formState?.slippageBps);
      return prepareMint(redeploy, Number.isInteger(bps) && bps >= 1 && bps <= 5000 ? { slippageBps: bps } : {});
    }
    setStep(POSITION_ACTION_STEP.PREPARING);
    setError(null);
    try {
      let payload = buildPayload(action, formState);
      if (resume?.resumeFunding) payload.resumeFunding = resume.resumeFunding;
      if (resume?.withdrawTxHashes) payload = { ...payload, ...resume.position, withdrawTxHashes: resume.withdrawTxHashes };
      const data = await uniswapApi.preparePositionAction(action, payload);
      setPrepareData(data);
      // Reset del execution via ref para no agregar `execution` a las
      // deps del callback (cf. el effect de re-inicialización arriba).
      executionResetRef.current?.();
      setStep(POSITION_ACTION_STEP.REVIEW);
      return data;
    } catch (err) {
      setError(err.message);
      setStep(POSITION_ACTION_STEP.ERROR);
      throw err;
    }
  }, [action, buildPayload, formState, pendingRecord, prepareMint, recordPhase1, redeploy, resume]);

  useEffect(() => {
    if (!autoPrepare) return undefined;
    handlePrepare().catch(() => {});
    return undefined;
  }, [autoPrepare, handlePrepare]);

  const handleExecute = useCallback(async () => {
    // Un cierre retomado puede no tener nada que firmar: solo falta registrarlo.
    if (!prepareData?.txPlan?.length && !prepareData?.priorTxHashes?.length) {
      setError('No hay transacciones preparadas para ejecutar.');
      setStep(POSITION_ACTION_STEP.ERROR);
      return null;
    }

    setError(null);
    // Aviso de «ajuste en curso»: se lanza antes de la primera firma y sin
    // esperarlo. Si falla solo se registra: nunca bloquea la firma.
    try {
      if (LP_CHANGING_ACTIONS.has(action)) Promise.resolve(onExecuteStarted?.(action)).catch((err) => {
        console.warn('onExecuteStarted failed', err);
      });
    } catch (err) {
      console.warn('onExecuteStarted failed', err);
    }
    const phase = redeployPhase(prepareData);
    const finalizePayload = phase === 1
      // Fase 1 v3: no se finaliza, se registra (los hashes los pone runPlan).
      ? phase1RecordPayload(action, prepareData)
      : {
        network: prepareData.network,
        version: prepareData.version,
        walletAddress: prepareData.walletAddress,
        positionIdentifier: prepareData.positionIdentifier,
      };
    let priorTxHashes = [];
    if (prepareData.priorTxHashes) priorTxHashes = prepareData.priorTxHashes;
    else if (prepareData.quoteSummary?.resumed) priorTxHashes = resume?.priorTxHashes || [];

    const result = await executionRunPlanRef.current?.({
      action,
      chainId: prepareData.txPlan[0]?.chainId || null,
      txPlan: prepareData.txPlan,
      finalizePayload,
      finalizeKind: phase === 1 ? 'redeploy_withdrawn' : 'position_action',
      // El backend arma el plan contra la wallet dueña de la posición: si la
      // conectada es otra, la tx revierte sin razón legible.
      expectedWallet: prepareData.walletAddress || null,
      priorTxHashes,
      // Fase 2: el hash del mint queda en el servidor antes de minarse, así un
      // reintento (o abandonar) ve el mint y nunca prepara otro.
      onTxSubmitted: phase === 2 && prepareData.quoteSummary?.redeploy?.id
        ? ({ tx, hash }) => (tx?.kind === 'mint_position'
          ? uniswapApi.markRedeployMintSent(prepareData.quoteSummary.redeploy.id, hash)
          : null)
        : null,
      // Cierre a estable: minado el retiro, los swaps se rehacen con lo que
      // devolvió de verdad.
      onTxConfirmed: Number.isInteger(prepareData.conversionAfterTx)
        ? async ({ index, hashes }) => {
          if (index !== prepareData.conversionAfterTx) return null;
          const conversion = await uniswapApi.preparePositionAction(action, {
            ...buildPayload(action, formState), ...positionOfPlan(prepareData), withdrawTxHashes: hashes,
          });
          return conversion.txPlan;
        }
        : null,
    });
    if (result) {
      setFinalResult(result);
      if (result.status === 'done') {
        onFinalized?.(result);
      }
      return result;
    }
    return null;
  }, [action, buildPayload, formState, onFinalized, onExecuteStarted, prepareData, resume]);

  return {
    error,
    finalResult,
    formState,
    prepareData,
    quoteSummary: useMemo(() => prepareData?.quoteSummary || null, [prepareData]),
    setError,
    setFormState,
    setStep,
    step,
    txHashes: execution.txHashes,
    canResume: !!resume || !!redeploy || !!pendingRecord,
    redeploy,
    redeployOutcome,
    newPositionIdentifier,
    handleContinueRedeploy,
    handleAbandonRedeploy,
    awaitingWallet: execution.state === WALLET_EXECUTION_STATE.AWAITING_WALLET,
    cancelWalletWait: execution.cancelWalletWait,
    handleExecute,
    handlePrepare,
  };
}
