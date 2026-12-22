const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

// Especificación de parseJson / escapeHtml / num. Los helpers compartidos se
// prueban directamente; las copias privadas que siguen en su módulo se extraen
// del fuente y se evalúan aisladas (son puras), para que sus diferencias queden
// escritas y nadie las unifique sin darse cuenta.

const SRC = path.join(__dirname, '..', 'src');

function extract(relFile, name) {
  const source = fs.readFileSync(path.join(SRC, relFile), 'utf8');
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
  for (const node of ast.body) {
    if (node.type === 'FunctionDeclaration' && node.id.name === name) {
      return new Function(`return (${source.slice(node.start, node.end)});`)();
    }
    if (node.type === 'VariableDeclaration') {
      for (const decl of node.declarations) {
        if (decl.id.name === name && decl.init) {
          return new Function(`return (${source.slice(decl.init.start, decl.init.end)});`)();
        }
      }
    }
  }
  throw new Error(`${name} no está definida al nivel superior de ${relFile}`);
}

// Como extract, pero para una constante declarada dentro de una función de
// nivel superior (p. ej. el `num` local de mapActiveSegment).
function extractInner(relFile, outerName, name) {
  const source = fs.readFileSync(path.join(SRC, relFile), 'utf8');
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
  const outer = ast.body.find((node) => node.type === 'FunctionDeclaration' && node.id.name === outerName);
  if (!outer) throw new Error(`${outerName} no está definida al nivel superior de ${relFile}`);
  for (const node of outer.body.body) {
    if (node.type !== 'VariableDeclaration') continue;
    for (const decl of node.declarations) {
      if (decl.id.name === name && decl.init) {
        return new Function(`return (${source.slice(decl.init.start, decl.init.end)});`)();
      }
    }
  }
  throw new Error(`${name} no está definida dentro de ${outerName} en ${relFile}`);
}

const FB = Object.freeze({ fallback: true });
const OBJ = { a: 1 };
const ARR = [1];
const EMPTY = {};

// [entrada, salida esperada con fallback FB]
const PARSE_JSON_CASES = [
  [null, FB], [undefined, FB],
  ['', FB], ['   ', FB], ['invalid{', FB], [NaN, FB],
  ['null', null],
  ['{"a":1}', { a: 1 }], ['[1,2]', [1, 2]], ['"s"', 's'], ['42', 42],
  [0, 0], [5, 5], [true, true], [false, false],
];

function checkParseJson(label, fn, { defaultFallback }) {
  test(`parseJson [${label}] cumple la tabla`, () => {
    for (const [input, expected] of PARSE_JSON_CASES) {
      assert.deepEqual(fn(input, FB), expected, `${label}(${String(input)})`);
    }
    // Objetos ya parseados (columnas jsonb que pg entrega como objeto) se
    // devuelven tal cual, la misma referencia.
    assert.equal(fn(OBJ, FB), OBJ);
    assert.equal(fn(ARR, FB), ARR);
    // Sin fallback: null en los helpers que lo traen por defecto, undefined en
    // las copias que no tienen valor por defecto.
    assert.equal(fn(null), defaultFallback, `${label}(null) sin fallback`);
    assert.equal(fn('bad'), defaultFallback, `${label}('bad') sin fallback`);
  });
}

const ESCAPE_CASES = [
  [null, ''], [undefined, ''], ['', ''],
  [0, '0'], [false, 'false'], [123, '123'],
  ['a&b<c>d', 'a&amp;b&lt;c&gt;d'],
  ['&amp;', '&amp;amp;'],
  [`"q" 'a'`, `"q" 'a'`],
  [['<x>'], '&lt;x&gt;'],
];

function checkEscape(label, fn, cases = ESCAPE_CASES) {
  test(`escapeHtml [${label}] cumple la tabla`, () => {
    for (const [input, expected] of cases) {
      assert.equal(fn(input), expected, `${label}(${JSON.stringify(input)})`);
    }
  });
}

