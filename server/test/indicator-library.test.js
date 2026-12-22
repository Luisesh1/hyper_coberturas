// Golden tests del catálogo de indicadores. Cada serie es pequeña y el valor
// esperado se calculó a mano (el cálculo va en el comentario de cada caso).
const test = require('node:test');
const assert = require('node:assert/strict');

const lib = require('../src/services/indicator-library');

const N = null;
const candle = (h, l, c, v = 1) => ({ high: h, low: l, close: c, volume: v });

test('sma: media simple con ventana completa y null antes', () => {
  assert.deepEqual(lib.sma([1, 2, 3, 4, 5, 6], { period: 3 }), [N, N, 2, 3, 4, 5]);
});

test('sma: lee la fuente indicada de las velas y acepta alias c/close', () => {
  const candles = [{ open: 1, close: 10 }, { open: 3, close: 20 }, { open: 5, c: 30 }];
  assert.deepEqual(lib.sma(candles, { period: 2, source: 'open' }), [N, 2, 4]);
  assert.deepEqual(lib.sma(candles, { period: 2 }), [N, 15, 25]);
});

test('sma: entrada que no es array devuelve []', () => {
  assert.deepEqual(lib.sma(undefined, { period: 2 }), []);
});

test('ema: semilla = SMA del primer tramo; después multiplicador 2/(n+1)', () => {
  // period 3 -> k = 0.5; semilla idx2 = 2; idx3 = (4-2)*.5+2 = 3; idx4 = 4; idx5 = 5
  assert.deepEqual(lib.ema([1, 2, 3, 4, 5, 6], { period: 3 }), [N, N, 2, 3, 4, 5]);
});

test('wma: pesos lineales 1..n sobre la ventana', () => {
  // idx2 = (1*1+2*2+3*3)/6 = 14/6 ; idx3 = (2+6+12)/6 = 20/6 ; ...
  assert.deepEqual(
    lib.wma([1, 2, 3, 4, 5, 6], { period: 3 }),
    [N, N, 2.33333333, 3.33333333, 4.33333333, 5.33333333],
  );
});

test('rsi: Wilder, period 2', () => {
  // deltas +1 -1 +2 -1. idx2: gain .5 loss .5 -> 50.
  // idx3: gain (.5+2)/2=1.25 loss (.5+0)/2=.25 -> rs 5 -> 100-100/6
  // idx4: gain .625 loss .625 -> 50
  assert.deepEqual(lib.rsi([10, 11, 10, 12, 11], { period: 2 }), [N, N, 50, 83.33333333, 50]);
});

test('rsi: sin pérdidas el RSI es 100 (rs fijado a 100 en el código)', () => {
  // rs = 100 -> 100 - 100/101
  assert.deepEqual(lib.rsi([1, 2, 3, 4], { period: 2 }), [N, N, 99.00990099, 99.00990099]);
});

test('rsi: serie vacía devuelve []', () => {
  assert.deepEqual(lib.rsi([], { period: 2 }), []);
});

test('macd: serie lineal da línea MACD constante (ema rápida - ema lenta)', () => {
  // ema2(x)=x-0.5, ema3(x)=x-1 -> macd = 0.5 desde idx2
  const out = lib.macd([1, 2, 3, 4, 5, 6], { fastPeriod: 2, slowPeriod: 3, signalPeriod: 2 });
  assert.deepEqual(out.map((p) => p.macd), [N, N, 0.5, 0.5, 0.5, 0.5]);
});

test('macd: la señal arranca desde 0 porque la EMA no se siembra con la línea MACD', () => {
  // Comportamiento actual: ema() solo siembra en idx period-1; con la línea MACD
  // empezando en idx2, la señal parte de previous=null (0): idx2 = .5*2/3 = .3333,
  // idx3 = (.5-.3333)*2/3+.3333 = .4444
  const out = lib.macd([1, 2, 3, 4, 5, 6], { fastPeriod: 2, slowPeriod: 3, signalPeriod: 2 });
  assert.deepEqual(out.map((p) => p.signal), [N, N, 0.33333333, 0.44444444, 0.48148148, 0.49382716]);
  assert.deepEqual(out.map((p) => p.histogram), [N, N, 0.16666667, 0.05555556, 0.01851852, 0.00617284]);
});

