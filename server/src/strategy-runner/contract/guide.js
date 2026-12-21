/**
 * Guía del contrato `v2` y sus plantillas. Es la única fuente: la lee el editor del
 * Laboratorio (GET /api/strategy-guide) y la devolverá la herramienta MCP
 * `get_strategy_guide`. Está escrita para personas y para agentes, en español
 * llano. Si cambia el contrato (params.js, intents.js, runtime-v2.js), cambia esto.
 *
 * Las plantillas guardan en `ctx.state` lo que necesitan entre velas: un bot carga
 * la estrategia de nuevo en cada vela y perdería cualquier variable del módulo.
 */
const { ENGINE_VERSION } = require('../engine-version');
const { DEFAULT_WARMUP, MAX_EXTRA_SERIES, MAX_PLOTS, MAX_WARMUP, TIMEFRAMES } = require('./params');
const { MAX_INTENTS, MAX_REASON_LENGTH } = require('./intents');
const { MAX_STATE_BYTES } = require('./runtime-v2');

/** Congela un objeto y todo lo que contiene. */
function deepFreeze(value) {
  if (value && typeof value === 'object') Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
}

const MA_CROSS_SOURCE = `// Cruce de medias: entra cuando la media rápida cruza la lenta
// y da la vuelta con el cruce contrario.
module.exports.data = { warmup: 300 };

module.exports.params = {
  mediaRapida: { type: 'integer', default: 9, min: 2, max: 100, step: 1 },
  mediaLenta: { type: 'integer', default: 21, min: 3, max: 250, step: 1 },
  stopPct: { type: 'number', default: 2, min: 0.2, max: 10, step: 0.1 },
  objetivoR: { type: 'number', default: 2, min: 0.5, max: 10, step: 0.5 },
  lados: { type: 'choice', default: 'ambos', options: ['ambos', 'solo largos', 'solo cortos'] },
};

module.exports.plots = {
  rapida: { pane: 'price', color: '#2f80ed' },
  lenta: { pane: 'price', color: '#f2994a' },
};

module.exports.onBar = function onBar(ctx) {
  const p = ctx.params;
  const velas = ctx.candles(300);
  const rapida = ctx.indicators.ema(velas, { period: p.mediaRapida });
  const lenta = ctx.indicators.ema(velas, { period: p.mediaLenta });
  const [rapidaAntes, rapidaAhora] = rapida.slice(-2);
  const [lentaAntes, lentaAhora] = lenta.slice(-2);
  ctx.plot('rapida', rapidaAhora);
  ctx.plot('lenta', lentaAhora);
  if (p.mediaRapida >= p.mediaLenta) return []; // la rápida debe ser más corta
  if ([rapidaAntes, rapidaAhora, lentaAntes, lentaAhora].some((valor) => valor == null)) return [];

  const sube = rapidaAntes <= lentaAntes && rapidaAhora > lentaAhora;
  const baja = rapidaAntes >= lentaAntes && rapidaAhora < lentaAhora;
  const lado = sube ? 'long' : baja ? 'short' : null;
  if (!lado) return [];

  const posicion = ctx.position;
  const permitido = p.lados === 'ambos' || (lado === 'long' ? p.lados === 'solo largos' : p.lados === 'solo cortos');
  if (!permitido) {
    // Sin ese lado, el cruce contrario solo cierra.
    return posicion ? [{ kind: 'close', reason: 'cruce contrario' }] : [];
  }

  const precio = ctx.bar.close;
  const riesgo = precio * (p.stopPct / 100);
  const stop = lado === 'long' ? precio - riesgo : precio + riesgo;
  const takeProfit = lado === 'long' ? precio + (riesgo * p.objetivoR) : precio - (riesgo * p.objetivoR);
  if (!posicion) return [{ kind: 'open', side: lado, stop, takeProfit, reason: 'cruce de medias' }];
  if (posicion.side === lado) return [];
  // reverse cierra la posición y abre la contraria; luego se ponen sus niveles.
  return [
    { kind: 'reverse', side: lado, reason: 'cruce contrario' },
    { kind: 'protect', stop, takeProfit, reason: 'niveles de la nueva entrada' },
  ];
};
`;