const NUM_CASES = [
  [null, null], [undefined, null], ['', null],
  ['abc', null], [NaN, null], [Infinity, null], [EMPTY, null],
  ['0', 0], ['1.5', 1.5], [' 2 ', 2], ['1e3', 1000], ['0x10', 16],
  [0, 0], [-3, -3], [true, 1], [false, 0], [[], 0],
  // Una cadena de solo espacios vale 0 en estas copias (Number(' ') === 0).
  [' ', 0],
];

function checkNum(label, fn, cases = NUM_CASES) {
  test(`num [${label}] cumple la tabla`, () => {
    for (const [input, expected] of cases) {
      assert.equal(fn(input), expected, `${label}(${JSON.stringify(input) ?? String(input)})`);
    }
  });
}

// --- Helpers compartidos ----------------------------------------------------
// Sustituyen a las copias idénticas que había en 10 (parseJson), 3 (escapeHtml)
// y 3 (num) módulos; la tabla es la misma que fijó su comportamiento antes del
// cambio. Se llaman como los llaman esos módulos: `parseJson(columna, fallback)`.

const { parseJson } = require('../src/utils/json');
const { escapeHtml } = require('../src/utils/html');
const { num } = require('../src/utils/num');

checkParseJson('utils/json#parseJson', parseJson, { defaultFallback: null });
checkEscape('utils/html#escapeHtml', escapeHtml);
checkNum('utils/num#num', num);

// --- Copias idénticas que se dejan en su módulo -----------------------------
// Cumplen la tabla, pero sus módulos tienen trabajo en curso en otras ramas:
// options-strategy-runner es un runner y protected-uniswap-pool lo toca
// fix/hedge-audit. Se quedan donde están hasta que esas zonas estén libres.

checkEscape('services/options/options-strategy-runner.service.js (se queda)',
  extract('services/options/options-strategy-runner.service.js', 'escapeHtml'));
checkParseJson('repositories/protected-uniswap-pool.repository.js#parseJsonSafe (se queda)',
  extract('repositories/protected-uniswap-pool.repository.js', 'parseJsonSafe'), { defaultFallback: null });

// --- Copias que NO se unifican: sus diferencias quedan fijadas aquí ----------

function withOverrides(cases, overrides) {
  const map = new Map(overrides);
  return cases.map(([input, expected]) => [input, map.has(input) ? map.get(input) : expected]);
}

// `text || ''`: 0 y false se vuelven cadena vacía.
checkEscape('services/lp-orchestrator/notifier.js (difiere)', extract('services/lp-orchestrator/notifier.js', 'escapeHtml'),
  withOverrides(ESCAPE_CASES, [[0, ''], [false, '']]));
// Escapa también la comilla doble.
checkEscape('services/alerts/alerts.service.js (difiere)', extract('services/alerts/alerts.service.js', 'escapeHtml'),
  withOverrides(ESCAPE_CASES, [[`"q" 'a'`, `&quot;q&quot; 'a'`]]));
// Escapa comilla doble y simple.
checkEscape('services/telegram-command.service.js (difiere)', extract('services/telegram-command.service.js', 'escapeHtml'),
  withOverrides(ESCAPE_CASES, [[`"q" 'a'`, '&quot;q&quot; &#39;a&#39;']]));

// Una cadena de solo espacios es «ausente» (null), no 0.
checkNum('services/options/options-utils.js (difiere)', extract('services/options/options-utils.js', 'num'),
  withOverrides(NUM_CASES, [[' ', null]]));