// IMPORTANTE: el test anterior fija el comportamiento ACTUAL (con bug). Hay que borrarlo
// en el mismo cambio que corrija macd, y quitar el `todo` del test siguiente.
test('macd: la señal debería sembrarse con la SMA de los primeros valores MACD', { todo: 'bug: señal sesgada hacia 0 al inicio' }, () => {
  const out = lib.macd([1, 2, 3, 4, 5, 6], { fastPeriod: 2, slowPeriod: 3, signalPeriod: 2 });
  // semilla correcta: SMA(.5,.5) = .5 en idx3 y null antes
  assert.deepEqual(out.map((p) => p.signal), [N, N, N, 0.5, 0.5, 0.5]);
});

test('atr: rango verdadero y suavizado de Wilder', () => {
  const c = [candle(10, 8, 9), candle(11, 9, 10), candle(12, 10, 11), candle(11, 9, 10), candle(13, 10, 12)];
  // TR = [2,2,2,2,3]; period 3: idx2 = 2; idx3 = (2*2+2)/3 = 2; idx4 = (2*2+3)/3 = 7/3
  assert.deepEqual(lib.atr(c, { period: 3 }), [N, N, 2, 2, 2.33333333]);
});

test('atr: el hueco entre cierre previo y máximo cuenta como rango', () => {
  const c = [candle(10, 9, 10), candle(15, 14, 15), candle(16, 15, 16)];
  // TR idx1 = max(1, |15-10|=5, |14-10|=4) = 5; idx2 = max(1, 1, 0) = 1; period 2: idx1 = (1+5)/2 = 3; idx2 = (3+1)/2 = 2
  assert.deepEqual(lib.atr(c, { period: 2 }), [N, 3, 2]);
});

test('atr: acepta claves cortas h/l/c y entrada que no es array', () => {
  assert.deepEqual(lib.atr([{ h: 5, l: 3, c: 4 }, { h: 6, l: 4, c: 5 }], { period: 2 }), [N, 2]);
  assert.deepEqual(lib.atr(null, { period: 2 }), []);
});

test('stoch: %K bruto sobre ventana, suavizado y %D con SMA', () => {
  const c = [candle(10, 8, 9), candle(11, 9, 10), candle(12, 10, 11), candle(11, 9, 10), candle(13, 10, 12)];
  // kLength 3: idx2 hh12 ll8 c11 -> 75; idx3 hh12 ll9 c10 -> 33.3333; idx4 hh13 ll9 c12 -> 75
  const out = lib.stoch(c, { kLength: 3, dLength: 2, smooth: 1 });
  assert.deepEqual(out.k, [N, N, 75, 33.33333333, 75]);
  assert.deepEqual(out.d, [N, N, N, 54.16666667, 54.16666667]);
});

test('stoch: suavizado de %K con smooth 2', () => {
  const c = [candle(10, 8, 9), candle(11, 9, 10), candle(12, 10, 11), candle(11, 9, 10), candle(13, 10, 12)];
  const out = lib.stoch(c, { kLength: 3, dLength: 2, smooth: 2 });
  assert.deepEqual(out.k, [N, N, N, 54.16666667, 54.16666667]);
  assert.deepEqual(out.d, [N, N, N, N, 54.16666667]);
});

test('stoch: rango cero devuelve 50', () => {
  const flat = [candle(5, 5, 5), candle(5, 5, 5), candle(5, 5, 5)];
  assert.deepEqual(lib.stoch(flat, { kLength: 2, dLength: 1, smooth: 1 }).k, [N, 50, 50]);
});