const BREAKOUT_PARTIAL_SOURCE = `// Ruptura con salida parcial: entra cuando el cierre supera el máximo
// (o pierde el mínimo) de las últimas velas. Al ganar lo pedido cierra una
// parte y lleva el stop a la entrada (break-even).
module.exports.data = { warmup: 300 };

module.exports.params = {
  canal: { type: 'integer', default: 24, min: 5, max: 200, step: 1 },
  stopPct: { type: 'number', default: 1.5, min: 0.2, max: 10, step: 0.1 },
  parcialPct: { type: 'number', default: 1.5, min: 0.2, max: 20, step: 0.1 },
  fraccionParcial: { type: 'number', default: 0.5, min: 0.1, max: 0.9, step: 0.1 },
  objetivoPct: { type: 'number', default: 4, min: 0.5, max: 30, step: 0.5 },
  maxVelas: { type: 'integer', default: 72, min: 1, max: 1000, step: 1 },
  breakEven: { type: 'boolean', default: true },
};

module.exports.plots = {
  techo: { pane: 'price', color: '#27ae60' },
  suelo: { pane: 'price', color: '#eb5757' },
};

module.exports.onBar = function onBar(ctx) {
  const p = ctx.params;
  const velas = ctx.candles(p.canal + 1);
  const precio = ctx.bar.close;
  const posicion = ctx.position;
  if (velas.length < p.canal + 1) return [];
  const anteriores = velas.slice(0, -1); // sin la vela de ahora
  const techo = Math.max(...anteriores.map((vela) => vela.high));
  const suelo = Math.min(...anteriores.map((vela) => vela.low));
  ctx.plot('techo', techo);
  ctx.plot('suelo', suelo);

  if (!posicion) {
    // ctx.state dura entre velas; una variable del módulo se perdería en real.
    ctx.state.parcialHecha = false;
    const lado = precio > techo ? 'long' : precio < suelo ? 'short' : null;
    if (!lado) return [];
    const distancia = precio * (p.stopPct / 100);
    const objetivo = precio * (p.objetivoPct / 100);
    return [{
      kind: 'open',
      side: lado,
      stop: lado === 'long' ? precio - distancia : precio + distancia,
      takeProfit: lado === 'long' ? precio + objetivo : precio - objetivo,
      reason: 'ruptura',
    }];
  }

  if (ctx.barsSinceEntry >= p.maxVelas) return [{ kind: 'close', reason: 'demasiado tiempo dentro' }];
  const ganancia = posicion.side === 'long' ? (precio / posicion.entryPrice) - 1 : 1 - (precio / posicion.entryPrice);
  if (!ctx.state.parcialHecha && ganancia * 100 >= p.parcialPct) {
    ctx.state.parcialHecha = true;
    const intenciones = [{ kind: 'close', fraction: p.fraccionParcial, reason: 'parcial' }];
    if (p.breakEven) intenciones.push({ kind: 'protect', stop: posicion.entryPrice, reason: 'break_even' });
    return intenciones;
  }
  return [];
};
`;

