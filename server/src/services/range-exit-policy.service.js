/**
 * Politica de cobertura por BORDE DE RANGO (`range_exit_v1`).
 *
 * Idea: cubrir el 100% del delta al abrir y NO volver a tocar el hedge
 * mientras el precio siga dentro del rango del LP. Solo se rebalancea en dos
 * eventos: cuando el precio SALE del rango y cuando VUELVE a entrar.
 *
 * Por que el borde es el punto natural de rebalanceo, y no una eleccion
 * arbitraria: el delta de un LP concentrado solo cambia DENTRO del rango.
 * Fuera es constante — 0 por encima del borde superior (el LP quedo todo en
 * estable) y el maximo por debajo del inferior (quedo todo en volatil). O sea
 * la gamma se apaga justo en el borde. Rebalancear ahi es rebalancear donde el
 * ajuste es exacto y permanente hasta el proximo cruce, en vez de perseguir un
 * delta que se mueve.
 *
 * El intercambio, dicho sin adornos: dentro del rango la posicion queda con
 * gamma negativa sin cubrir. El LP es concavo en precio y un short estatico es
 * lineal, asi que la suma pierde con movimiento en cualquier direccion y gana
 * con quietud (mas las fees). Esta politica NO elimina ese coste: elige pagarlo
 * como divergencia en vez de como comisiones de rebalanceo. Es la apuesta
 * correcta cuando el coste de ejecucion domina a la volatilidad realizada
 * dentro del rango, y la equivocada cuando pasa lo contrario. Por eso nace en
 * sombra y se promueve con datos, no con opinion.
 *
 * Ojo con el parecido enganoso: esto NO es el viejo `zoneHedgeMultiplierCenter
 * = 0.6`. Aquel sub-cubria de forma PERMANENTE un 40% del delta, asi que en
 * tendencia el hueco solo crecia. Aqui se abre en 1.0 y la divergencia arranca
 * en cero, es simetrica alrededor del punto de apertura, y el cruce de borde le
 * pone un techo. Se parecen en la forma (menos cobertura en el centro) y se
 * diferencian en lo que importa (el sesgo y el tope).
 */
const {
  ESTIMATED_TAKER_FEE_RATE,
  DEFAULT_MIN_ORDER_NOTIONAL_USD,
} = require('./protected-pool-delta-neutral.helpers');

const RANGE_EXIT_V1 = 'range_exit_v1';

// Confirmacion temporal del cruce: una mecha que pincha el borde y vuelve no es
// una salida del rango. Era 120 s; el #57 reboto 8 veces en el borde inferior
// en dos dias (2026-10-22/23) con 120 s y 0,15%, y cada rebote era una orden.
// Se subio a 5 min junto con el margen (2026-10-24, decision del usuario).
const CROSS_CONFIRM_MS = 300_000;

// Limites del corrimiento del trigger. El MINIMO es hoy el valor efectivo en
// el 100% de los casos: la derivacion por coste queda siempre por debajo (ver
// `resolveTriggerOffsetPct`). El maximo evita el otro extremo degenerado, un
// offset tan ancho que la cobertura llegue tarde a un movimiento real.
// El piso era 0,15%; con el precio oscilando sobre el borde no frenaba nada.
const MIN_TRIGGER_OFFSET_PCT = 0.004; // 0.4%
const MAX_TRIGGER_OFFSET_PCT = 0.02;   // 2%

// Cuantas veces el coste de ida y vuelta debe cubrir el movimiento antes de
// que valga la pena cruzar. 2 = el viaje tiene que pagar el doble de lo que
// cuesta, que es el mismo espiritu del `x3` de la banda cost-aware legacy pero
// medido sobre el ajuste del borde, no sobre el drift instantaneo.
const COST_COVERAGE_MULTIPLE = 2;

// Cuanto puede alejarse el short REAL del ultimo target que esta politica
// mando antes de considerar que esa orden no aterrizo. Cubre el redondeo del
// exchange (szDecimals) sin tapar un llenado parcial.
const COMMIT_TOLERANCE_PCT = 0.02;

