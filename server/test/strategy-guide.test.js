/**
 * La guía del contrato `v2` y sus plantillas, de una sola fuente (contract/guide.js).
 * Cada plantilla se describe, se valida y se simula por los procesos reales del
 * ejecutor, y da lo mismo cargándola de nuevo en cada vela, como hace un bot.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  GUIDE_RULES, GUIDE_TEMPLATES, RULES_MARKET, getStrategyGuide, guideToText,
} = require('../src/strategy-runner/contract/guide');
const { planReduction, reduceIntents } = require('../src/strategy-runner/contract/reducer');
const { ENGINE_VERSION } = require('../src/strategy-runner/engine-version');
const { MAX_WARMUP, readDefinition, resolveParams } = require('../src/strategy-runner/contract/params');
const core = require('../src/services/strategy-engine.core');
const strategyEngine = require('../src/services/strategy-engine.service');
const { createAsk, runValidation } = require('./helpers/strategy-engine');

const HOUR = 3_600_000;
const MARKET = { szDecimals: 5, minOrderUsd: 10 };

/** Generador con semilla: las mismas velas en cada ejecución. */
function seeded(seed) {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6D2B79F5) >>> 0;
    let next = Math.imul(value ^ (value >>> 15), 1 | value);
    next = (next + Math.imul(next ^ (next >>> 7), 61 | next)) ^ next;
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

/** Velas de 1 h con tramos de tendencia y de rango, para que haya cruces, rupturas y parciales. */
function hourly(count) {
  const random = seeded(20261221);
  const start = Date.UTC(2025, 0, 1);
  let close = 3_000;
  let drift = 0;
  return Array.from({ length: count }, (_, index) => {
    if (index % 60 === 0) drift = (random() - 0.5) * 0.006;
    const open = close;
    close = Math.max(100, open * (1 + drift + ((random() - 0.5) * 0.012)));
    const high = Math.max(open, close) * (1 + (random() * 0.004));
    const low = Math.min(open, close) * (1 - (random() * 0.004));
    return {
      time: start + (index * HOUR), closeTime: start + ((index + 1) * HOUR) - 1, open, high, low, close, volume: 100,
    };
  });
}

/** Las mismas velas en 4 h: cada una cierra con la cuarta de 1 h. */
function aggregate(candles, hours) {
  const groups = [];
  for (let index = 0; index + hours <= candles.length; index += hours) groups.push(candles.slice(index, index + hours));
  return groups.map((group) => ({
    time: group[0].time,
    closeTime: group.at(-1).closeTime,
    open: group[0].open,
    high: Math.max(...group.map(({ high }) => high)),
    low: Math.min(...group.map(({ low }) => low)),
    close: group.at(-1).close,
    volume: group.reduce((total, { volume }) => total + volume, 0),
  }));
}

const CANDLES = hourly(800);
const EXTRA = { '4h': aggregate(CANDLES, 4) };

const extraFor = (definition) => definition.data.extra.map(({ asset, timeframe }) => ({ ...(asset && { asset }), timeframe, candles: EXTRA[timeframe] }));

const backtestPayload = (template, definition) => ({
  source: template.scriptSource,
  contract: 'v2',
  baseContext: { market: { candles: CANDLES }, params: template.defaultParams },
  extraSeries: extraFor(definition),
  market: MARKET,
  sizingMode: 'usd',
  sizeUsd: 1_000,
  leverage: 2,
  feeBps: 4,
  slippageBps: 2,
});

test('la guía: contrato, versión del motor, secciones y tres plantillas', () => {
  const guide = getStrategyGuide();
  assert.equal(guide.contract, 'v2');
  assert.equal(guide.engineVersion, ENGINE_VERSION);
  assert.ok(guide.sections.length >= 6);
  for (const section of guide.sections) {
    assert.match(section.id, /^[a-z-]+$/);
    assert.ok(section.title.length > 3, section.id);
    assert.ok(section.paragraphs.length > 0 && section.paragraphs.every((text) => typeof text === 'string' && text.length > 10), section.id);
  }
  assert.deepEqual(guide.templates.map(({ key }) => key), ['ma_cross', 'breakout_partial', 'two_timeframes']);
  for (const template of guide.templates) {
    assert.deepEqual(Object.keys(template).sort(), ['defaultParams', 'description', 'key', 'name', 'scriptSource', 'timeframe']);
    assert.deepEqual(template.defaultParams, {});
  }
  // Dice lo que importa para que la prueba y el bot den lo mismo.
  const text = guideToText(guide);
  for (const phrase of ['ctx.state', 'onBar(ctx)', 'reverse', 'protect', 'data.extra', 'barsSinceEntry', ENGINE_VERSION]) assert.ok(text.includes(phrase), phrase);
  for (const template of guide.templates) assert.ok(text.includes(template.scriptSource), template.key);
});