const TWO_TIMEFRAMES_SOURCE = `// Dos temporalidades: la tendencia la marca la media de las velas de 4 h y
// la entrada, el cruce del precio con una media de la temporalidad de la
// estrategia (más corta que 4 h, por ejemplo 1 h). Solo opera a favor.
module.exports.data = { warmup: 300, extra: [{ timeframe: '4h' }] };

module.exports.params = {
  tendencia: { type: 'integer', default: 50, min: 5, max: 250, step: 1 },
  entrada: { type: 'integer', default: 20, min: 2, max: 200, step: 1 },
  stopPct: { type: 'number', default: 2, min: 0.2, max: 10, step: 0.1 },
  objetivoR: { type: 'number', default: 2, min: 0.5, max: 10, step: 0.5 },
  salirSiCambia: { type: 'boolean', default: true },
};

module.exports.plots = {
  tendencia4h: { pane: 'price', color: '#9b51e0' },
  media: { pane: 'price', color: '#2f80ed' },
};

module.exports.onBar = function onBar(ctx) {
  const p = ctx.params;
  // Solo llegan velas de 4 h ya cerradas: nunca la que está en curso.
  const velas4h = ctx.candles(300, { timeframe: '4h' });
  const tendencia = ctx.indicators.ema(velas4h, { period: p.tendencia }).at(-1);
  const velas = ctx.candles(300);
  const [mediaAntes, mediaAhora] = ctx.indicators.ema(velas, { period: p.entrada }).slice(-2);
  ctx.plot('tendencia4h', tendencia);
  ctx.plot('media', mediaAhora);
  if (tendencia == null || mediaAntes == null || mediaAhora == null || velas.length < 2) return [];

  const ultimo4h = velas4h.at(-1).close;
  const aFavor = ultimo4h > tendencia ? 'long' : ultimo4h < tendencia ? 'short' : null;
  const posicion = ctx.position;
  if (posicion) {
    const cambio = aFavor !== posicion.side;
    return p.salirSiCambia && cambio ? [{ kind: 'close', reason: 'cambió la tendencia de 4 h' }] : [];
  }

  const [antes, ahora] = velas.slice(-2).map((vela) => vela.close);
  const cruzaArriba = antes <= mediaAntes && ahora > mediaAhora;
  const cruzaAbajo = antes >= mediaAntes && ahora < mediaAhora;
  const lado = aFavor === 'long' && cruzaArriba ? 'long' : aFavor === 'short' && cruzaAbajo ? 'short' : null;
  if (!lado) return [];
  const riesgo = ahora * (p.stopPct / 100);
  return [{
    kind: 'open',
    side: lado,
    stop: lado === 'long' ? ahora - riesgo : ahora + riesgo,
    takeProfit: lado === 'long' ? ahora + (riesgo * p.objetivoR) : ahora - (riesgo * p.objetivoR),
    reason: 'a favor de la tendencia de 4 h',
  }];
};
`;

/**
 * `defaultParams` vacío: cada parámetro empieza en el `default` que declara el
 * código. Lo que se cambie en el formulario se guarda ahí.
 */
const GUIDE_TEMPLATES = Object.freeze([
  {
    key: 'ma_cross',
    name: 'Cruce de medias',
    description: 'Entra cuando la media rápida cruza la lenta y da la vuelta con el cruce contrario. Pone stop y objetivo en cada entrada.',
    timeframe: '1h',
    defaultParams: {},
    scriptSource: MA_CROSS_SOURCE,
  },
  {
    key: 'breakout_partial',
    name: 'Ruptura con salida parcial',
    description: 'Entra al romper el máximo o el mínimo de las últimas velas. Al ganar lo pedido cierra una parte y lleva el stop a la entrada.',
    timeframe: '1h',
    defaultParams: {},
    scriptSource: BREAKOUT_PARTIAL_SOURCE,
  },
  {
    key: 'two_timeframes',
    name: 'Dos temporalidades',
    description: 'La tendencia la marcan las velas de 4 h y la entrada, la temporalidad de la estrategia. Solo opera a favor de la tendencia.',
    timeframe: '1h',
    defaultParams: {},
    scriptSource: TWO_TIMEFRAMES_SOURCE,
  },
].map((template) => Object.freeze({ ...template, defaultParams: Object.freeze({}) })));

/**
 * Lo que hace el intérprete (reducer.js) con las intenciones, regla a regla. Cada
 * una lleva un ejemplo y su resultado: strategy-guide.test.js los ejecuta contra el
 * intérprete de verdad, así que el texto no puede quedarse viejo sin que falle.
 * Con `reduction`, el resultado es la orden de un close con fraction (planReduction).
 */
const RULES_MARKET = Object.freeze({
  price: 100, equity: 1_000, sizingMode: 'usd', sizeUsd: 100, szDecimals: 4, minOrderUsd: 10,
});
const LONG = { side: 'long', qty: 1 };
const closeIntent = { kind: 'close', reason: 'x' };

