import { useEffect, useMemo, useRef, useState } from 'react';
import { uniswapApi } from '../../../../services/api';
import { useWalletExecution, WALLET_EXECUTION_STATE } from '../../../../hooks/useWalletExecution';
import { STEP } from './constants';
import {
  buildSelectionMap,
  getSelectedPreset,
  computeCustomAmounts,
  buildOptionalPoolContext,
  deriveFundingIssue,
} from './helpers';

const WALLET_TARGET_MARGIN = 0.05;

/**
 * Calcula el valor USD que realmente puede utilizarse para fondear el LP.
 * `usableBalance` ya descuenta la reserva de gas del activo nativo; los
 * activos sin precio no se convierten en un objetivo implícito.
 */
export function computeUsableWalletUsd(assets = []) {
  return assets.reduce((sum, asset) => {
    const amount = Number(asset?.usableBalance ?? asset?.balance);
    const price = Number(asset?.usdPrice);
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(price) || price <= 0) return sum;
    return sum + (amount * price);
  }, 0);
}

export function computeDefaultTargetUsd(assets = [], margin = WALLET_TARGET_MARGIN) {
  const usableUsd = computeUsableWalletUsd(assets);
  if (!Number.isFinite(usableUsd) || usableUsd <= 0) return '';
  const targetUsd = Math.round(usableUsd * (1 - margin) * 100) / 100;
  return targetUsd > 0 ? String(targetUsd) : '';
}

export function resolveDefaultTokenAddress(tokenList = [], preferredSymbols = []) {
  for (const symbol of preferredSymbols) {
    const match = tokenList.find((token) => String(token?.symbol || '').toUpperCase() === String(symbol).toUpperCase());
    if (match?.address) return match.address;
  }
  return '';
}

/**
 * Custom hook que encapsula todo el estado y la lógica del wizard
 * SmartCreatePoolModal. La UI sólo consume los valores y callbacks
 * que retorna este hook.
 */
function toFundingSelections(selectionMap) {
  return Object.entries(selectionMap || {})
    .filter(([, value]) => value?.enabled)
    .map(([assetId, value]) => ({ assetId, amount: value.amount, enabled: true }));
}

