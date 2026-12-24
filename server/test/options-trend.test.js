const test = require('node:test');
const assert = require('node:assert/strict');

const { smaTrend } = require('../src/services/options/options-trend');
const { createOptionsMarketService } = require('../src/services/options/options-market.service');

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 7, 1);
/** Velas diarias Binance con los cierres dados; la última es la del día en curso (abierta en `now`). */
const daily = (closes) => closes.map((c, i) => [T0 + i * DAY, c, c, c, c, 1, T0 + (i + 1) * DAY - 1]);
const nowFor = (closes) => T0 + closes.length * DAY - 1000;

test('smaTrend: media rápida por encima de la lenta → alcista; por debajo → bajista', () => {
  const up = Array.from({ length: 61 }, (_, i) => 100 + i);
  const a = smaTrend(daily(up), { now: nowFor(up) });
  // 60 velas cerradas (100..159): media de 10 = 154,5; media de 55 = 132.
  assert.deepEqual({ d: a.direction, f: a.fast, s: a.slow, fl: a.fastLength, sl: a.slowLength },
    { d: 'bullish', f: 154.5, s: 132, fl: 10, sl: 55 });
  assert.equal(a.closeTime, T0 + 60 * DAY - 1);
  const down = up.map((v) => 300 - v);
  assert.equal(smaTrend(daily(down), { now: nowFor(down) }).direction, 'bearish');
});

test('smaTrend: la vela del día en curso no cuenta', () => {
  // 55 cierres planos y una vela abierta disparada: sin ella las medias coinciden.
  const closes = [...Array.from({ length: 55 }, () => 100), 1000];
  const t = smaTrend(daily(closes), { now: nowFor(closes) });
  assert.equal(t.direction, null, 'medias iguales: sin tendencia');
  assert.equal(t.fast, 100);
  // Con la vela ya cerrada, sí entra en la media.
  assert.equal(smaTrend(daily(closes), { now: nowFor(closes) + DAY }).direction, 'bullish');
});

test('smaTrend: sin velas suficientes, con velas inválidas o longitudes inválidas → null', () => {
  const closes = Array.from({ length: 55 }, (_, i) => 100 + i);
  assert.equal(smaTrend(daily(closes), { now: nowFor(closes) }), null, '54 cerradas < 55');
  const ok = Array.from({ length: 60 }, (_, i) => 100 + i);
  const bad = daily(ok); bad[20][4] = 0;
  assert.equal(smaTrend(bad, { now: nowFor(ok) }), null);
  const unordered = daily(ok); unordered[30][0] = unordered[29][0];
  assert.equal(smaTrend(unordered, { now: nowFor(ok) }), null);
  assert.equal(smaTrend(daily(ok), { fastLength: 55, slowLength: 55, now: nowFor(ok) }), null);
  assert.equal(smaTrend(daily(ok), { fastLength: 2.5, slowLength: 55, now: nowFor(ok) }), null);
  assert.equal(smaTrend(null), null);
});

test('smaTrend: longitudes propias', () => {
  const closes = [10, 10, 10, 10, 20, 30, 0];
  const t = smaTrend(daily(closes), { fastLength: 2, slowLength: 5, now: nowFor(closes) });
  assert.deepEqual({ d: t.direction, f: t.fast, s: t.slow }, { d: 'bullish', f: 25, s: 16 });
});

test('market.getTrend pide velas diarias (media lenta + 5) y cachea 60 s', async () => {
  const closes = Array.from({ length: 61 }, (_, i) => 200 - i);
  const calls = [];
  let clock = nowFor(closes);
  const service = createOptionsMarketService({
    client: { async getSpotKlines(symbol, interval, limit) { calls.push({ symbol, interval, limit }); return daily(closes); } },
    now: () => clock,
  });
  const a = await service.getTrend('ETH', { fastLength: 10, slowLength: 55 });
  assert.equal(a.direction, 'bearish');
  assert.deepEqual(calls, [{ symbol: 'ETHUSDT', interval: '1d', limit: 60 }]);
  await service.getTrend('ETH', { fastLength: 10, slowLength: 55 });
  assert.equal(calls.length, 1, 'dentro de 60 s usa la caché');
  clock += 61_000;
  await service.getTrend('ETH', { fastLength: 10, slowLength: 55 });
  assert.equal(calls.length, 2);
  await service.getTrend('ETH', { fastLength: 5, slowLength: 400 });
  assert.equal(calls[2].limit, 405);
  await assert.rejects(() => service.getTrend('eth/usd'), /Subyacente inválido/);
});

test('el runner en producción alcanza todos los datos de mercado que usa (tendencia incluida)', () => {
  // Sin `deps.market` el runner usa `lazyMarket()`: un método que falte ahí
  // deja al bot sin ese dato en producción aunque los tests (con mercado
  // inyectado) pasen. Pasó con `getTrend`: ninguna señal operaba.
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = path.join(__dirname, '../src/services/options');
  const used = new Set();
  for (const file of ['options-strategy-runner.service.js', 'options-atr-band-target.js']) {
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const [, name] of source.matchAll(/\bmarket\.([A-Za-z]+)\(/g)) used.add(name);
  }
  assert.ok(used.has('getTrend') && used.has('getChain'), 'el escaneo encuentra los usos');
  const { lazyMarket } = require('../src/services/options/options-strategy-runner.service');
  const real = require('../src/services/options/options-market.service');
  const lazy = lazyMarket();
  for (const name of used) {
    assert.equal(typeof real[name], 'function', `el servicio de mercado ofrece ${name}`);
    assert.equal(typeof lazy[name], 'function', `lazyMarket reenvía ${name}`);
  }
});