const GUIDE_RULES = deepFreeze([
  {
    id: 'en-orden',
    text: 'Las intenciones se aplican en orden y cada una parte de lo que dejó la anterior. Una rechazada no cambia nada, salvo un reverse cuya apertura no vale (ver abajo), y las demás de la vela se aplican.',
    example: { position: LONG, intents: [{ kind: 'open', side: 'long', reason: 'otra' }, { kind: 'close', fraction: 0.5, reason: 'parcial' }] },
    outcome: { actions: [{ type: 'reduce', fraction: 0.5 }], rejected: ['same_side'] },
  },
  {
    id: 'maximo',
    text: `Una vela admite ${MAX_INTENTS} intenciones. Con más no se aplica ninguna.`,
    example: { position: LONG, intents: Array.from({ length: MAX_INTENTS + 1 }, () => closeIntent) },
    outcome: { actions: [], rejected: ['too_many_intents'] },
  },
  {
    id: 'lado-contrario',
    text: 'Con una posición abierta, un open del lado contrario se rechaza: para dar la vuelta usa reverse.',
    example: { position: LONG, intents: [{ kind: 'open', side: 'short', reason: 'giro' }] },
    outcome: { actions: [], rejected: ['opposite_side'] },
  },
  {
    id: 'reverse',
    text: 'reverse cierra la posición y abre la contraria en la misma vela.',
    example: { position: LONG, intents: [{ kind: 'reverse', side: 'short', reason: 'giro' }] },
    outcome: { actions: [{ type: 'close', side: 'long' }, { type: 'open', side: 'short' }], rejected: [] },
  },
  {
    id: 'reverse-apertura-mala',
    text: 'Si la apertura de un reverse no vale (sin reason, con un campo que no tiene, como stop o takeProfit, o con un tamaño bajo el mínimo), cierra la posición y no abre la contraria: se queda sin posición.',
    example: { position: LONG, intents: [{ kind: 'reverse', side: 'short' }] },
    outcome: { actions: [{ type: 'close', side: 'long' }], rejected: ['invalid_reason'] },
  },
  {
    id: 'reverse-sin-niveles',
    text: 'reverse no lleva stop ni takeProfit: con ellos cierra y no abre. Ponlos con un protect detrás, en la misma vela.',
    example: { position: LONG, intents: [{ kind: 'reverse', side: 'short', stop: 105, reason: 'giro' }] },
    outcome: { actions: [{ type: 'close', side: 'long' }], rejected: ['unknown_field'] },
  },
  {
    id: 'reverse-y-protect',
    text: 'Un reverse seguido de un protect deja la posición nueva con los niveles del protect.',
    example: {
      position: LONG,
      intents: [{ kind: 'reverse', side: 'short', reason: 'giro' }, { kind: 'protect', stop: 105, takeProfit: 90, reason: 'niveles' }],
    },
    outcome: {
      actions: [{ type: 'close', side: 'long' }, { type: 'open', side: 'short' }, { type: 'set_protection', side: 'short', stop: { price: 105 }, takeProfit: { price: 90 } }],
      rejected: [],
    },
  },
  {
    id: 'reverse-tamano-minimo',
    text: 'Un reverse con un tamaño por debajo de la orden mínima también cierra y no abre.',
    example: { position: LONG, intents: [{ kind: 'reverse', side: 'short', size: { usd: 5 }, reason: 'giro' }] },
    outcome: { actions: [{ type: 'close', side: 'long' }], rejected: ['size_below_minimum'] },
  },
  {
    id: 'open-sin-reason',
    text: 'Un open sin reason no abre.',
    example: { intents: [{ kind: 'open', side: 'long' }] },
    outcome: { actions: [], rejected: ['invalid_reason'] },
  },
  {
    id: 'cerrar-sin-reason',
    text: 'close y protect sin reason se aplican igual, con el motivo «sin_motivo»: un motivo mal escrito no impide salir ni proteger.',
    example: { position: LONG, intents: [{ kind: 'close' }] },
    outcome: { actions: [{ type: 'close', reason: 'sin_motivo' }], rejected: [] },
  },
  {
    id: 'sin-posicion',
    text: 'close y protect sin posición abierta se rechazan.',
    example: { intents: [closeIntent] },
    outcome: { actions: [], rejected: ['no_position'] },
  },
  {
    id: 'stop-al-abrir',
    text: 'En un open, un stop del lado equivocado (en un largo, en el precio o por encima; en un corto, en el precio o por debajo) impide abrir.',
    example: { intents: [{ kind: 'open', side: 'long', stop: 100, reason: 'entra' }] },
    outcome: { actions: [], rejected: ['stop_wrong_side'] },
  },
  {
    id: 'objetivo-al-abrir',
    text: 'En un open, un takeProfit del lado equivocado se descarta y se abre sin él.',
    example: { intents: [{ kind: 'open', side: 'long', stop: 95, takeProfit: 95, reason: 'entra' }] },
    outcome: { actions: [{ type: 'open', stop: { price: 95 }, takeProfit: null }], rejected: ['take_profit_wrong_side'] },
  },
  {
    id: 'protect-por-nivel',
    text: 'En un protect cada nivel va por su cuenta: el del lado equivocado se descarta y el otro se aplica.',
    example: { position: LONG, intents: [{ kind: 'protect', stop: 105, takeProfit: 110, reason: 'mueve' }] },
    outcome: { actions: [{ type: 'set_protection', stop: null, takeProfit: { price: 110 } }], rejected: ['stop_wrong_side'] },
  },
  {
    id: 'niveles-por-defecto',
    text: 'Si un open no trae stop o takeProfit, ese nivel lo pone el porcentaje de la prueba o del bot, si lo tiene. El que trae la intención manda.',
    example: { sizing: { stopLossPct: 2, takeProfitPct: 4 }, intents: [{ kind: 'open', side: 'long', stop: 97, reason: 'entra' }] },
    outcome: { actions: [{ type: 'open', stop: { price: 97 }, takeProfit: { pct: 4 } }], rejected: [] },
  },
  {
    id: 'tamano-por-defecto',
    text: 'Sin size, el tamaño lo pone la prueba o el bot.',
    example: { intents: [{ kind: 'open', side: 'long', reason: 'entra' }] },
    outcome: { actions: [{ type: 'open', size: { usd: 100 } }], rejected: [] },
  },
  {
    id: 'tamano-minimo',
    text: 'Un tamaño por debajo de la orden mínima del mercado no abre.',
    example: { intents: [{ kind: 'open', side: 'long', size: { usd: 5 }, reason: 'entra' }] },
    outcome: { actions: [], rejected: ['size_below_minimum'] },
  },
  {
    id: 'campos',
    text: 'Una intención con campos que no existen para su tipo no se aplica (por ejemplo, stop en un close), salvo en un reverse: ese cierra igual (ver arriba).',
    example: { position: LONG, intents: [{ kind: 'close', stop: 90, reason: 'sale' }] },
    outcome: { actions: [], rejected: ['unknown_field'] },
  },
  {
    id: 'parcial',
    text: 'Un close con fraction cierra esa parte de lo que quede abierto.',
    reduction: { qty: 1, fraction: 0.5 },
    outcome: { order: 'reduce' },
  },
  {
    id: 'parcial-pequena',
    text: 'Una salida parcial cuya parte no llega a la orden mínima no se envía, y la posición sigue entera.',
    reduction: { qty: 0.15, fraction: 0.2 },
    outcome: { order: 'skip' },
  },
  {
    id: 'parcial-resto-pequeno',
    text: 'Si lo que quedaría abierto tras una salida parcial no llega a la orden mínima, se cierra todo.',
    reduction: { qty: 0.15, fraction: 0.5 },
    outcome: { order: 'close' },
  },
]);