// Cuanto tiene que bajar el precio desde el punto en que la compuerta de riesgo
// recorto el short para poder reponerlo. Es la misma separacion que hay entre
// salir por arriba (+0,4%) y reentrar (-0,4%): sin ella, reponer cerca del
// precio que disparo la compuerta la volveria a disparar.
//
// Se DUPLICA con cada recorte seguido dentro del rango. Con la cuenta corta de
// margen el short repuesto nace ya cerca de la compuerta, y con una separacion
// fija se entraba en cerrar y reponer: 43 veces en 20 dias en la prueba
// historica (ventana del 2025-10-12), pagando el rebote cada vez.
const RISK_RESTORE_OFFSET_PCT = 2 * MIN_TRIGGER_OFFSET_PCT;

function resolveRiskRestoreOffsetPct(streak) {
  const extra = Math.min(6, Math.max(0, Math.floor(finite(streak, 1)) - 1));
  return RISK_RESTORE_OFFSET_PCT * (2 ** extra);
}

/**
 * Estado de la politica tras un recorte de la compuerta de riesgo: adopta el
 * tamano recortado (no se pelea con ella) y lo deja marcado como pendiente.
 */
function markRiskReduction(policyState, { targetQty, priceUsd, now = Date.now() }) {
  return {
    ...policyState,
    committedTargetQty: targetQty,
    committedRule: 'delta',
    riskCutStreak: Math.max(0, finite(policyState?.riskCutStreak, 0)) + 1,
    riskReduced: { priceUsd, at: now, restoreStartedAt: null },
  };
}

// Regla de la REENTRADA (`reentryRule`). En vivo solo opera `balanced`; las otras
// dos existen para `scripts/range-exit-backtest.js`. La prueba de 2024-2026 no
// les encontro ventaja media (2026-12-31), asi que no hay forma de activarlas
// por configuracion.
//   balanced  short equilibrado entero de una vez (la vigente).
//   delta     delta del momento, congelado hasta el proximo cruce.
//   staged    delta del momento y, segun el precio se adentra, lo acompana por
//             escalones SOLO en direccion al equilibrado; al llegar, se congela.
const REENTRY_RULES = ['balanced', 'delta', 'staged'];
const DEFAULT_REENTRY_RULE = 'balanced';
// Tamano del escalon de `staged`, como fraccion del short equilibrado.
const STAGED_STEP_PCT = 0.25;

// Piso absoluto de esa tolerancia: solo ruido de coma flotante, nada que
// represente cobertura real.
const RESIDUAL_QTY = 1e-8;

// Hasta que fraccion del minimo de orden se considera POLVO lo que queda por
// cubrir fuera del rango (con el minimo de $11, $1.10).
const DUST_TARGET_FRACTION = 0.1;
// Prueba que hace falta para cerrar un short que hasta ahora cubria algo: varias
// lecturas on-chain DISTINTAS y completas (`feesReadAt`), y que entre la primera
// y la ultima pase este tiempo. No vale el reloj: con el RPC diferido o caido el
// motor sigue decidiendo cada 30 s con la misma foto, y un unico cero falso
// "duraria" lo que durase la averia. Un short cerrado por error no se reabre solo.
const DUST_CONFIRM_MS = 15 * 60_000;
const DUST_MIN_READS = 3;
// Dos lecturas mas juntas que esto cuentan como una.
const DUST_READ_GAP_MS = 60_000;

function finite(value, fallback = null) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Clave estable del rango vigente. Si el orquestador re-centra el LP, cambia
 * la clave y la politica re-ancla: un rango nuevo es una apertura nueva, y
 * arrastrar el estado del anterior dejaria el hedge anclado a un borde que ya
 * no existe.
 */
function rangeKey(rangeLowerPrice, rangeUpperPrice) {
  const lower = finite(rangeLowerPrice);
  const upper = finite(rangeUpperPrice);
  if (!(lower > 0 && upper > lower)) return null;
  return `${lower.toFixed(8)}:${upper.toFixed(8)}`;
}

function resolveZone(price, lower, upper) {
  if (price >= upper) return 'above';
  if (price <= lower) return 'below';
  return 'inside';
}