test('cada regla de la guía es lo que hace el intérprete de intenciones', () => {
  assert.ok(GUIDE_RULES.length >= 12);
  // Lo que más se equivoca al escribir: un reverse con niveles o con un tamaño que no llega.
  for (const id of ['reverse-apertura-mala', 'reverse-sin-niveles', 'reverse-y-protect', 'reverse-tamano-minimo', 'stop-al-abrir']) assert.ok(GUIDE_RULES.some((rule) => rule.id === id), id);
  const reglas = getStrategyGuide().sections.find(({ id }) => id === 'reglas');
  assert.deepEqual(reglas.paragraphs, GUIDE_RULES.map(({ text }) => text), 'la sección se escribe con las reglas');
  for (const rule of GUIDE_RULES) {
    const where = `regla ${rule.id}`;
    if (rule.reduction) {
      // Lo que se manda al ejecutar un close con fraction (reducer.js planReduction).
      const { qty, fraction } = rule.reduction;
      const plan = planReduction(qty, fraction, { price: RULES_MARKET.price, ...RULES_MARKET });
      assert.equal(plan.type, rule.outcome.order, where);
      continue;
    }
    const { position = null, intents, sizing = {} } = rule.example;
    const { actions, rejected } = reduceIntents(position, intents, { ...RULES_MARKET, ...sizing });
    assert.deepEqual(rejected.map(({ code }) => code), rule.outcome.rejected, `${where}: rechazos`);
    assert.equal(actions.length, rule.outcome.actions.length, `${where}: acciones`);
    rule.outcome.actions.forEach((expected, at) => {
      // null: la acción no lleva ese nivel (o lo lleva vacío).
      const picked = Object.fromEntries(Object.keys(expected).map((key) => [key, actions[at][key] ?? null]));
      assert.deepEqual(picked, expected, `${where}: acción ${at}`);
    });
  }
  // Las reglas viajan con la guía, con su ejemplo, para quien escribe por MCP.
  assert.deepEqual(getStrategyGuide().rules, GUIDE_RULES);
  assert.ok(guideToText().includes(GUIDE_RULES[0].text));
});

test('la guía dice el límite de velas que tendrá un bot', () => {
  const text = guideToText();
  assert.equal(MAX_WARMUP, 1_000);
  assert.ok(text.includes(`de 1 a ${MAX_WARMUP}`));
  assert.ok(text.includes(`como máximo ${MAX_WARMUP} velas`));
  for (const phrase of ['trades', 'step solo orienta']) assert.ok(text.includes(phrase), phrase);
  for (const wrong of ['Un open o reverse sin reason', 'que dejaría un resto menor', 'Sin stop ni takeProfit']) assert.ok(!text.includes(wrong), wrong);
});

test('quien recibe la guía no puede cambiar la siguiente', () => {
  const first = getStrategyGuide();
  first.templates[0].scriptSource = 'roto';
  first.sections[0].paragraphs.push('añadido');
  const second = getStrategyGuide();
  assert.notEqual(second.templates[0].scriptSource, 'roto');
  assert.equal(second.templates[0].scriptSource, GUIDE_TEMPLATES[0].scriptSource);
  assert.ok(!second.sections[0].paragraphs.includes('añadido'));
});

test('las plantillas guardan lo que dura entre velas en ctx.state, no en variables del módulo', () => {
  const acorn = require('acorn');
  for (const template of GUIDE_TEMPLATES) {
    const program = acorn.parse(template.scriptSource, { ecmaVersion: 'latest', sourceType: 'script' });
    for (const statement of program.body) {
      const isExport = statement.type === 'ExpressionStatement' && statement.expression.type === 'AssignmentExpression'
        && /^module\.exports\.\w+$/.test(template.scriptSource.slice(statement.expression.left.start, statement.expression.left.end));
      assert.ok(isExport, `${template.key}: solo asigna module.exports.*, y no «${template.scriptSource.slice(statement.start, statement.end).slice(0, 40)}»`);
    }
  }
});