const SECTIONS = [
  {
    id: 'que-es',
    title: 'Qué es una estrategia',
    paragraphs: [
      'Una estrategia es un módulo de JavaScript que exporta onBar(ctx). El motor la llama al cerrar cada vela y ella devuelve una lista de intenciones: abrir, cerrar, invertir o mover el stop y el objetivo.',
      'El mismo intérprete convierte esas intenciones en órdenes en la prueba con histórico, en la sombra y en real. Solo cambia quién las ejecuta. Por eso lo que ves en una prueba es lo que hará el bot, si la estrategia sigue las reglas de «Igual en la prueba y en real».',
      `Cada resultado guarda la versión del motor con la que se hizo: ahora es ${ENGINE_VERSION}.`,
    ],
  },
  {
    id: 'declarar',
    title: 'Lo que declara el módulo',
    paragraphs: [
      `data: cuántas velas mira (warmup, de 1 a ${MAX_WARMUP}; si no lo dices, ${DEFAULT_WARMUP}) y qué series extra necesita (data.extra, hasta ${MAX_EXTRA_SERIES}). Cada serie extra es { timeframe } o { asset, timeframe }. Temporalidades: ${TIMEFRAMES.join(', ')}.`,
      'params: los parámetros que se pueden cambiar sin tocar el código. Cada uno lleva type (number, integer, boolean o choice) y default. Los números admiten min, max y step; choice lleva options. step solo orienta los barridos: ni el motor ni el formulario lo exigen. Con esto se dibuja el formulario del editor y se arman los barridos.',
      `plots: las líneas que dibuja en la gráfica, hasta ${MAX_PLOTS}. Cada una lleva pane ('price' sobre el precio, 'separate' debajo) y, si quieres, color como #1a2b3c.`,
      'Todo lo declarado debe ser un valor fijo: no puede depender de los parámetros ni de las velas.',
    ],
    example: `module.exports.data = { warmup: 300, extra: [{ timeframe: '4h' }] };
module.exports.params = {
  periodo: { type: 'integer', default: 20, min: 2, max: 200, step: 1 },
  soloLargos: { type: 'boolean', default: false },
};
module.exports.plots = { media: { pane: 'price', color: '#2f80ed' } };`,
  },
  {
    id: 'ctx',
    title: 'Lo que recibe: ctx',
    paragraphs: [
      'ctx.bar: la vela que acaba de cerrar, con time, closeTime, open, high, low, close y volume, y trades (el número de operaciones) cuando la fuente lo da.',
      'ctx.candles(n, serie): las últimas n velas cerradas, de la más antigua a la más nueva, nunca más que warmup. Sin serie, las de la estrategia; con { timeframe } o { asset, timeframe }, las de data.extra. De una temporalidad mayor solo llegan velas ya cerradas.',
      'ctx.indicators: sma, ema, wma, rsi, macd, atr, adx, bollinger, keltner, stoch, vwap, sqzmom y last. Se llaman con las velas y sus opciones, por ejemplo ctx.indicators.ema(velas, { period: 20 }), y devuelven una lista con un valor por vela (null mientras no hay bastantes). ctx.indicators.custom(slug, velas, opciones) usa un indicador tuyo.',
      'ctx.position: null sin posición, o { side, qty, entryPrice, entryTime, stop, takeProfit }. ctx.barsSinceEntry: velas desde la entrada, o null.',
      'ctx.equity: el capital en ese momento, con lo abierto valorado al cierre. ctx.params: los valores de los parámetros.',
      `ctx.state: un objeto JSON que se guarda entre velas y en real sobrevive a un reinicio. Máximo ${MAX_STATE_BYTES / 1024} KB y 8 niveles; solo números, textos, booleanos, null, listas y objetos simples.`,
      'ctx.plot(nombre, valor): pone el valor de una línea declarada en plots. Con null o sin valor, la línea tiene un hueco.',
    ],
  },
  {
    id: 'intenciones',
    title: 'Lo que devuelve: intenciones',
    paragraphs: [
      "{ kind: 'open', side: 'long' | 'short', size?, stop?, takeProfit?, reason }: abre si no hay posición.",
      "{ kind: 'close', fraction?, reason }: cierra todo, o la parte fraction (mayor que 0 y hasta 1) de lo que quede abierto.",
      "{ kind: 'reverse', side, size?, reason }: cierra la posición y abre la contraria. Si hay posición del otro lado, usa reverse y no open. No lleva stop ni takeProfit: ponlos con un protect en la misma vela, detrás del reverse.",
      "{ kind: 'protect', stop?, takeProfit?, reason }: mueve el stop, el objetivo o los dos de la posición abierta. Así se hace un break-even o un stop que sigue al precio.",
      'size es { usd: 500 } o { equityPct: 20 } (del 0 al 100 % del capital). Lo que pidas tiene como tope el tamaño configurado del bot o de la prueba: si pides más, se abre con ese. stop y takeProfit son precios, no porcentajes.',
      `reason es un texto corto (de 1 a ${MAX_REASON_LENGTH} caracteres) que explica la decisión: sale en la lista de operaciones. open y reverse lo necesitan.`,
      `Una vela admite ${MAX_INTENTS} intenciones como máximo; con más no se aplica ninguna. Devuelve [] para no hacer nada. Lo que pasa en cada caso está en «Cómo se aplican».`,
    ],
    example: `return [
  { kind: 'close', fraction: 0.5, reason: 'parcial' },
  { kind: 'protect', stop: ctx.position.entryPrice, reason: 'break_even' },
];`,
  },
  {
    id: 'paridad',
    title: 'Igual en la prueba y en real',
    paragraphs: [
      'Un bot carga la estrategia de nuevo en cada vela. Una variable fuera de onBar (let contador = 0 arriba del todo) vale en la prueba pero se pierde en real. Lo que deba durar entre velas va en ctx.state.',
      `Mira solo las últimas velas con ctx.candles(n). Un bot en real carga como máximo ${MAX_WARMUP} velas; por eso warmup no pasa de ${MAX_WARMUP}, y con él el bot tiene las mismas velas que la prueba. No cuentes velas desde el principio de la serie; para saber cuánto llevas dentro usa ctx.barsSinceEntry.`,
      'No uses la hora del reloj ni números al azar: la prueba y el bot no darían lo mismo. Para la hora, usa ctx.bar.time o ctx.bar.closeTime.',
      'La estrategia nunca ve velas futuras, tampoco en las series extra. No sabe cuántas velas quedan ni cómo acabará la prueba.',
      'Las pruebas cuentan comisión, deslizamiento y funding. Si falta el funding, el resultado lo dice y no sirve como evidencia para pasar a real.',
    ],
  },
  {
    id: 'reglas',
    title: 'Cómo se aplican',
    paragraphs: GUIDE_RULES.map(({ text }) => text),
  },
  {
    id: 'estado-grande',
    title: 'Lo que para la estrategia',
    paragraphs: [
      `Un ctx.state de más de ${MAX_STATE_BYTES / 1024} KB o con valores que no son JSON, un plot de una línea no declarada o un error en el código paran la prueba con el motivo. En real, el bot lo reintenta y, si sigue fallando, se pausa y avisa.`,
    ],
  },
  {
    id: 'plantillas',
    title: 'Plantillas para empezar',
    paragraphs: [
      'Cruce de medias: entra con el cruce de dos medias y da la vuelta con el contrario. Muestra choice, reverse y protect.',
      'Ruptura con salida parcial: entra al romper un canal, cierra una parte al ganar y lleva el stop a la entrada. Muestra ctx.state, close con fraction y protect.',
      'Dos temporalidades: la tendencia de 4 h decide el lado y la temporalidad de la estrategia, el momento. Muestra data.extra.',
    ],
  },
  {
    id: 'antiguo',
    title: 'Estrategias anteriores',
    paragraphs: [
      'Las estrategias que exportan evaluate(ctx) y devuelven signal.long(), signal.close() y parecidos siguen funcionando con un adaptador. Para una estrategia nueva, usa onBar(ctx).',
    ],
  },
];