/**
 * Corrimiento del trigger.
 *
 * El pedido original fue "correr un poco el trigger para cubrir comisiones", y
 * la forma honesta de elegir ese "poco" es preguntarle al coste. Cruzar implica
 * un ajuste y volver implica deshacerlo, asi que el viaje redondo cuesta ~2x la
 * comision. Pidiendo que el movimiento le gane a ese coste con margen:
 *
 *     adjustQty * movimiento >= COST_COVERAGE_MULTIPLE * 2 * comision(adjustQty)
 *
 * Y como la comision de Hyperliquid es puramente proporcional al notional, al
 * despejar `adjustQty` se cancela: `offsetPct = 4 * takerFeeRate`.
 *
 * ⚠️ Esa derivacion NO gobierna, y decirlo importa mas que conservarla:
 *
 *   - Con el taker en 0.00025 da 0.10%, POR DEBAJO del piso de 0.4%. El clamp
 *     gana siempre.
 *   - Y no hay tasa real que pasar: `assetContext.takerFeeRate` no lo puebla
 *     nadie en todo el servidor (verificado con grep el 2026-09-23). El motor
 *     tampoco se la pasa a esta funcion.
 *
 * O sea que el offset efectivo es 0.4%, constante, en el 100% de los casos.
 * Se deja la derivacion escrita porque es el razonamiento que justifica el
 * valor, pero el codigo ya no aparenta que la tasa manda. Para que vuelva a
 * mandar hace falta que la tasa supere 0.1% Y que alguien la pueble de
 * verdad; ese dia hay que revisar tambien el piso.
 *
 * Y ojo con la premisa: la cancelacion de `adjustQty` supone que el coste no
 * tiene parte fija. El minimo de orden de $11 ES una parte fija — por debajo,
 * la orden no es cara, es imposible. Ese caso se atiende aparte, en
 * `commit_below_min_notional`.
 */
function resolveTriggerOffsetPct({ takerFeeRate = ESTIMATED_TAKER_FEE_RATE } = {}) {
  const rate = finite(takerFeeRate, ESTIMATED_TAKER_FEE_RATE);
  if (!(rate > 0)) return MIN_TRIGGER_OFFSET_PCT;
  const derivado = 2 * COST_COVERAGE_MULTIPLE * rate;
  // Los clamps no son la red, son quien decide: ver la nota de arriba.
  return Math.min(MAX_TRIGGER_OFFSET_PCT, Math.max(MIN_TRIGGER_OFFSET_PCT, derivado));
}

/**
 * Objetivo fuera del rango, sin polvo.
 *
 * Del lado en que el LP queda todo en estable el delta casi nunca es cero
 * exacto: quedan las comisiones sin cobrar en el token volatil. Si valen
 * centavos, perseguirlas dejaba un short mayor que ellas atascado para siempre
 * —la diferencia no llega al minimo de orden, y cerrar del todo, que si se puede
 * enviar, solo se intentaba con el objetivo en cero—.
 *
 * Solo se redondea a cero si se cumple TODO:
 *   - fuera del rango: dentro, un delta chico puede crecer sin cruzar nada;
 *   - lo que se dejaria sin cubrir es despreciable EN USD del volatil. No en
 *     cantidad: 0.19 VVV de comisiones son $7 de exposicion real y su short se
 *     queda (orquestador #82, 2026-12-31);
 *   - cerrar deja menos descuadre que mantener.
 *
 * No depende de que borde se cruzo: con la estable en token0 (USDC/VVV) el lado
 * "todo estable" es el INFERIOR del precio del pool. Del lado "todo volatil" el
 * delta es el LP entero y nunca es polvo.
 */
function resolveOutsideTarget({ targetQty, heldQty, zone, hedgePriceUsd, minNotionalUsd }) {
  const price = finite(hedgePriceUsd, 0);
  if (zone === 'inside' || !(price > 0) || !(targetQty > 0)) return targetQty;
  const negligible = targetQty * price <= DUST_TARGET_FRACTION * minNotionalUsd;
  return negligible && heldQty - targetQty > targetQty ? 0 : targetQty;
}

/**
 * Acumula lecturas que dicen "no queda nada que cubrir". Una lectura repetida,
 * sin sello, vieja o del futuro no suma ni borra lo ya reunido; borrarlo es cosa
 * de quien llama, en cuanto una foto vuelve a mostrar delta.
 */