const UP = [
  candle(10, 8, 9), candle(11, 9, 10), candle(12, 10, 11),
  candle(13, 11, 12), candle(14, 12, 13), candle(15, 13, 14),
];

test('adx: tendencia alcista pura da +DI 50, -DI 0 y ADX 100', () => {
  // cada vela: plusDM 1, minusDM 0, TR 2 -> period 2: smTR 4, smPlus 2 -> +DI 50, DX 100
  const out = lib.adx(UP, { period: 2 });
  assert.deepEqual(out.pdi, [N, N, 50, 50, 50, 50]);
  assert.deepEqual(out.mdi, [N, N, 0, 0, 0, 0]);
  assert.deepEqual(out.adx, [N, N, N, 100, 100, 100]);
});

test('adx: tras un giro bajista suaviza +DI/-DI y el ADX', () => {
  const c = [...UP, candle(14, 11, 12), candle(13, 10, 11)];
  const out = lib.adx(c, { period: 2 });
  // idx6: plusDM 0, minusDM 2, TR 3 -> smTR 5, smPlus 1, smMinus 2 -> +DI 20, -DI 40, DX 33.33; ADX (100+33.33)/2
  // idx7: minusDM 1, TR 3 -> smTR 5.5, smPlus .5, smMinus 2 -> +DI 9.0909, -DI 36.3636, DX 60; ADX (66.67+60)/2
  assert.deepEqual(out.pdi.slice(5), [50, 20, 9.09090909]);
  assert.deepEqual(out.mdi.slice(5), [0, 40, 36.36363636]);
  assert.deepEqual(out.adx.slice(5), [100, 66.66666667, 63.33333333]);
});

test('adx: sin datos suficientes todo es null', () => {
  const out = lib.adx(UP.slice(0, 2), { period: 2 });
  assert.deepEqual(out, { adx: [N, N], pdi: [N, N], mdi: [N, N] });
});

test('bollinger: media, desviación poblacional y bandas', () => {
  // ventana [1,2,3]: media 2, var 2/3, sd .81649658
  const out = lib.bollinger([1, 2, 3, 4], { period: 3, multiplier: 2 });
  assert.deepEqual(out[0], { middle: N, upper: N, lower: N, stdDev: N });
  assert.deepEqual(out[2], { middle: 2, upper: 3.63299316, lower: 0.36700684, stdDev: 0.81649658 });
  assert.deepEqual(out[3], { middle: 3, upper: 4.63299316, lower: 1.36700684, stdDev: 0.81649658 });
});

test('keltner: EMA central con bandas de multiplier * ATR', () => {
  const c = [candle(10, 8, 9), candle(11, 9, 10), candle(12, 10, 11), candle(11, 9, 10), candle(13, 10, 12)];
  // ema2: idx1 9.5, idx2 10.5, idx3 10.16666667, idx4 11.38888889; atr2: idx1 2, idx2 2, idx3 2, idx4 2.5
  const out = lib.keltner(c, { length: 2, atrLength: 2, multiplier: 2 });
  assert.deepEqual(out[0], { upper: N, middle: N, lower: N });
  assert.deepEqual(out[1], { upper: 13.5, middle: 9.5, lower: 5.5 });
  assert.deepEqual(out[4], { upper: 16.38888889, middle: 11.38888889, lower: 6.38888889 });
});

test('vwap: acumulado desde el inicio con precio típico (h+l+c)/3', () => {
  // típico 10 (vol 1) y 12 (vol 3): (10 + 36)/4 = 11.5
  const out = lib.vwap([candle(12, 8, 10, 1), candle(15, 9, 12, 3)]);
  assert.deepEqual(out, [10, 11.5]);
});

test('vwap: null mientras el volumen acumulado sea 0', () => {
  assert.deepEqual(lib.vwap([candle(12, 8, 10, 0), candle(15, 9, 12, 2)]), [N, 12]);
});

test('last: último elemento o null', () => {
  assert.equal(lib.last([1, 2, 3]), 3);
  assert.equal(lib.last([]), null);
  assert.equal(lib.last(undefined), null);
});