/** Copia nueva en cada llamada: quien la reciba puede cambiarla sin tocar la siguiente. */
function getStrategyGuide() {
  return structuredClone({
    contract: 'v2',
    engineVersion: ENGINE_VERSION,
    sections: SECTIONS,
    rules: GUIDE_RULES,
    templates: GUIDE_TEMPLATES,
  });
}

// La herramienta MCP `get_strategy_guide` responde con guideToText (mcp/guide.js). La
// guía estructurada no va también: con las plantillas dos veces rozaría el tope de 64 KB.

/** La guía como texto plano, con el código de cada plantilla: para un agente. */
function guideToText(guide = getStrategyGuide()) {
  const lines = [`Guía de estrategias (contrato ${guide.contract}, motor ${guide.engineVersion})`, ''];
  for (const section of guide.sections) {
    lines.push(`## ${section.title}`, '', ...section.paragraphs.flatMap((text) => [text, '']));
    if (section.example) lines.push('```js', section.example, '```', '');
  }
  lines.push('## Ejemplos de «Cómo se aplican»', '', 'Con precio 100, tamaño de 100 USD y orden mínima de 10 USD.', '');
  for (const rule of guide.rules) {
    const shown = rule.reduction
      ? `close con fraction ${rule.reduction.fraction} sobre ${rule.reduction.qty} unidades → orden: ${rule.outcome.order}`
      : `${JSON.stringify(rule.example)} → ${JSON.stringify(rule.outcome)}`;
    lines.push(`- ${rule.text}`, `  ${shown}`);
  }
  lines.push('');
  for (const template of guide.templates) {
    lines.push(`## Plantilla: ${template.name} (${template.key}, ${template.timeframe})`, '', template.description, '', '```js', template.scriptSource.trimEnd(), '```', '');
  }
  return lines.join('\n');
}

module.exports = {
  GUIDE_RULES, GUIDE_TEMPLATES, RULES_MARKET, getStrategyGuide, guideToText,
};
