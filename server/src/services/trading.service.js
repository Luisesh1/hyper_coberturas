/**
 * trading.service.js
 *
 * Logica de negocio para operaciones de trading:
 * abrir posiciones apalancadas, cerrar posiciones, consultar estado.
 *
 * Ahora es una clase que recibe instancias de HyperliquidService y TelegramService
 * para soportar múltiples usuarios con configuraciones independientes.
 */

const config = require('../config');
const { placePositionProtection } = require('./protection.service');
const balanceCacheService = require('./balance-cache.service');
const { formatPrice, formatSize } = require('../utils/format');
const { formatSteps } = require('../utils/size-steps');
const { computeExtractableSlotSurplusUsd } = require('../utils/isolated-margin');
const logger = require('./logger.service');
const leverageMutex = require('./leverage.mutex');
const { deriveCloid } = require('../utils/cloid');
const { HYPERLIQUID_MIN_ORDER_USD } = require('../utils/hyperliquid-limits');

// Slippage para ordenes de mercado: margen minimo para garantizar ejecucion inmediata
const MARKET_ORDER_SLIPPAGE = config.trading.marketOrderSlippage;

function resolveOrderSlippage(maxSlippageBps) {
  const policyLimit = Number(maxSlippageBps) / 10_000;
  return Number.isFinite(policyLimit) && policyLimit > 0
    ? Math.min(MARKET_ORDER_SLIPPAGE, policyLimit)
    : MARKET_ORDER_SLIPPAGE;
}


/** 'sl' o 'tp' según el `orderType` de frontendOpenOrders ("Stop Market", "Take Profit Limit"...). */
function triggerKind(orderType) {
  if (/^stop/i.test(orderType || '')) return 'sl';
  if (/^take profit/i.test(orderType || '')) return 'tp';
  return null;
}