export default function useSmartCreateFlow({ wallet, defaults, v4DynamicFeeHook = null, existingV4Pool = null, onFinalized }) {
  const network = defaults?.network || 'arbitrum';
  const version = defaults?.version || 'v3';
  // Identidad opcional del pool v4. Ausentes, el backend deriva tickSpacing
  // del fee y computa el poolId — que es el caso de un pool sin hook.
  const v4Hooks = existingV4Pool?.hooks || v4DynamicFeeHook?.address || defaults?.hooks || defaults?.v4DynamicFeeHook?.address || null;
  const v4TickSpacing = existingV4Pool?.tickSpacing != null
    ? Number(existingV4Pool.tickSpacing)
    : v4DynamicFeeHook?.tickSpacing != null
    ? Number(v4DynamicFeeHook.tickSpacing)
    : defaults?.tickSpacing != null ? Number(defaults.tickSpacing) : null;

  // ── state ─────────────────────────────────────────────────────────
  const [step, setStep] = useState(STEP.POOL);
  const [fee, setFee] = useState(() => Number(defaults?.fee) || 3000);
  const [token0Address, setToken0AddressState] = useState(() => defaults?.token0Address || '');
  const [token1Address, setToken1AddressState] = useState(() => defaults?.token1Address || '');
  const [customToken0, setCustomToken0] = useState('');
  const [customToken1, setCustomToken1] = useState('');
  const [totalUsdTarget, setTotalUsdTarget] = useState(() => (
    defaults?.totalUsdTarget != null ? String(defaults.totalUsdTarget) : ''
  ));
  const [walletAssetsDefaultLoading, setWalletAssetsDefaultLoading] = useState(false);
  const [walletAssetsDefaultError, setWalletAssetsDefaultError] = useState('');
  const [rangeMode, setRangeMode] = useState('auto');
  const [selectedPreset, setSelectedPreset] = useState('balanced');
  const [customLowerPrice, setCustomLowerPrice] = useState('');
  const [customUpperPrice, setCustomUpperPrice] = useState('');
  const [customWeightToken0, setCustomWeightToken0] = useState('50');
  const [maxSlippageBps, setMaxSlippageBps] = useState('50');
  const [importTokenAddress, setImportTokenAddress] = useState('');
  const [importedFundingTokens, setImportedFundingTokens] = useState([]);
  const [assetSelections, setAssetSelections] = useState({});
  const [hasFundingEdits, setHasFundingEdits] = useState(false);
  const [tokenList, setTokenList] = useState([]);
  const [suggestions, setSuggestions] = useState(null);
  const [availableAssets, setAvailableAssets] = useState([]);
  const [fundingPlan, setFundingPlan] = useState(null);
  const [fundingIssue, setFundingIssue] = useState(null);
  const [prepareData, setPrepareData] = useState(null);
  const [txHashes, setTxHashes] = useState([]);
  const [completedTxIndex, setCompletedTxIndex] = useState(-1);
  const [currentTxIndex, setCurrentTxIndex] = useState(-1);
  const [failedTxLabel, setFailedTxLabel] = useState('');
  const [error, setError] = useState('');
  const [loadingMessage, setLoadingMessage] = useState('');
  const [isBusy, setIsBusy] = useState(false);
  // Al reiniciar el asistente se vuelve a pedir el capital por defecto.
  const [capitalRefreshNonce, setCapitalRefreshNonce] = useState(0);

  const execution = useWalletExecution();
  const autoAnalyzedRef = useRef(false);
  const isMountedRef = useRef(true);
  const totalUsdTargetTouchedRef = useRef(defaults?.totalUsdTarget != null);
  const walletAddressRef = useRef(null);
  const targetWalletAddressRef = useRef(null);
  const token0TouchedRef = useRef(defaults?.token0Address != null);
  const token1TouchedRef = useRef(defaults?.token1Address != null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
  }, []);

  // ── effects ───────────────────────────────────────────────────────

  // Depende de `version` porque el catalogo cambia: v4 ofrece ETH nativo donde
  // v3 ofrece WETH. Sin recargar al cambiar de version quedaba el token que no
  // corresponde ya elegido.
  useEffect(() => {
    async function loadTokenList() {
      try {
        const data = await uniswapApi.getSmartCreateTokenList(network, version);
        setTokenList(Array.isArray(data) ? data : []);
      } catch (err) {
        setTokenList([]);
        setError(err.message || 'No se pudo cargar la lista de tokens.');
      }
    }
    loadTokenList().catch(() => {});
  }, [network, version]);

  // Defaults de UX: ETH nativo en v4, WETH en v3 y el estable de la red.
  // Solo se aplican cuando no hay defaults explícitos ni una selección manual.
  useEffect(() => {
    if (!tokenList.length) return;
    if (!defaults?.token0Address && !token0TouchedRef.current && !customToken0.trim() && !token0Address) {
      const preferredToken0 = resolveDefaultTokenAddress(tokenList, ['ETH', 'WETH']);
      if (preferredToken0) setToken0AddressState(preferredToken0);
    }
    if (!defaults?.token1Address && !token1TouchedRef.current && !customToken1.trim() && !token1Address) {
      const preferredToken1 = resolveDefaultTokenAddress(tokenList, network === 'robinhood' ? ['USDG'] : ['USDC']);
      if (preferredToken1) setToken1AddressState(preferredToken1);
    }
  }, [customToken0, customToken1, defaults?.token0Address, defaults?.token1Address, network, token0Address, token1Address, tokenList]);

  // Si cambia la red o la versión, conserva las selecciones que siguen en el
  // catálogo y solo suelta las addresses que ya no son válidas. Los defaults
  // automáticos se pueden volver a resolver después; una selección manual no
  // se reemplaza silenciosamente por otra.
  useEffect(() => {
    if (!tokenList.length) return;
    if (
      token0Address
      && !customToken0.trim()
      && !tokenList.some((token) => String(token?.address || '').toLowerCase() === token0Address.toLowerCase())
    ) {
      setToken0AddressState('');
    }
    if (
      token1Address
      && !customToken1.trim()
      && !tokenList.some((token) => String(token?.address || '').toLowerCase() === token1Address.toLowerCase())
    ) {
      setToken1AddressState('');
    }
  }, [customToken0, customToken1, defaults?.token0Address, defaults?.token1Address, token0Address, token1Address, tokenList]);

  // El objetivo inicial se calcula desde el saldo utilizable de la wallet
  // actual. Si el usuario cambia de wallet, el valor anterior deja de ser
  // válido y se vuelve a solicitar para la nueva dirección.
  useEffect(() => {
    if (defaults?.totalUsdTarget != null) {
      totalUsdTargetTouchedRef.current = true;
      setWalletAssetsDefaultLoading(false);
      setWalletAssetsDefaultError('');
      return undefined;
    }

    const nextWalletAddress = String(wallet?.address || '').toLowerCase();
    const walletChanged = targetWalletAddressRef.current !== null
      && targetWalletAddressRef.current !== nextWalletAddress;
    targetWalletAddressRef.current = nextWalletAddress;
    if (walletChanged) totalUsdTargetTouchedRef.current = false;
    if (totalUsdTargetTouchedRef.current) {
      setWalletAssetsDefaultLoading(false);
      return undefined;
    }
    setTotalUsdTarget('');
    setWalletAssetsDefaultError('');

    if (!wallet?.address || typeof uniswapApi.getSmartCreateAssets !== 'function') {
      setWalletAssetsDefaultLoading(false);
      return undefined;
    }

    let cancelled = false;
    setWalletAssetsDefaultLoading(true);
    uniswapApi.getSmartCreateAssets({ network, walletAddress: wallet.address })
      .then((data) => {
        if (cancelled || totalUsdTargetTouchedRef.current) return;
        const target = computeDefaultTargetUsd(data?.assets || []);
        if (target) {
          setTotalUsdTarget(target);
        } else {
          setWalletAssetsDefaultError('No se encontró saldo utilizable con precio. Introduce el objetivo manualmente.');
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setWalletAssetsDefaultError(err.message || 'No se pudo calcular el objetivo desde la wallet. Introdúcelo manualmente.');
      })
      .finally(() => {
        if (!cancelled) setWalletAssetsDefaultLoading(false);
      });

    return () => { cancelled = true; };
  }, [defaults?.totalUsdTarget, network, wallet?.address, capitalRefreshNonce]);

  // Un cambio de wallet invalida cualquier análisis o plan generado para la
  // dirección anterior, pero conserva el par para que el usuario no tenga
  // que volver a elegir ETH/WETH y USDC.
  useEffect(() => {
    const nextAddress = String(wallet?.address || '').toLowerCase();
    if (walletAddressRef.current === null) {
      walletAddressRef.current = nextAddress;
      return;
    }
    if (walletAddressRef.current === nextAddress) return;
    walletAddressRef.current = nextAddress;
    setStep(STEP.POOL);
    setSuggestions(null);
    setAvailableAssets([]);
    setFundingPlan(null);
    setFundingIssue(null);
    setPrepareData(null);
    setTxHashes([]);
    setCompletedTxIndex(-1);
    setCurrentTxIndex(-1);
    setFailedTxLabel('');
    setAssetSelections({});
    setImportedFundingTokens([]);
    setImportTokenAddress('');
    setError('');
    setHasFundingEdits(false);
    autoAnalyzedRef.current = false;
    execution.reset();
  }, [execution, wallet?.address]);

  useEffect(() => {
    setStep(STEP.POOL);
    setSuggestions(null);
    setAvailableAssets([]);
    setFundingPlan(null);
    setFundingIssue(null);
    setPrepareData(null);
    setTxHashes([]);
    setAssetSelections({});
    setImportedFundingTokens([]);
    setImportTokenAddress('');
    setError('');
    setHasFundingEdits(false);
    autoAnalyzedRef.current = false;
  }, [network, version]);

  useEffect(() => {
    if (!execution.normalizedError?.message) return;
    setError(execution.normalizedError.message);
  }, [execution.normalizedError]);

  useEffect(() => {
    setTxHashes(execution.txHashes);
    setCompletedTxIndex(execution.progress.completed - 1);
    setCurrentTxIndex(execution.currentTx?.index ?? -1);

    if (execution.state === WALLET_EXECUTION_STATE.PREFLIGHT) {
      setLoadingMessage('Validando transacciones antes de abrir la wallet...');
      return;
    }
    if (execution.state === WALLET_EXECUTION_STATE.AWAITING_WALLET) {
      setLoadingMessage(execution.currentTx?.label
        ? `Firma "${execution.currentTx.label}" en tu wallet...`
        : 'Firma la transacción en tu wallet...');
      setStep(STEP.SIGNING);
      return;
    }
    if (execution.state === WALLET_EXECUTION_STATE.BROADCAST_SUBMITTED || execution.state === WALLET_EXECUTION_STATE.NETWORK_CONFIRMING) {
      setLoadingMessage(execution.currentTx?.label
        ? `Esperando confirmación on-chain de "${execution.currentTx.label}"...`
        : 'Esperando confirmación on-chain...');
      setStep(STEP.SIGNING);
      return;
    }
    if (execution.state === WALLET_EXECUTION_STATE.FINALIZE_PENDING) {
      setLoadingMessage('Conciliando recibos y finalizando la creación del LP...');
      setStep(STEP.SIGNING);
      return;
    }
    if (execution.state === WALLET_EXECUTION_STATE.DONE) {
      setLoadingMessage('');
      setStep(STEP.DONE);
      return;
    }
    if (execution.state === WALLET_EXECUTION_STATE.NEEDS_RECONCILE || execution.state === WALLET_EXECUTION_STATE.FAILED) {
      setLoadingMessage('');
      setStep(STEP.ERROR);
      return;
    }
    if (execution.state === WALLET_EXECUTION_STATE.IDLE) {
      setLoadingMessage('');
    }
  }, [execution.currentTx, execution.progress.completed, execution.state, execution.txHashes]);

  const handleAnalyzePoolRef = useRef(null);

  useEffect(() => {
    if (autoAnalyzedRef.current) return;
    if (!wallet?.address) return;
    if (step !== STEP.POOL) return;
    if (!defaults?.token0Address || !defaults?.token1Address) return;
    if (!defaults?.fee || !defaults?.totalUsdTarget) return;
    autoAnalyzedRef.current = true;
    handleAnalyzePoolRef.current?.().catch(() => {});
  }, [wallet?.address, defaults?.token0Address, defaults?.token1Address, defaults?.fee, defaults?.totalUsdTarget, step]);

  // ── derived / memos ───────────────────────────────────────────────

  const tokenOptions = useMemo(() => (
    tokenList.map((token) => ({
      // El nativo de v4 es address(0): mostrar "0x0000…0000" parece la
      // direccion de quema y no aporta nada, asi que se etiqueta como tal.
      label: token.isNative
        ? `${token.symbol} (nativo)`
        : `${token.symbol} (${token.address.slice(0, 6)}…${token.address.slice(-4)})`,
      value: token.address,
    }))
  ), [tokenList]);

  const activeRange = useMemo(() => {
    if (!suggestions) return null;
    if (rangeMode === 'auto') return getSelectedPreset(suggestions, selectedPreset);
    const customAmounts = computeCustomAmounts(suggestions, totalUsdTarget, customWeightToken0);
    return {
      preset: 'custom',
      label: 'Personalizado',
      rangeLowerPrice: Number(customLowerPrice || 0),
      rangeUpperPrice: Number(customUpperPrice || 0),
      widthPct: suggestions.currentPrice > 0
        ? (((Number(customUpperPrice || 0) - Number(customLowerPrice || 0)) / Number(suggestions.currentPrice)) * 100)
        : 0,
      targetWeightToken0Pct: Number(customWeightToken0 || 0),
      amount0Desired: customAmounts.amount0Desired,
      amount1Desired: customAmounts.amount1Desired,
    };
  }, [customLowerPrice, customUpperPrice, customWeightToken0, rangeMode, selectedPreset, suggestions, totalUsdTarget]);

  const normalizedFundingSelections = useMemo(() => toFundingSelections(assetSelections), [assetSelections]);

  // ── handlers ──────────────────────────────────────────────────────

  function handleTotalUsdTargetChange(value) {
    totalUsdTargetTouchedRef.current = true;
    setTotalUsdTarget(value);
    setWalletAssetsDefaultError('');
  }

  function handleToken0AddressChange(value) {
    token0TouchedRef.current = true;
    setToken0AddressState(value);
  }

  function handleToken1AddressChange(value) {
    token1TouchedRef.current = true;
    setToken1AddressState(value);
  }

  handleAnalyzePoolRef.current = handleAnalyzePool;
  async function handleAnalyzePool() {
    if (!wallet?.address) {
      setError('Conecta tu wallet antes de crear una posición LP.');
      return;
    }

    const resolvedToken0 = customToken0.trim() || token0Address;
    const resolvedToken1 = customToken1.trim() || token1Address;
    if (!resolvedToken0 || !resolvedToken1) {
      setError('Selecciona o importa ambos tokens del par.');
      return;
    }
    if (resolvedToken0.toLowerCase() === resolvedToken1.toLowerCase()) {
      setError('Los tokens del par deben ser distintos.');
      return;
    }
    if (!Number(totalUsdTarget) || Number(totalUsdTarget) <= 0) {
      setError('Define un valor total objetivo mayor que cero.');
      return;
    }

    setError('');
    setIsBusy(true);
    setLoadingMessage('Analizando el pool y calculando presets de rango con ATR...');
    try {
      const data = await uniswapApi.smartCreateSuggest({
        network,
        version,
        walletAddress: wallet.address,
        token0Address: resolvedToken0,
        token1Address: resolvedToken1,
        fee,
        totalUsdTarget: Number(totalUsdTarget),
        ...(version === 'v4' && v4Hooks ? { hooks: v4Hooks } : {}),
        ...(version === 'v4' && v4TickSpacing != null ? { tickSpacing: v4TickSpacing } : {}),
        ...(version === 'v4' && existingV4Pool ? { poolId: existingV4Pool.poolId } : {}),
        ...(version === 'v4' && v4DynamicFeeHook?.versionId != null ? { v4DynamicFeeHookVersionId: Number(v4DynamicFeeHook.versionId) } : {}),
      });
      setToken0AddressState(resolvedToken0);
      setToken1AddressState(resolvedToken1);
      setSuggestions(data);
      setFundingIssue(null);
      setSelectedPreset(data?.suggestions?.[1]?.preset || data?.suggestions?.[0]?.preset || 'balanced');
      setCustomLowerPrice(String(data?.suggestions?.[1]?.rangeLowerPrice || data?.suggestions?.[0]?.rangeLowerPrice || ''));
      setCustomUpperPrice(String(data?.suggestions?.[1]?.rangeUpperPrice || data?.suggestions?.[0]?.rangeUpperPrice || ''));
      setCustomWeightToken0(String(data?.suggestions?.[1]?.targetWeightToken0Pct || data?.suggestions?.[0]?.targetWeightToken0Pct || '50'));
      setStep(STEP.RANGE);
    } catch (err) {
      setError(err.message || 'No se pudo analizar el pool.');
      setStep(STEP.ERROR);
    } finally {
      setIsBusy(false);
      setLoadingMessage('');
    }
  }

  async function refreshFundingPlan({ preserveSelections = false } = {}) {
    if (!wallet?.address || !activeRange) return null;
    setError('');
    setIsBusy(true);
    setLoadingMessage('Construyendo plan de fondeo y swaps...');

    try {
      const assetsData = await uniswapApi.getSmartCreateAssets({
        network,
        walletAddress: wallet.address,
        importTokenAddresses: importedFundingTokens,
      });
      if (!isMountedRef.current) return null;
      setAvailableAssets(assetsData.assets || []);
      const plan = await uniswapApi.smartCreateFundingPlan({
        network,
        version,
        walletAddress: wallet.address,
        token0Address,
        token1Address,
        fee,
        totalUsdTarget: Number(totalUsdTarget),
        targetWeightToken0Pct: Number(activeRange.targetWeightToken0Pct),
        rangeLowerPrice: Number(activeRange.rangeLowerPrice),
        rangeUpperPrice: Number(activeRange.rangeUpperPrice),
        maxSlippageBps: Number(maxSlippageBps || 50),
        importTokenAddresses: importedFundingTokens,
        fundingSelections: preserveSelections ? normalizedFundingSelections : undefined,
        ...buildOptionalPoolContext(suggestions),
        ...(version === 'v4' && v4Hooks ? { hooks: v4Hooks } : {}),
        ...(version === 'v4' && v4TickSpacing != null ? { tickSpacing: v4TickSpacing } : {}),
        ...(version === 'v4' && existingV4Pool ? { poolId: existingV4Pool.poolId } : {}),
        ...(version === 'v4' && v4DynamicFeeHook?.versionId != null ? { v4DynamicFeeHookVersionId: Number(v4DynamicFeeHook.versionId) } : {}),
      });
      if (!isMountedRef.current) return null;

      setAvailableAssets(plan.availableFundingAssets || assetsData.assets || []);
      setFundingPlan(plan);
      setFundingIssue(null);
      if (!preserveSelections || !hasFundingEdits) {
        setAssetSelections(buildSelectionMap(plan.selectedFundingAssets || []));
      }
      setStep(STEP.FUNDING);
      return plan;
    } catch (err) {
      if (!isMountedRef.current) return null;
      setFundingPlan(null);
      setFundingIssue(deriveFundingIssue(err));
      setError('');
      setStep(STEP.FUNDING);
      return null;
    } finally {
      if (isMountedRef.current) {
        setIsBusy(false);
        setLoadingMessage('');
      }
    }
  }

  async function handleContinueToFunding() {
    if (!activeRange?.rangeLowerPrice || !activeRange?.rangeUpperPrice) {
      setError('Define un rango válido antes de continuar.');
      return;
    }
    if (Number(activeRange.rangeLowerPrice) >= Number(activeRange.rangeUpperPrice)) {
      setError('El límite inferior del rango debe quedar por debajo del superior.');
      return;
    }
    if (!Number(activeRange.targetWeightToken0Pct) || Number(activeRange.targetWeightToken0Pct) <= 0 || Number(activeRange.targetWeightToken0Pct) >= 100) {
      setError('El balance objetivo entre activos debe estar entre 0% y 100%.');
      return;
    }
    setHasFundingEdits(false);
    await refreshFundingPlan({ preserveSelections: false });
  }

  /**
   * Reintento desde el panel de error. NO preserva la selección: si el plan
   * fallo porque lo habilitado no cubria el objetivo, reenviar esa misma
   * selección vuelve a fallar igual, y en estado de error `fundingPlan` es
   * null asi que "Usar recomendado" ni se renderiza — el usuario quedaba sin
   * salida. Soltando la selección el server vuelve a optimizar sobre toda la
   * wallet y los checkboxes se repueblan con lo que eligio.
   */
  async function handleRetryFunding() {
    setHasFundingEdits(false);
    await refreshFundingPlan({ preserveSelections: false });
  }

  async function handleApplyRecommended() {
    const recommended = fundingPlan?.recommendedFundingSelection;
    if (!Array.isArray(recommended) || recommended.length === 0) return;
    const recommendedMap = {};
    for (const item of recommended) {
      const asset = (availableAssets || []).find((a) => a.id === item.assetId);
      if (!asset) continue;
      recommendedMap[item.assetId] = {
        enabled: true,
        amount: asset.usableBalance || asset.balance,
      };
    }
    setAssetSelections(recommendedMap);
    setHasFundingEdits(true);
    await refreshFundingPlan({ preserveSelections: true });
  }

  // Los overrides existen para `retryFromChain`: el plan recién calculado
  // todavía no está en el estado de este render.
  async function handlePrepareReview({ fundingPlanOverride = null, fundingSelectionsOverride = null } = {}) {
    if (!(fundingPlanOverride || fundingPlan)) {
      setError('Genera primero un plan de fondeo.');
      return false;
    }
    setError('');
    setIsBusy(true);
    setLoadingMessage('Validando el plan final y preparando transacciones...');
    try {
      const data = await uniswapApi.prepareCreatePosition({
        network,
        version,
        walletAddress: wallet.address,
        token0Address,
        token1Address,
        fee,
        totalUsdTarget: Number(totalUsdTarget),
        targetWeightToken0Pct: Number(activeRange.targetWeightToken0Pct),
        rangeLowerPrice: Number(activeRange.rangeLowerPrice),
        rangeUpperPrice: Number(activeRange.rangeUpperPrice),
        maxSlippageBps: Number(maxSlippageBps || 50),
        importTokenAddresses: importedFundingTokens,
        fundingSelections: fundingSelectionsOverride || normalizedFundingSelections,
        ...buildOptionalPoolContext(suggestions),
        ...(version === 'v4' && v4Hooks ? { hooks: v4Hooks } : {}),
        ...(version === 'v4' && v4TickSpacing != null ? { tickSpacing: v4TickSpacing } : {}),
        ...(version === 'v4' && existingV4Pool ? { poolId: existingV4Pool.poolId } : {}),
        ...(version === 'v4' && v4DynamicFeeHook?.versionId != null ? { v4DynamicFeeHookVersionId: Number(v4DynamicFeeHook.versionId) } : {}),
      });
      setPrepareData(data);
      setFundingIssue(null);
      setStep(STEP.REVIEW);
      return true;
    } catch (err) {
      setFundingIssue(deriveFundingIssue(err));
      setError('');
      setStep(STEP.FUNDING);
      return false;
    } finally {
      setIsBusy(false);
      setLoadingMessage('');
    }
  }

  async function handleExecute() {
    if (!prepareData?.txPlan?.length) {
      setError('No hay transacciones preparadas para firmar.');
      return;
    }
    if (prepareData.expiresAt && Date.now() > prepareData.expiresAt) {
      setError('El plan expiró, los precios pueden haber cambiado. Vuelve a preparar las transacciones.');
      setStep(STEP.REVIEW);
      return;
    }
    setError('');
    setFailedTxLabel('');

    const finalizeResult = await execution.runPlan({
      action: 'create-position',
      chainId: prepareData.txPlan[0]?.chainId || null,
      txPlan: prepareData.txPlan,
      finalizePayload: {
        network,
        version,
        walletAddress: wallet.address,
      },
      finalizeKind: 'position_action',
    });

    // Si hay txHashes, las transacciones YA se confirmaron on-chain: la
    // posicion existe y hay que avisarle al caller aunque el finalize del
    // servidor no haya llegado a 'done' (runPlan devuelve txHashes con status
    // no-terminal cuando el polling de la operacion falla o expira).
    //
    // Antes solo se llamaba a onFinalized con status 'done'. Un finalize a
    // medias no vinculaba el LP al orquestador NI mostraba error: el usuario
    // veia la plata salir de la wallet y ninguna posicion en la app, sin
    // ninguna pista de que la posicion existia y habia que adoptarla.
    // Caso silencioso que dejaba posiciones huerfanas: `runPlan` devuelve un
    // objeto CON txHashes pero status distinto de 'done' cuando las txs ya se
    // confirmaron on-chain y lo que fallo fue la conciliacion del backend.
    // Antes solo se avisaba con status 'done', asi que el usuario veia salir
    // la plata y ninguna posicion en la app, sin pista de que existia.
    //
    // El resto de los fallos (una tx que revierte, el finalize que no se
    // envia) devuelven null y ya los muestra el runner con su propio error;
    // no los tocamos para no tapar ese mensaje.
    if (finalizeResult?.txHashes?.length) {
      const parcial = finalizeResult.status !== 'done';
      onFinalized?.({ txHashes: finalizeResult.txHashes, finalizeResult, partial: parcial });
      if (parcial) {
        setError(
          'Las transacciones se confirmaron on-chain pero el servidor no terminó de '
          + 'conciliar la operación. La posición YA existe en tu wallet — si no aparece '
          + 'en el orquestador, vinculala con "Adoptar LP existente".'
        );
      }
    } else if (!finalizeResult && execution.currentTx?.label) {
      setFailedTxLabel(execution.currentTx.label);
    }
  }

  function clearChainState() {
    setAvailableAssets([]);
    setFundingPlan(null);
    setFundingIssue(null);
    setPrepareData(null);
    setTxHashes([]);
    setCompletedTxIndex(-1);
    setCurrentTxIndex(-1);
    setFailedTxLabel('');
    setAssetSelections({});
    setImportedFundingTokens([]);
    setImportTokenAddress('');
    setError('');
    setHasFundingEdits(false);
    execution.reset();
  }

  /**
   * Reintento tras un fallo a mitad de las transacciones. Conserva toda la
   * configuración (capital incluido) y rehace fondeo y prepare con el estado
   * actual de la cadena: lo ya minado no se repite porque el plan nuevo ya no
   * lo necesita, y no se reutilizan cotizaciones ni deadlines caducados.
   * Devuelve true si terminó en Revisión.
   */
  async function retryFromChain() {
    clearChainState();
    const plan = await refreshFundingPlan({ preserveSelections: false });
    if (!plan) return false;
    const selections = toFundingSelections(buildSelectionMap(plan.selectedFundingAssets || []));
    return handlePrepareReview({ fundingPlanOverride: plan, fundingSelectionsOverride: selections });
  }

  function handleReset() {
    // El capital se vuelve a calcular con el saldo actual salvo que venga fijado por defaults.
    totalUsdTargetTouchedRef.current = defaults?.totalUsdTarget != null;
    setCapitalRefreshNonce((n) => n + 1);
    setStep(STEP.POOL);
    setSuggestions(null);
    setAvailableAssets([]);
    setFundingPlan(null);
    setFundingIssue(null);
    setPrepareData(null);
    setTxHashes([]);
    setCompletedTxIndex(-1);
    setCurrentTxIndex(-1);
    setFailedTxLabel('');
    setAssetSelections({});
    setImportedFundingTokens([]);
    setImportTokenAddress('');
    setError('');
    setHasFundingEdits(false);
    execution.reset();
  }

  function handleAddFundingImport() {
    const normalized = importTokenAddress.trim();
    if (!normalized) return;
    if (!importedFundingTokens.includes(normalized)) {
      setImportedFundingTokens((prev) => [...prev, normalized]);
    }
    setImportTokenAddress('');
    setHasFundingEdits(true);
  }

  // ── derived values for the UI ─────────────────────────────────────

  const reviewFundingAssets = prepareData?.fundingPlan?.selectedFundingAssets || fundingPlan?.selectedFundingAssets || [];
  const reviewSwapPlan = prepareData?.swapPlan || fundingPlan?.swapPlan || [];
  const fundingDiagnostics = fundingPlan || fundingIssue?.details || null;

  return {
    // core wizard state
    network,
    version,
    step,
    setStep,
    fee,
    setFee,
    token0Address,
    setToken0Address: handleToken0AddressChange,
    token1Address,
    setToken1Address: handleToken1AddressChange,
    customToken0,
    setCustomToken0,
    customToken1,
    setCustomToken1,
    totalUsdTarget,
    setTotalUsdTarget: handleTotalUsdTargetChange,
    walletAssetsDefaultLoading,
    walletAssetsDefaultError,
    rangeMode,
    setRangeMode,
    selectedPreset,
    setSelectedPreset,
    customLowerPrice,
    setCustomLowerPrice,
    customUpperPrice,
    setCustomUpperPrice,
    customWeightToken0,
    setCustomWeightToken0,
    maxSlippageBps,
    setMaxSlippageBps,
    importTokenAddress,
    setImportTokenAddress,
    importedFundingTokens,
    assetSelections,
    setAssetSelections,
    setHasFundingEdits,
    tokenList,
    suggestions,
    availableAssets,
    fundingPlan,
    fundingIssue,
    prepareData,
    txHashes,
    completedTxIndex,
    currentTxIndex,
    failedTxLabel,
    error,
    loadingMessage,
    isBusy,

    // derived
    tokenOptions,
    activeRange,
    reviewFundingAssets,
    reviewSwapPlan,
    fundingDiagnostics,

    // handlers
    handleAnalyzePool,
    handleContinueToFunding,
    handleApplyRecommended,
    handleRetryFunding,
    handlePrepareReview,
    handleExecute,
    handleReset,
    retryFromChain,
    // La wallet no siempre responde por WalletConnect: se puede dejar de esperar.
    awaitingWallet: execution.state === 'awaiting_wallet',
    cancelWalletWait: execution.cancelWalletWait,
    handleAddFundingImport,
    refreshFundingPlan,
  };
}