function collectDustEvidence(prior, feesReadAt, now) {
  const readAt = finite(feesReadAt, 0);
  const reads = finite(prior?.reads, 0);
  const lastReadAt = finite(prior?.lastReadAt, 0);
  const usable = readAt > 0 && readAt <= now && now - readAt <= DUST_CONFIRM_MS;
  if (!usable || (reads > 0 && readAt - lastReadAt < DUST_READ_GAP_MS)) {
    return { confirmed: false, fresh: usable, next: prior || null };
  }
  const next = { since: reads > 0 ? prior.since : readAt, lastReadAt: readAt, reads: reads + 1 };
  return {
    confirmed: next.reads >= DUST_MIN_READS && readAt - next.since >= DUST_CONFIRM_MS,
    fresh: true,
    next,
  };
}

/**
 * Decide un tick de `range_exit_v1`.
 *
 * @param {object}  p
 * @param {number}  p.deltaQty          Delta del LP ahora (qty volatil equivalente).
 * @param {number}  p.actualQty         Short vigente de esta politica.
 * @param {number}  p.currentPrice
 * @param {number}  p.rangeLowerPrice
 * @param {number}  p.rangeUpperPrice
 * @param {object}  p.state             policyState persistido de la politica.
 * @param {number}  p.now
 * @param {boolean} p.forceRebalance    Forzado del orquestador (se respeta).
 * @param {number}  p.takerFeeRate      Tasa taker que fija el corrimiento del trigger.
 * @param {number}  p.feesReadAt        Hora de la lectura on-chain COMPLETA de la que
 *                                      sale `deltaQty`; null si fue parcial.
 * @param {string}  p.reentryRule       'balanced' | 'delta' | 'staged'.
 * @param {number}  p.balancedQty       Short equilibrado del rango (secante entre
 *                                      bordes). Lo usa SOLO la reentrada; sin un
 *                                      valor positivo cae al delta.
 * @returns {{decision,gate,targetQty,adjustQty,nextState,...}}
 */