/** Número finito, o null: no deja que null o '' pasen por cero. */
function strictNumber(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

class TradingService {
  /**
   * @param {number} userId
   * @param {{ id: number, alias: string, address: string, label: string, shortAddress: string }} account
   * @param {import('./hyperliquid.service')} hlService
   * @param {import('./telegram.service')} tgService
   */
  constructor(userId, account, hlService, tgService) {
    this.userId = userId;
    this.account = account;
    this.hl = hlService;
    this.tg = tgService;
  }

  _estimateClosedPnl({ entryPrice, closePrice, size, isLong }) {
    const entry = parseFloat(entryPrice);
    const close = parseFloat(closePrice);
    const normalizedSize = parseFloat(size);
    if (!Number.isFinite(entry) || !Number.isFinite(close) || !Number.isFinite(normalizedSize)) {
      return null;
    }
    const diff = (close - entry) * normalizedSize;
    return isLong ? diff : -diff;
  }

  /**
   * Si falla antes de enviar la orden, el error lleva `orderNotSent`; si el
   * exchange la rechazó, `exchangeRejected`. Sin ninguna, pudo llenarse, y
   * `orderMidPrice` es el mid con el que se calculó su precio límite.
   */
  async openPosition(params) {
    const progress = { orderSent: false };
    try {
      return await this._openPosition(params, progress);
    } catch (err) {
      if (!progress.orderSent) err.orderNotSent = true;
      else err.orderMidPrice = progress.midPrice;
      throw err;
    }
  }

  async _openPosition({ asset, side, size, leverage, marginMode, limitPrice, maxSlippageBps, cloid = null, exactSteps = false }, progress) {
    const assetName = asset.toUpperCase();
    const isBuy = side === 'long';
    const lev = leverage || config.trading.defaultLeverage;
    if (!Number.isFinite(Number(lev)) || Number(lev) < 1 || Number(lev) > 100) {
      throw new Error(`leverage inválido: ${lev}`);
    }
    const isCross = (marginMode || config.trading.marginMode) === 'cross';

    const [assetMeta, mids, accountState] = await Promise.all([
      this.hl.getAssetMeta(assetName),
      this.hl.getAllMids(),
      this.hl.getClearinghouseState(),
    ]);
    const { index: assetIndex, szDecimals } = assetMeta;

    const midPrice = parseFloat(mids[assetName]);
    if (!midPrice) throw new Error(`Precio no disponible para ${assetName}`);

    const notionalValue = parseFloat(size) * midPrice;
    const requiredMarginValue = notionalValue / lev;
    const withdrawable = parseFloat(accountState.withdrawable || 0);
    const accountValue = parseFloat(accountState.marginSummary?.accountValue || accountState.crossMarginSummary?.accountValue || 0);

    // En isolated margin, el margen ya bloqueado en la posición existente
    // puede absorber un incremento del mismo lado sin necesitar margen
    // fresco (posiciones sobre-colateralizadas). Solo exigimos `extraNeeded`
    // del withdrawable cuando el nuevo notional total supera lo que el
    // marginUsed actual ya cubre.
    const positionEntry = (accountState.assetPositions || []).find(
      (p) => String(p.position?.coin || '').toUpperCase() === assetName
    );
    const existingMarginUsd = Number(positionEntry?.position?.marginUsed || 0);
    const existingSzi = parseFloat(positionEntry?.position?.szi || 0);
    const hasExistingPosition = Number.isFinite(existingSzi) && existingSzi !== 0;
    const existingIsLong = existingSzi > 0;
    const sameSide = isBuy ? existingSzi > 0 : existingSzi < 0;
    let marginShortfall;
    if (!isCross && sameSide && existingMarginUsd > 0) {
      // HL exige que el margen del INCREMENTO (no del total) provenga de
      // `withdrawable` al añadir size a una posición isolated existente.
      // El excedente del slot isolated no se auto-usa para nueva size,
      // aunque el total ya esté sobre-colateralizado. Lo que sí se puede
      // hacer antes del `placeOrder` es extraer el excedente del slot de
      // vuelta a cross (updateIsolatedMargin con ntli negativo). Por eso
      // aquí sumamos `availableForIncrement = withdrawable + slotSurplus`.
      const slotSurplusExtractable = computeExtractableSlotSurplusUsd(positionEntry, {
        leverage: lev,
        price: midPrice,
      });
      const availableForIncrement = withdrawable + slotSurplusExtractable;
      const incrementMargin = requiredMarginValue; // = size*price/lev para el increment
      marginShortfall = incrementMargin > availableForIncrement ? incrementMargin : 0;
    } else {
      marginShortfall = requiredMarginValue > withdrawable ? requiredMarginValue : 0;
    }
    if (marginShortfall > 0) {
      throw new Error(
        `Margen insuficiente: necesitas $${marginShortfall.toFixed(2)}, disponible $${withdrawable.toFixed(2)}`
      );
    }
    // Segundo guardrail: contra el accountValue total (no solo withdrawable)
    // para detectar casos degenerados donde el cálculo previo produzca 0
    // pero la cuenta está realmente bajo agua.
    if (accountValue > 0 && requiredMarginValue > accountValue * 1.01) {
      throw new Error(
        `Margen requerido ($${requiredMarginValue.toFixed(2)}) excede el valor de la cuenta ($${accountValue.toFixed(2)})`
      );
    }

    // Si hay posición abierta del LADO OPUESTO y se intenta cambiar margin mode
    // (isolated ↔ cross), HL acepta el cambio pero puede liquidar al instante por
    // falta de colateral en el nuevo modo. Bloqueamos explícitamente.
    if (hasExistingPosition && !sameSide) {
      const currentIsCross = Boolean(positionEntry?.position?.leverage?.type === 'cross');
      if (currentIsCross !== isCross) {
        throw new Error(
          `Hay una posición ${existingIsLong ? 'LONG' : 'SHORT'} abierta en ${assetName} en modo ` +
          `${currentIsCross ? 'cross' : 'isolated'}. Cámbialo solo tras cerrar la posición.`
        );
      }
    }

    const mutexKey = leverageMutex.leverageKey({ accountId: this.account?.id, assetIndex });
    return leverageMutex.runExclusive(mutexKey, async () => {
      await this.hl.updateLeverage(assetIndex, isCross, lev);

      let orderPrice;
      if (limitPrice) {
        orderPrice = formatPrice(limitPrice);
      } else {
        const slippage = resolveOrderSlippage(maxSlippageBps);
        orderPrice = isBuy
          ? formatPrice(midPrice * (1 + slippage))
          : formatPrice(midPrice * (1 - slippage));
      }

      progress.orderSent = true;
      progress.midPrice = midPrice;
      const result = await this.hl.placeOrder({
        assetIndex,
        isBuy,
        size: exactSteps ? formatSteps(size, szDecimals) : formatSize(size, szDecimals),
        price: orderPrice,
        reduceOnly: false,
        tif: limitPrice ? 'Gtc' : 'Ioc',
        cloid,
      });

      const fillPrice = result.avgPx || parseFloat(orderPrice);
      const filledQty = result.filledSz;

      const openResult = {
        success: true,
        action: 'open',
        account: this.account,
        asset: assetName,
        side,
        size,
        leverage: lev,
        marginMode: isCross ? 'cross' : 'isolated',
        orderPrice,
        fillPrice,
        filledQty,
        result,
      };
      this.tg.notifyTradeOpen(openResult);
      await balanceCacheService.refreshSnapshot(this.userId, this.account.id).catch((err) => logger.warn('balance cache refresh failed', { userId: this.userId, accountId: this.account.id, error: err.message }));
      return openResult;
    });
  }

  /**
   * `side`: si se indica y la posición es del otro lado, no envía nada.
   * `exactSteps`: la cantidad ya está en pasos del activo (bots `parity`); sin él, formatSize.
   */
  async closePosition({ asset, side = null, size, maxSlippageBps, cloid = null, exactSteps = false }) {
    const assetName = asset.toUpperCase();

    const state = await this.hl.getClearinghouseState();
    const positions = state.assetPositions || [];

    const positionEntry = positions.find(
      (p) => p.position?.coin?.toUpperCase() === assetName
    );

    if (!positionEntry || !positionEntry.position) {
      throw new Error(`No existe posicion abierta en ${assetName}`);
    }

    const position = positionEntry.position;
    const szi = parseFloat(position.szi);
    const isLong = szi > 0;
    const entryPrice = parseFloat(position.entryPx);

    if (szi === 0) throw new Error(`La posicion en ${assetName} es cero`);
    if (side && isLong !== (side === 'long')) {
      throw new Error(`La posicion en ${assetName} ya no es ${side === 'long' ? 'LONG' : 'SHORT'}, es ${isLong ? 'LONG' : 'SHORT'}: no se cierra`);
    }

    const closeSize = size ? Math.min(Math.abs(size), Math.abs(szi)) : Math.abs(szi);

    const [{ index: assetIndex, szDecimals }, mids] = await Promise.all([
      this.hl.getAssetMeta(assetName),
      this.hl.getAllMids(),
    ]);

    const midPrice = parseFloat(mids[assetName]);
    if (!midPrice) throw new Error(`Precio no disponible para ${assetName}`);

    const wireSize = exactSteps ? formatSteps(closeSize, szDecimals) : formatSize(closeSize, szDecimals);
    const slippage = resolveOrderSlippage(maxSlippageBps);
    const closePrice = isLong
      ? formatPrice(midPrice * (1 - slippage))
      : formatPrice(midPrice * (1 + slippage));

    let result = await this.hl.placeOrder({
      assetIndex,
      isBuy: !isLong,
      size: wireSize,
      price: closePrice,
      reduceOnly: true,
      tif: 'Ioc',
      cloid,
    });

    // Si el IOC no rellenó (book delgado), reintentamos con slippage ampliado
    // antes de rendirnos. Sin este fallback, un mercado momentáneamente ilíquido
    // deja la posición abierta y expuesta hasta que el usuario repita el cierre.
    if (result.filledSz != null && result.filledSz === 0) {
      // El retry nunca puede ampliar la protección de la política. Si ya se
      // agotó el precio IOC permitido, el segundo intento es idempotente y
      // falla de forma explícita en lugar de cruzar un límite de slippage.
      const WIDER_SLIPPAGE = slippage;
      const aggressivePrice = isLong
        ? formatPrice(midPrice * (1 - WIDER_SLIPPAGE))
        : formatPrice(midPrice * (1 + WIDER_SLIPPAGE));
      logger.warn('close_ioc_retry_wider_slippage', { asset: assetName, initialPrice: closePrice, retryPrice: aggressivePrice });
      result = await this.hl.placeOrder({
        assetIndex,
        isBuy: !isLong,
        size: wireSize,
        price: aggressivePrice,
        reduceOnly: true,
        tif: 'Ioc',
        cloid: deriveCloid(cloid, 'wider-slippage'),
      });
    }

    if (result.filledSz != null && result.filledSz === 0) {
      throw new Error(`IOC close para ${assetName} no produjo fill (book demasiado delgado; reintentar manualmente con orden límite)`);
    }

    const actualClosedSize = result.filledSz != null ? result.filledSz : closeSize;
    const actualClosePrice = result.avgPx || parseFloat(closePrice);
    // Detectar fill parcial: tolerancia 1% para absorber truncados de szDecimals.
    const partial = result.filledSz != null
      && (actualClosedSize + 1e-9) < closeSize * 0.99;

    const closeResult = {
      success: true,
      action: 'close',
      account: this.account,
      asset: assetName,
      closedSide: isLong ? 'long' : 'short',
      closedSize: actualClosedSize,
      requestedSize: closeSize,
      positionSize: Math.abs(szi), // lo que había antes de cerrar
      partial,
      openPrice: Number.isFinite(entryPrice) ? entryPrice : null,
      closePrice: actualClosePrice,
      filledQty: actualClosedSize,
      pnl: this._estimateClosedPnl({
        entryPrice,
        closePrice: actualClosePrice,
        size: actualClosedSize,
        isLong,
      }),
      result,
    };
    this.tg.notifyTradeClose(closeResult);
    await balanceCacheService.refreshSnapshot(this.userId, this.account.id).catch((err) => logger.warn('balance cache refresh failed', { userId: this.userId, accountId: this.account.id, error: err.message }));
    return closeResult;
  }

  async getAccountState({ force = false } = {}) {
    const state = await balanceCacheService.getSnapshot(this.userId, this.account.id, { force });
    return {
      account: this.account,
      accountValue: state.accountValue,
      totalMarginUsed: state.totalMarginUsed,
      totalNtlPos: state.totalNtlPos,
      withdrawable: state.withdrawable,
      positions: state.positions,
      lastUpdatedAt: state.lastUpdatedAt,
    };
  }

  async getOpenOrders({ force = false } = {}) {
    const state = await balanceCacheService.getSnapshot(this.userId, this.account.id, { force });
    return {
      account: this.account,
      orders: state.openOrders,
      lastUpdatedAt: state.lastUpdatedAt,
    };
  }

  /**
   * SL/TP ya puestos en el exchange para una posición. Lee directo (el snapshot
   * cacheado convierte un fallo de lectura en "sin órdenes") y lanza si no puede
   * leerlos o interpretarlos: sin esa certeza no se debe colocar otro.
   * @returns {Promise<Array<{kind:'sl'|'tp', oid:number, triggerPx:number, size:number, coversPosition:boolean, timestamp:number}>>}
   */
  async getProtectionOrders({ asset, side }) {
    const orders = await this.hl.getFrontendOpenOrders();
    if (!Array.isArray(orders)) throw new Error('Respuesta inválida al leer las órdenes abiertas');
    const closingSide = side === 'long' ? 'A' : 'B';
    const protection = [];
    for (const order of orders) {
      if (typeof order?.coin !== 'string') throw new Error('Orden abierta sin activo: no se puede interpretar');
      if (order.coin.toUpperCase() !== asset.toUpperCase()) continue;
      const unknown = (field) => new Error(`Orden abierta de ${order.coin} no reconocida (${field})`);
      if (!['A', 'B'].includes(order.side)) throw unknown('side');
      if (typeof order.isTrigger !== 'boolean') throw unknown('isTrigger');
      if (typeof order.reduceOnly !== 'boolean') throw unknown('reduceOnly');
      const size = strictNumber(order.sz);
      const timestamp = strictNumber(order.timestamp);
      if (size == null) throw unknown('sz');
      if (timestamp == null) throw unknown('timestamp');
      // Una orden límite corriente del usuario no protege ni estorba.
      if (!order.isTrigger) continue;
      const triggerPx = strictNumber(order.triggerPx);
      if (!(triggerPx > 0)) throw unknown('triggerPx');
      // Los TP/SL "de posición" llegan con sz 0 y cubren todo lo que haya.
      const coversPosition = size === 0 && order.isPositionTpsl === true;
      if (size < 0 || (size === 0 && !coversPosition)) throw unknown('sz');
      if (!order.reduceOnly || order.side !== closingSide) continue;
      const kind = triggerKind(order.orderType);
      if (!kind) throw unknown('orderType');
      protection.push({ kind, oid: Number(order.oid), triggerPx, size, coversPosition, timestamp });
    }
    return protection;
  }

  async getMidPrice({ asset }) {
    const mids = await this.hl.getAllMids();
    const price = strictNumber(mids?.[asset.toUpperCase()]);
    if (!(price > 0)) throw new Error(`Precio no disponible para ${asset}`);
    return price;
  }

  /** Precio mark del activo, el que usa Hyperliquid para disparar los SL/TP. */
  async getMarkPrice({ asset }) {
    const data = await this.hl.getMetaAndAssetCtxs();
    const [meta, ctxs] = Array.isArray(data) ? data : [];
    const index = (meta?.universe || []).findIndex((item) => item.name?.toUpperCase() === asset.toUpperCase());
    const price = strictNumber(ctxs?.[index]?.markPx);
    if (!(price > 0)) throw new Error(`Precio mark no disponible para ${asset}`);
    return price;
  }

  /** `result.slOid` y `result.tpOid`: el `oid` de cada orden. `slCloid`/`tpCloid`: el identificador que ponerles. */
  async setSLTP({ asset, side, size, slPrice, tpPrice, slCloid = null, tpCloid = null, exactSteps = false }) {
    const result = await placePositionProtection({
      exactSteps,
      hl: this.hl,
      asset,
      side,
      size,
      slPrice,
      tpPrice,
      slCloid,
      tpCloid,
    });
    await balanceCacheService.refreshSnapshot(this.userId, this.account.id).catch((err) => logger.warn('balance cache refresh failed', { userId: this.userId, accountId: this.account.id, error: err.message }));
    return {
      account: this.account,
      result,
    };
  }

  /** Límites de las órdenes del activo: { szDecimals, minOrderUsd }. */
  async getMarketLimits({ asset }) {
    const { szDecimals } = await this.hl.getAssetMeta(asset.toUpperCase());
    return { szDecimals, minOrderUsd: HYPERLIQUID_MIN_ORDER_USD };
  }

  /**
   * Qué fue de una orden, por el `cloid` que se le puso:
   *   { status: 'unknown' }  Hyperliquid no la conoce: no llegó
   *   { status: 'open' | 'filled' | 'triggered' | 'canceled' | 'rejected', oid, filledQty, remaining }
   * Lanza si no puede leerlo o no entiende la respuesta: sin certeza no se reintenta.
   * SIN VERIFICAR en testnet: que `sz` sea lo que quedó sin ejecutar y `origSz` lo pedido.
   */
  async getOrderStatus({ cloid }) {
    const response = await this.hl.getOrderStatus(cloid);
    if (response?.status === 'unknownOid') return { status: 'unknown' };
    const entry = response?.status === 'order' ? response.order : null;
    const order = entry?.order;
    const requested = strictNumber(order?.origSz);
    const remaining = strictNumber(order?.sz);
    if (typeof entry?.status !== 'string' || requested == null || remaining == null) {
      throw new Error('Respuesta inválida al consultar la orden');
    }
    let status = null;
    if (['open', 'filled', 'triggered'].includes(entry.status)) status = entry.status;
    else if (/rejected$/i.test(entry.status)) status = 'rejected';
    else if (/canceled$/i.test(entry.status)) status = 'canceled';
    if (!status) throw new Error(`Estado de orden no reconocido: ${entry.status}`);
    const filledQty = status === 'filled' ? requested : Math.max(0, requested - remaining);
    return { status, oid: Number(order.oid) || null, filledQty, remaining: status === 'filled' ? 0 : remaining };
  }

  async cancelOrder(asset, orderId) {
    const assetIndex = await this.hl.getAssetIndex(asset);
    const result = await this.hl.cancelOrder(assetIndex, orderId);
    await balanceCacheService.refreshSnapshot(this.userId, this.account.id).catch((err) => logger.warn('balance cache refresh failed', { userId: this.userId, accountId: this.account.id, error: err.message }));
    return { success: true, account: this.account, result };
  }
}

module.exports = TradingService;
