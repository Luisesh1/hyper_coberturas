/**
 * Alta de una cartera: qué se admite y qué tramos se ponen en la cola.
 *
 * Un tramo por activo, como las combinaciones de un barrido: comparten cola, turno y un
 * solo hueco del ejecutor (nextRun no deja dos de un mismo experimento a la vez). Cada
 * tramo corre con tamaño fijo de referencia (modo usd), para que sus operaciones no
 * dependan del patrimonio; el combinado lo escala (portfolio.js).
 */
const { resolveRunConfig } = require('./run-config');
const { ValidationError } = require('../../errors/app-error');

const PORTFOLIO_ASSETS = { min: 2, max: 12 };
// Una posición por activo a la vez: no hay más abiertas que activos.
const MAX_TRADES_LIMIT = PORTFOLIO_ASSETS.max;
const PORTFOLIO_FIELDS = ['assets', 'accountUsd', 'maxOpenTrades', 'maxRiskTrades'];

/**
 * Los problemas de la configuración de una cartera: [{ field, message }], en español.
 * `candles`: velas de cada activo en el periodo pedido; `maxCandles`: las de un experimento.
 */
function portfolioProblems(config, { candles, maxCandles }) {
  const problems = [];
  const fail = (field, message) => problems.push({ field, message });
  const { assets } = config;
  if (!Array.isArray(assets)) {
    fail('assets', `indica de ${PORTFOLIO_ASSETS.min} a ${PORTFOLIO_ASSETS.max} activos`);
    return problems;
  }
  if (config.asset != null) fail('asset', 'en una cartera los activos van en assets');
  if (assets.length < PORTFOLIO_ASSETS.min || assets.length > PORTFOLIO_ASSETS.max) {
    fail('assets', `una cartera lleva de ${PORTFOLIO_ASSETS.min} a ${PORTFOLIO_ASSETS.max} activos y esta tiene ${assets.length}`);
  }
  const repeated = assets.find((asset, index) => assets.indexOf(asset) !== index);
  if (repeated) fail('assets', `${repeated} está repetido`);
  if (config.marginMode != null && config.marginMode !== 'cross') fail('marginMode', 'una cartera es una sola cuenta cross: solo admite cross');
  const isUsd = (config.sizingMode ?? 'usd') === 'usd';
  if (isUsd && config.accountUsd == null) fail('accountUsd', 'con valor fijo por entrada, indica el capital inicial de la cuenta');
  if (!isUsd && config.accountUsd != null) fail('accountUsd', 'solo vale con valor fijo por entrada (sizingMode usd): en % el capital es sizeUsd');
  if (config.maxOpenTrades != null && config.maxRiskTrades != null && config.maxRiskTrades > config.maxOpenTrades) {
    fail('maxRiskTrades', 'no puede ser mayor que maxOpenTrades');
  }
  const total = candles * assets.length;
  if (assets.length && total > maxCandles) {
    const fits = Math.floor(maxCandles / candles);
    const perAsset = Math.floor(maxCandles / assets.length);
    const room = fits >= PORTFOLIO_ASSETS.min ? `con este periodo caben ${fits} activos, o` : 'acorta el periodo:';
    fail('from', `la cartera suma ${total} velas (${assets.length} activos × ${candles}) y el máximo es ${maxCandles}: ${room} cada activo admite ${perAsset} velas`);
  }
  return problems;
}

/** Lo que va en la cola: la configuración ya resuelta de la cartera y un tramo por activo. */
function planPortfolio({ runConfig, version, ownParams, repeat = false }) {
  const { assets, accountUsd, maxOpenTrades, maxRiskTrades, ...base } = runConfig;
  // Con los valores por defecto y lo que digan los parámetros (useFullEquity, costes).
  const { asset: _asset, ...resolved } = resolveRunConfig({ ...base, asset: assets[0] }, version, ownParams);
  const isUsd = resolved.sizingMode === 'usd';
  const reference = isUsd ? resolved.sizeUsd : (resolved.sizeUsd * resolved.pctEquity) / 100;
  const legs = assets.map((asset) => resolveRunConfig({
    ...base, asset, sizingMode: 'usd', sizeUsd: reference, pctEquity: null,
  }, version, ownParams));
  const config = {
    assets,
    ...resolved,
    marginMode: 'cross',
    ...(isUsd && { accountUsd }),
    maxOpenTrades: maxOpenTrades ?? null,
    maxRiskTrades: maxRiskTrades ?? null,
    ...(repeat && { repeat }),
  };
  if (!isUsd && accountUsd != null) {
    // Lo pidió en valor fijo, pero la versión lo cambia: entra siempre con todo (como en una prueba suelta).
    throw new ValidationError((base.sizingMode ?? 'usd') === 'usd'
      ? 'config.accountUsd: esta versión tiene useFullEquity, así que cada entrada usa el 100 % del valor realizado y el capital es sizeUsd. Quita accountUsd o desactiva useFullEquity en los parámetros'
      : 'config.accountUsd solo vale con valor fijo por entrada');
  }
  return {
    config,
    runs: legs.map((leg) => ({ params: ownParams, from: base.from, to: base.to, config: { ...leg, ...(repeat && { repeat }) } })),
  };
}

module.exports = {
  MAX_TRADES_LIMIT, PORTFOLIO_ASSETS, PORTFOLIO_FIELDS, planPortfolio, portfolioProblems,
};