function decideRangeExitV1({
  deltaQty,
  actualQty = 0,
  currentPrice,
  hedgePriceUsd = currentPrice,
  rangeLowerPrice,
  rangeUpperPrice,
  state = {},
  now = Date.now(),
  forceRebalance = false,
  takerFeeRate = ESTIMATED_TAKER_FEE_RATE,
  minOrderNotionalUsd = DEFAULT_MIN_ORDER_NOTIONAL_USD,
  balancedQty = null,
  feesReadAt = null,
  reentryRule = DEFAULT_REENTRY_RULE,
  stagedStepPct = STAGED_STEP_PCT,
} = {}) {
  const delta = Math.max(0, finite(deltaQty, 0));
  const balanced = finite(balancedQty, 0) > 0 ? finite(balancedQty) : null;
  const held = Math.max(0, finite(actualQty, 0));
  const price = finite(currentPrice, 0);
  const lower = finite(rangeLowerPrice, 0);
  const upper = finite(rangeUpperPrice, 0);

  let prior = state && typeof state === 'object' ? state : {};
  const key = rangeKey(lower, upper);

  const hold = (gate, nextState = prior, extra = {}) => ({
    policyVersion: RANGE_EXIT_V1,
    decision: 'hold',
    gate,
    targetQty: held,
    adjustQty: 0,
    errorQty: 0,
    minNotionalUsd: null,
    nextState,
    ...extra,
  });

  // `rule` dice con que regla se fijo el objetivo: 'delta' (salir, abrir,
  // re-centrar, forzado) o 'balanced' (reentrar). Se guarda para que un
  // reintento por orden incumplida recalcule con la MISMA regla.
  // `staged` es 'delta' con permiso para seguir acompanandolo: `stagedTarget`
  // trae el escalon ya acotado por el equilibrado.
  const rebalance = (gate, nextState, extra = {}, { rule = 'delta', stagedTarget = delta } = {}) => {
    const useBalanced = rule === 'balanced' && balanced != null;
    const useStaged = rule === 'staged' && balanced != null;
    const target = useBalanced ? balanced : useStaged ? stagedTarget : outsideDelta;
    return {
      policyVersion: RANGE_EXIT_V1,
      decision: 'rebalance',
      gate,
      targetQty: target,
      adjustQty: target - held,
      errorQty: target - held,
      minNotionalUsd: null,
      nextState: {
        ...nextState,
        lastRebalanceAt: now,
        lastSnapshotPrice: price,
        dustEvidence: null,
        // Lo que esta politica ORDENO. Es la referencia contra la que el tick
        // siguiente comprueba si la orden llego a ejecutarse.
        committedTargetQty: target,
        committedRule: useBalanced ? 'balanced' : useStaged ? 'staged' : 'delta',
        // Un cruce, un re-centrado o una reposicion dejan atras el recorte por
        // riesgo. Solo lo conserva el reintento de una orden incumplida.
        riskReduced: gate === 'commit_incomplete' ? (nextState.riskReduced || null) : null,
        // La racha sobrevive a la reposicion —es lo que la hace espaciarse— y
        // se olvida en cuanto el precio cruza un borde o cambia el rango.
        riskCutStreak: ['commit_incomplete', 'risk_restore', 'staged_step'].includes(gate)
          ? finite(nextState.riskCutStreak, 0)
          : 0,
      },
      ...extra,
    };
  };
  const reentry = REENTRY_RULES.includes(reentryRule) ? reentryRule : DEFAULT_REENTRY_RULE;

  // Sin rango utilizable no hay politica de borde que valga: se queda quieta en
  // vez de inventar un ancla. Es el unico caso en que devuelve `hold` sin
  // haber mirado el precio.
  if (!key || !(price > 0)) return hold('range_unavailable');

  const zone = resolveZone(price, lower, upper);
  const minNotional = Math.max(0, finite(minOrderNotionalUsd, DEFAULT_MIN_ORDER_NOTIONAL_USD));
  const outsideDelta = resolveOutsideTarget({
    targetQty: delta, heldQty: held, zone, hedgePriceUsd, minNotionalUsd: minNotional,
  });

  // --- Anclaje: apertura, o re-centrado del rango --------------------------
  // Cubre el 100% del delta y fija el ancla. La ausencia de `rangeKey` es la
  // apertura en frio y un `rangeKey` distinto es el re-centrado del LP; ambos
  // caen en la misma comparacion.
  //
  // NO se usa `held <= 0` como senal de apertura, aunque lo parezca: por
  // encima del borde superior el LP queda todo en estable, el delta es 0 y una
  // posicion en cero es el estado CORRECTO de esta politica. Confundirlos hacia
  // que, estando fuera del rango y correctamente plana, se re-anclara en cada
  // tick. Lo detecto el test `fuera del rango se queda quieta`.
  if (prior.rangeKey !== key) {
    return rebalance(
      prior.rangeKey && prior.rangeKey !== key ? 'range_rebased' : 'initial_full_hedge',
      { ...prior, rangeKey: key, zone, crossPendingZone: null, crossStartedAt: null },
    );
  }

  // Un forzado del orquestador manda sobre la maquina de estados, igual que en
  // las otras politicas.
  if (forceRebalance) {
    return rebalance('forced', { ...prior, rangeKey: key, zone, crossPendingZone: null, crossStartedAt: null });
  }

  const anchoredZone = prior.zone || zone;

  // --- Fuera del rango ya no queda nada que cubrir -------------------------
  // Cobrar las comisiones vacia el delta sin cruzar un borde ni re-anclar (es la
  // unica accion del LP que no abre tramo), y con el short igual a lo ordenado
  // no hay orden incumplida que revisar: el `hold` de abajo era para siempre.
  // Si lo ordenado ya era cero, esto es un cierre incumplido y va sin espera.
  const deltaReadable = deltaQty != null && Number.isFinite(Number(deltaQty));
  const nothingToHedge = zone !== 'inside' && zone === anchoredZone && deltaReadable
    && outsideDelta <= RESIDUAL_QTY && held > RESIDUAL_QTY
    && !(finite(prior.committedTargetQty, Infinity) <= RESIDUAL_QTY);
  if (nothingToHedge) {
    const evidence = collectDustEvidence(prior.dustEvidence, feesReadAt, now);
    const nextState = { ...prior, rangeKey: key, zone, crossPendingZone: null, crossStartedAt: null };
    if (!evidence.confirmed) {
      return hold(evidence.fresh ? 'outside_dust_confirming' : 'outside_dust_unverified', {
        ...nextState, dustEvidence: evidence.next,
      });
    }
    return rebalance('outside_dust_close', nextState);
  }
  if (prior.dustEvidence) prior = { ...prior, dustEvidence: null };

  // --- Dentro de la misma zona: no se toca nada ----------------------------
  // Este es el corazon de la politica y la razon por la que existe: entre dos
  // cruces no hay ni una sola orden.
  if (zone === anchoredZone) {
    // --- La orden anterior, ¿aterrizo? ------------------------------------
    //
    // El motor persiste el estado de esta maquina al DECIDIR, no al ejecutar
    // (`evaluate.js`: el estado se guarda antes del preflight y la ejecucion
    // puede abortarse despues). Y este `hold` es absorbente: si la zona ya
    // coincide, no se vuelve a mirar hasta el proximo cruce de borde. La suma
    // de las dos cosas dejaba el hedge varado con una sola orden bloqueada.
    //
    // Pasó de verdad, en pp24 (2026-09-15/18):
    //
    //   18:47  cae bajo el rango, ordena 0.12406 -> llena solo 0.08490
    //   18:55  reentra, ordena 0.11435 -> insufficient_margin
    //   ...    47 h dentro del rango, target 0.0516, short clavado en 0.08490
    //
    // La zona ya decia `inside`, asi que nunca reintento. Lo mismo estrandaba
    // un LP re-centrado: `range_rebased` movia el `rangeKey`, la orden se
    // bloqueaba, y el hedge se quedaba en cero para siempre.
    //
    // Se compara contra el target ORDENADO, no contra el delta: la politica
    // sigue sin perseguir el delta dentro del rango —esa divergencia es el
    // punto— pero deja de tolerar su propia orden sin cumplir.
    // La tolerancia es relativa al target, con un piso absoluto para que el
    // ruido de coma flotante no cuente como orden incumplida. Con `committed`
    // en 0 —por encima del borde superior— el piso es lo unico que queda, y
    // ahi cualquier residuo SI debe reintentarse: cerrar del todo es la unica
    // orden sub-minimo que Hyperliquid acepta.
    const committed = finite(prior.committedTargetQty);
    const commitGap = committed == null ? 0 : Math.abs(held - committed);
    const commitTolerance = Math.max(Math.abs(committed || 0) * COMMIT_TOLERANCE_PCT, RESIDUAL_QTY);
    if (committed != null && commitGap > commitTolerance) {
      // Reintentar lo que el exchange no puede aceptar es gritar sobre algo
      // irreparable: la orden se rechaza, no se mueve capital, la cobertura no
      // mejora, y cada intento gasta una alerta. pp24 arrastraba justo eso —
      // 0.00546 pedido contra 0.00280 vivo, $7 sobre un minimo de $11.
      //
      // La excepcion es cerrar del todo: Hyperliquid SI acepta un reduceOnly
      // sub-minimo cuando deja la posicion en cero, y es la unica via de sacar
      // un residuo. Sin esta rama, un resto de 1e-4 por encima del borde se
      // quedaria puesto para siempre.
      const canKeepRule = zone === 'inside' && balanced != null;
      const retryRule = canKeepRule && ['balanced', 'staged'].includes(prior.committedRule)
        ? prior.committedRule
        : 'delta';
      const retryTarget = retryRule === 'balanced' ? balanced : retryRule === 'staged' ? committed : outsideDelta;
      const isFullClose = retryTarget <= RESIDUAL_QTY && held > RESIDUAL_QTY;
      if (isFullClose || commitGap * hedgePriceUsd >= minNotional) {
        // Se reintenta con la regla que se ordeno, recalculada con los datos de
        // ahora: una reentrada equilibrada vuelve al equilibrado, no al delta.
        return rebalance('commit_incomplete', {
          ...prior,
          rangeKey: key,
          zone,
          crossPendingZone: null,
          crossStartedAt: null,
        }, {}, { rule: retryRule, stagedTarget: retryTarget });
      }
      // Hay una orden sin cumplir, pero no se puede enviar. Se nombra distinto
      // de `inside_range_hold` a proposito: por fuera se parecen, y confundir
      // "todo en orden" con "pendiente e inejecutable" es como se pierden estas
      // cosas de vista.
      return hold('commit_below_min_notional', prior, { commitGapUsd: commitGap * hedgePriceUsd });
    }
    // --- Recorte por riesgo pendiente de reponer ----------------------------
    //
    // La compuerta de riesgo encoge el short al delta cuando la liquidacion
    // queda cerca. Eso se respeta: aqui no se deshace. Pero tampoco es la
    // decision de esta politica, y tomarlo por tal dejaba el LP descubierto:
    // cerca del borde superior el delta es casi cero, el ancla lo adoptaba, y
    // `inside_range_hold` lo sostenia hasta el proximo cruce. pp40 paso asi del
    // 2026-12-19 al 25 (short 0.042 con un delta de hasta 0.31) y 9 h el 30.
    //
    // Se trata como una salida anticipada por arriba —que es hacia donde se
    // liquida un short—: se vuelve a cubrir con la regla de la reentrada cuando
    // el precio retrocede lo suficiente y se sostiene.
    //
    // El retroceso se mide en USD del volatil (`hedgePriceUsd`), no en el precio
    // del pool: con la estable en token0 (USDC/VVV) el del pool va al reves. Y
    // el margen se exige contra los DOS bordes por lo mismo, para no tener que
    // saber cual de ellos es el de "todo estable".
    const riskPriceUsd = finite(prior.riskReduced?.priceUsd, 0);
    if (zone === 'inside' && riskPriceUsd > 0) {
      const restoreTrigger = riskPriceUsd * (1 - resolveRiskRestoreOffsetPct(prior.riskCutStreak));
      const edgeOffset = resolveTriggerOffsetPct({ takerFeeRate });
      const clearOfEdges = price <= upper * (1 - edgeOffset) && price >= lower * (1 + edgeOffset);
      if (hedgePriceUsd > restoreTrigger || !clearOfEdges) {
        return hold('risk_reduced_hold', {
          ...prior, crossPendingZone: null, crossStartedAt: null,
          riskReduced: { ...prior.riskReduced, restoreStartedAt: null },
        }, { triggerPrice: restoreTrigger });
      }
      // `finite(null)` es 0: sin este filtro la confirmacion nacia cumplida.
      const restoreStartedAt = finite(prior.riskReduced.restoreStartedAt, 0) || null;
      if (restoreStartedAt == null || now - restoreStartedAt < CROSS_CONFIRM_MS) {
        return hold('risk_restore_confirming', {
          ...prior, crossPendingZone: null, crossStartedAt: null,
          riskReduced: { ...prior.riskReduced, restoreStartedAt: restoreStartedAt ?? now },
        }, { triggerPrice: restoreTrigger });
      }
      const restoreTarget = reentry === 'balanced' && balanced != null ? balanced : delta;
      // Reponer solo puede SUBIR el short. Si ya cubre lo que pediria la regla
      // no hay nada que reponer; si falta menos que el minimo de orden, se
      // espera a que la diferencia sea enviable en vez de darlo por cerrado.
      if (restoreTarget <= held) {
        return hold('inside_range_hold', { ...prior, riskReduced: null, committedRule: reentry === 'staged' ? 'staged' : 'delta' });
      }
      if ((restoreTarget - held) * hedgePriceUsd < minNotional) {
        return hold('risk_restore_below_min_notional', prior, { triggerPrice: restoreTrigger });
      }
      return rebalance('risk_restore', {
        ...prior, rangeKey: key, zone, crossPendingZone: null, crossStartedAt: null,
      }, { triggerPrice: restoreTrigger }, { rule: reentry });
    }

    // --- Escalones de la reentrada `staged` ---------------------------------
    // Solo hacia el equilibrado: por arriba el short sube con el delta y por
    // abajo baja con el. Nunca retrocede dentro del rango, que es lo que lo
    // distingue de perseguir el delta, y al alcanzar el equilibrado no queda
    // escalon posible.
    if (zone === 'inside' && prior.committedRule === 'staged' && balanced != null) {
      const stagedTarget = held < balanced
        ? Math.max(held, Math.min(delta, balanced))
        : Math.min(held, Math.max(delta, balanced));
      const step = Math.abs(stagedTarget - held);
      const reachesBalanced = Math.abs(stagedTarget - balanced) <= RESIDUAL_QTY;
      if ((step >= balanced * stagedStepPct || (reachesBalanced && step > balanced * COMMIT_TOLERANCE_PCT))
        && step * hedgePriceUsd >= minNotional) {
        return rebalance('staged_step', {
          ...prior, rangeKey: key, zone, crossPendingZone: null, crossStartedAt: null,
        }, {}, { rule: 'staged', stagedTarget });
      }
    }

    // Si habia un cruce a medio confirmar y el precio volvio, se descarta.
    if (prior.crossPendingZone) {
      return hold('cross_aborted', { ...prior, crossPendingZone: null, crossStartedAt: null });
    }
    return hold(zone === 'inside' ? 'inside_range_hold' : 'outside_range_hold');
  }

  // --- Cambio de zona: histeresis + confirmacion temporal ------------------
  // El borde que se esta cruzando y hacia donde. El offset se aplica SIEMPRE
  // en el sentido que hace mas dificil el cruce, tanto al salir como al
  // reentrar: esa asimetria es la que evita el ping-pong en el borde.
  let boundaryPrice;
  let triggerPrice;
  let crossed;

  if (anchoredZone === 'inside') {
    // Saliendo: hay que superar el borde MAS un margen.
    boundaryPrice = zone === 'above' ? upper : lower;
    const offsetPct = resolveTriggerOffsetPct({ takerFeeRate });
    triggerPrice = zone === 'above'
      ? boundaryPrice * (1 + offsetPct)
      : boundaryPrice * (1 - offsetPct);
    crossed = zone === 'above' ? price >= triggerPrice : price <= triggerPrice;
  } else {
    // Reentrando: hay que meterse DENTRO del rango pasando el borde menos un
    // margen, no basta con tocarlo por fuera.
    boundaryPrice = anchoredZone === 'above' ? upper : lower;
    const offsetPct = resolveTriggerOffsetPct({ takerFeeRate });
    triggerPrice = anchoredZone === 'above'
      ? boundaryPrice * (1 - offsetPct)
      : boundaryPrice * (1 + offsetPct);
    crossed = anchoredZone === 'above' ? price <= triggerPrice : price >= triggerPrice;
  }

  if (!crossed) {
    return hold('trigger_offset_not_reached', { ...prior, crossPendingZone: null, crossStartedAt: null }, { triggerPrice });
  }

  // Confirmacion temporal: el precio tiene que SOSTENERSE del otro lado.
  const pending = prior.crossPendingZone === zone ? finite(prior.crossStartedAt) : null;
  if (pending == null) {
    return hold('cross_confirming', { ...prior, crossPendingZone: zone, crossStartedAt: now }, { triggerPrice });
  }
  if (now - pending < CROSS_CONFIRM_MS) {
    return hold('cross_confirming', prior, { triggerPrice });
  }

  // Al salir, el delta (por abajo el LP es todo volatil, por arriba cero). Al
  // reentrar manda `reentryRule`; por defecto el short equilibrado, porque se va
  // a congelar en todo el rango y el delta del borde (~100% o ~0%) seria el
  // peor punto para congelarlo.
  return rebalance(
    anchoredZone === 'inside' ? 'range_exit' : 'range_reentry',
    { ...prior, rangeKey: key, zone, crossPendingZone: null, crossStartedAt: null },
    { triggerPrice },
    { rule: anchoredZone === 'inside' ? 'delta' : reentry },
  );
}

module.exports = {
  RANGE_EXIT_V1,
  CROSS_CONFIRM_MS,
  MIN_TRIGGER_OFFSET_PCT,
  MAX_TRIGGER_OFFSET_PCT,
  COST_COVERAGE_MULTIPLE,
  COMMIT_TOLERANCE_PCT,
  DUST_TARGET_FRACTION,
  DUST_CONFIRM_MS,
  DUST_MIN_READS,
  RISK_RESTORE_OFFSET_PCT,
  resolveRiskRestoreOffsetPct,
  markRiskReduction,
  REENTRY_RULES,
  DEFAULT_REENTRY_RULE,
  STAGED_STEP_PCT,
  rangeKey,
  resolveZone,
  resolveTriggerOffsetPct,
  decideRangeExitV1,
};