for (const template of GUIDE_TEMPLATES) {
  test(`plantilla ${template.key}: se describe, se valida y se simula en el ejecutor`, async () => {
    // Lo que declara, por los procesos reales y el esquema del servidor.
    const definition = await strategyEngine.describeStrategy({ source: template.scriptSource });
    assert.equal(definition.contract, 'v2');
    assert.ok(Object.keys(definition.params).length >= 3, 'tiene parámetros para el formulario');
    assert.ok(Object.keys(definition.plots).length >= 1, 'dibuja algo en la gráfica');
    assert.deepEqual(readDefinition({ hasOnBar: true, ...definition }), definition);
    const params = resolveParams(definition.params, template.defaultParams);

    // Una evaluación, como al guardar.
    const validation = await strategyEngine.validateStrategy({
      source: template.scriptSource,
      contract: 'v2',
      context: {
        market: { candles: CANDLES.slice(0, 400) }, params, extraSeries: extraFor(definition), equity: 1_000,
      },
    });
    assert.equal(validation.contract, 'v2');
    assert.ok(Array.isArray(validation.intents));

    // La simulación entera.
    const result = await strategyEngine.simulateBacktest(backtestPayload(template, definition));
    const rejected = result.signals.flatMap(({ meta }) => meta.rejected ?? []);
    assert.deepEqual(rejected, [], 'la plantilla no pide nada que el motor rechace');
    assert.ok(result.trades.length >= 5, `${result.trades.length} operaciones`);
    for (const plot of result.plots) assert.ok(plot.points.length > 100, `${plot.name}: ${plot.points.length} puntos`);
    const actions = result.signals.flatMap(({ meta }) => meta.actions ?? []);
    assert.ok(actions.some(({ type }) => type === 'open'));
    if (template.key === 'ma_cross') {
      assert.ok(result.signals.some(({ action }) => action === 'reverse'), 'invierte con el cruce contrario');
    }
    if (template.key === 'breakout_partial') {
      assert.ok(actions.filter(({ type }) => type === 'reduce').length >= 2, 'cierra una parte');
      const breakEven = actions.filter(({ type, reason }) => type === 'set_protection' && reason === 'break_even');
      assert.ok(breakEven.length >= 2, 'lleva el stop a la entrada');
    }
    if (template.key === 'two_timeframes') {
      assert.deepEqual(definition.data.extra, [{ timeframe: '4h' }]);
      const sides = new Set(result.trades.map(({ side }) => side));
      assert.deepEqual([...sides].sort(), ['long', 'short'], 'opera a favor de la tendencia de 4 h, que cambia');
    }
  });

  test(`plantilla ${template.key}: cargada de nuevo en cada vela decide lo mismo, como un bot`, async () => {
    const definition = await strategyEngine.describeStrategy({ source: template.scriptSource });
    const { warmup } = definition.data;
    const calls = [];
    const ask = createAsk();
    const recording = async (type, message, options) => {
      const reply = await ask(type, message, options);
      if (type === 'evaluate') calls.push({ message: structuredClone(message), reply });
      return reply;
    };
    const payload = backtestPayload(template, definition);
    await core.runBacktest(payload, recording);
    assert.equal(calls.length, CANDLES.length);

    const seen = [];
    const extraSeen = definition.data.extra.map(() => []);
    let compared = 0;
    for (const [index, { message, reply }] of calls.entries()) {
      seen.push(...message.candles);
      message.extra.forEach((candles, at) => extraSeen[at].push(...candles));
      // Cada 7 velas y en toda vela con posición: lo que cambia con ella es lo delicado.
      if (index % 7 !== 0 && !message.position) continue;
      const again = await runValidation({
        contract: 'v2',
        source: template.scriptSource,
        context: {
          market: { candles: seen.slice(-warmup) },
          extraSeries: definition.data.extra.map((series, at) => ({ ...series, candles: extraSeen[at].slice(-warmup) })),
          position: message.position,
          equity: message.equity,
          barsSinceEntry: message.barsSinceEntry,
          params: template.defaultParams,
          state: JSON.parse(message.state),
        },
      });
      assert.deepEqual({ intents: again.intents, state: again.state }, { intents: reply.intents, state: JSON.parse(reply.state) }, `vela ${index}`);
      compared += 1;
    }
    assert.ok(compared > 150, `${compared} velas comparadas`);
  });
}