// `v != null ? Number(v) : null`: '' es 0 y lo no numérico pasa como NaN o Infinity.
for (const file of ['repositories/lp-orchestrator-segment.repository.js', 'repositories/wallet-metrics.repository.js']) {
  checkNum(`${file} (difiere)`, extract(file, 'num'),
    withOverrides(NUM_CASES, [['', 0], ['abc', NaN], [NaN, NaN], [Infinity, Infinity], [EMPTY, NaN]]));
}
// Finito o fallback (0 por defecto): lo ausente vale 0.
for (const file of ['services/lp-orchestrator/accounting.js', 'services/lp-orchestrator/segments.js', 'services/lp-orchestrator/segment-backfill.js']) {
  checkNum(`${file} (difiere)`, extract(file, 'num'),
    withOverrides(NUM_CASES, [[null, 0], [undefined, 0], ['', 0], ['abc', 0], [NaN, 0], [Infinity, 0], [EMPTY, 0]]));
}
// Finito o fallback (null por defecto): Number(null) y Number('') son 0.
checkNum('services/lp-orchestrator/verifier.js (difiere)', extract('services/lp-orchestrator/verifier.js', 'num'),
  withOverrides(NUM_CASES, [[null, 0], ['', 0]]));

// --- parseJson: copias que siguen en su módulo ------------------------------

// Mismo resultado que utils/json con fallback explícito, pero sin valor por
// defecto: sin fallback devuelven undefined, no null.
for (const file of ['services/bot.service.js', 'services/bots.service.js', 'services/strategies.service.js']) {
  checkParseJson(`${file} (sin fallback por defecto)`, extract(file, 'parseJson'), { defaultFallback: undefined });
}

// No acepta fallback: todo lo ausente o ilegible es null.
{
  const fn = extract('scripts/backfill-orchestrator-segments.js', 'parseJson');
  test('parseJson [scripts/backfill-orchestrator-segments.js (difiere)] cumple la tabla', () => {
    const cases = PARSE_JSON_CASES.map(([input, expected]) => [input, expected === FB ? null : expected]);
    for (const [input, expected] of cases) {
      assert.deepEqual(fn(input, FB), expected, `backfill(${String(input)})`);
    }
    assert.equal(fn(OBJ), OBJ);
  });
}

// Otro contrato: { ok, value }, para distinguir «vacío» de «ilegible».
{
  const fn = extract('services/wallet-purpose/usage.js', 'parseJson');
  test('parseJson [services/wallet-purpose/usage.js (difiere: { ok, value })] cumple la tabla', () => {
    const cases = [
      [null, { ok: true, value: null }], [undefined, { ok: true, value: null }],
      ['null', { ok: true, value: null }], ['{"a":1}', { ok: true, value: { a: 1 } }], ['42', { ok: true, value: 42 }],
      ['', { ok: false, value: null }], ['invalid{', { ok: false, value: null }],
      // Un objeto ya parseado no se devuelve tal cual: JSON.parse('[object Object]') falla.
      [OBJ, { ok: false, value: null }],
    ];
    for (const [input, expected] of cases) {
      assert.deepEqual(fn(input), expected, `usage(${String(input)})`);
    }
  });
}

// Solo objetos (no arrays): cualquier otra cosa es el fallback, {} por defecto.
{
  const fn = extract('services/backtest-execution.js', 'parseJsonObject');
  test('parseJsonObject [services/backtest-execution.js (difiere: solo objetos)] cumple la tabla', () => {
    const objectsOnly = PARSE_JSON_CASES.map(([input, expected]) => [
      input, expected !== null && typeof expected === 'object' && !Array.isArray(expected) ? expected : FB,
    ]);
    for (const [input, expected] of objectsOnly) {
      assert.deepEqual(fn(input, FB), expected, `parseJsonObject(${String(input)})`);
    }
    assert.equal(fn(OBJ, FB), OBJ);
    assert.equal(fn(ARR, FB), FB);
    assert.deepEqual(fn(null), {});
    assert.deepEqual(fn('bad'), {});
  });
}

// El `num` local de mapActiveSegment: la misma variante que lp-orchestrator-segment.
checkNum('repositories/lp-orchestrator.repository.js#mapActiveSegment.num (difiere)',
  extractInner('repositories/lp-orchestrator.repository.js', 'mapActiveSegment', 'num'),
  withOverrides(NUM_CASES, [['', 0], ['abc', NaN], [NaN, NaN], [Infinity, Infinity], [EMPTY, NaN]]));