test('BUILTIN_INDICATORS expone todos los indicadores del catálogo', () => {
  assert.deepEqual(
    Object.keys(lib.BUILTIN_INDICATORS).sort(),
    ['adx', 'atr', 'bollinger', 'ema', 'keltner', 'last', 'macd', 'rsi', 'sma', 'sqzmom', 'stoch', 'vwap', 'wma'],
  );
});

test('sqzmom: precios planos no disparan el squeeze y el momentum es 0', () => {
  // precios constantes: stdev 0, rango 0 -> lowBB == lowKC y upBB == upKC -> ni on ni off
  const flat = Array.from({ length: 5 }, () => candle(10, 10, 10));
  const out = lib.sqzmom(flat, { length: 3, lengthKC: 3, normalBandLength: 2 });
  assert.deepEqual(out.sqzState, [N, N, 'noSqz', 'noSqz', 'noSqz']);
  // el momentum es la regresión de delta sobre lengthKC valores de delta, que a su vez
  // empiezan en idx lengthKC-1: primer valor en idx 4
  assert.deepEqual(out.momentum, [N, N, N, N, 0]);
});

test('sqzmom: serie en rampa tiene squeeze on y momentum constante', () => {
  // closes 1..6, highs c+1, lows c-1 (rango verdadero 2), length = lengthKC = 3
  const ramp = [1, 2, 3, 4, 5, 6].map((c) => candle(c + 1, c - 1, c));
  const out = lib.sqzmom(ramp, { length: 3, lengthKC: 3, normalBandLength: 2 });
  // Las bandas de Bollinger (media +- 1.5*.8165 = +-1.2247) quedan dentro de las de
  // Keltner (media +- 2*1.5 = +-3): squeeze on.
  assert.deepEqual(out.sqzState, [N, N, 'on', 'on', 'on', 'on']);
  // hh = c+1, ll = c-3 -> medio c-1; sma = c-1 -> delta = c-(c-1) = 1 constante;
  // la regresión de una constante vale 1 y arranca en idx 4 (hacen falta lengthKC deltas)
  assert.deepEqual(out.momentum, [N, N, N, N, 1, 1]);
  // bandas normales (ventana 2): media 1, desviación 0
  assert.deepEqual(out.normalMiddle, [N, N, N, N, N, 1]);
  assert.deepEqual(out.normalUpper, [N, N, N, N, N, 1]);
});

test('sqzmom: bandas de Bollinger más anchas que las de Keltner dan squeeze off (el estado de la alerta "Squeeze release")', () => {
  // h = l = c y useTrueRange false -> rango 0 -> Keltner colapsa en la media;
  // las de Bollinger tienen anchura > 0 -> lowBB < lowKC y upBB > upKC
  const wide = [1, 3, 2, 4, 3].map((c) => candle(c, c, c));
  const out = lib.sqzmom(wide, { length: 3, lengthKC: 3, useTrueRange: false, normalBandLength: 2 });
  assert.deepEqual(out.sqzState, [N, N, 'off', 'off', 'off']);
});

test('sqzmom: la anchura de Bollinger usa multKC (quirk de Pine preservado)', () => {
  // closes 1,2,3,4: stdev = .8165; h-l = 1 -> rango 1 (useTrueRange false).
  // Con dev = multKC*stdev y KC = ma +- multKC*rango, la comparación es stdev(.8165) < rango(1): on.
  // Si la anchura usara otro multiplicador (p. ej. 2), 2*.8165 = 1.633 > 1.5 = 1.5*1 -> off.
  const c = [1, 2, 3, 4].map((x) => candle(x + 0.5, x - 0.5, x));
  const out = lib.sqzmom(c, { length: 3, lengthKC: 3, multKC: 1.5, useTrueRange: false, normalBandLength: 2 });
  assert.deepEqual(out.sqzState, [N, N, 'on', 'on']);
});
