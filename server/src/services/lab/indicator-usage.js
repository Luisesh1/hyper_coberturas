const acorn = require('acorn');

/**
 * Qué indicadores propios usa una estrategia, leyendo su código sin ejecutarlo.
 *
 * El motor los expone solo como `ctx.indicators.custom(slug, input, params)`
 * (strategy-engine.core.js). Se sigue `ctx` por sus alias, destructuraciones y
 * funciones auxiliares; lo que no encaje en una forma conocida (slug calculado,
 * `custom` suelto, corchetes, `Object.values`…) cuenta como duda y se fijan
 * todos: sobrar uno no rompe nada, faltar uno sí. Un indicador no puede usar
 * otro: el motor lo compila aparte, sin `ctx`, y le pasa copias JSON.
 */

// Topes para que un código enrevesado no alargue el análisis: al pasarlos, hay duda.
const MAX_PASSES = 20;
const MAX_ARGUMENTS = 20;
const MAX_HOMONYMS = 20;
// Como texto, pueden ser una clave calculada.
const NAMES = ['custom', 'indicators', 'evaluate'];

/** No se puede asegurar qué indicadores usa. */
class Unclear extends Error {}

function unclear() {
  throw new Unclear();
}

/**
 * acorn crea un RegExp por cada literal, y uno solo puede ocupar cientos de MB
 * fuera del montón de V8. Aquí no hace falta: se salta sin mirar su sintaxis, que
 * ya comprueba el motor al validar.
 */
const Parser = acorn.Parser.extend((Base) => class extends Base {
  readRegexp() {
    const start = this.pos;
    let inClass = false;
    for (; ; this.pos += 1) {
      const char = this.input[this.pos];
      if (char === undefined || acorn.lineBreak.test(char)) this.raise(start, 'Unterminated regular expression');
      if (char === '/' && !inClass) break;
      if (char === '[') inClass = true;
      else if (char === ']') inClass = false;
      // Lo escapado no cierra nada, pero un salto de línea tampoco vale ahí.
      else if (char === '\\' && !acorn.lineBreak.test(this.input[this.pos + 1] ?? '\n')) this.pos += 1;
    }
    const pattern = this.input.slice(start, this.pos);
    this.pos += 1;
    return this.finishToken(acorn.tokTypes.regexp, { pattern, flags: this.readWord1(), value: null });
  }
});

function literalString(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

/** Todos los nodos con su padre y la propiedad que ocupan. Sin recursión: el código puede anidar mucho. */
function flatten(root) {
  const entries = [{ node: root, up: null, key: null }];
  for (let i = 0; i < entries.length; i += 1) {
    const up = entries[i];
    for (const [key, value] of Object.entries(up.node)) {
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child.type === 'string') entries.push({ node: child, up, key });
      }
    }
  }
  return entries;
}

const isFunction = (node) => /^(ArrowFunctionExpression|FunctionExpression|FunctionDeclaration)$/.test(node?.type);
const isMember = (node, name) => node.type === 'MemberExpression' && !node.computed && node.property.name === name;
/** `x.algo`: x se usa solo para leer una propiedad con nombre. */
const isPlainObject = ({ up, key }) => up.node.type === 'MemberExpression' && key === 'object' && !up.node.computed;

/** Un nombre de propiedad, no una variable. */
function isPropertyName({ up, key }) {
  if (key === 'property') return !up.node.computed;
  return key === 'key' && !up.node.computed;
}

/** Funciones con nombre propio e inequívoco: nada más en el código usa ese nombre para otra cosa. */
function namedFunctions(entries) {
  const functions = new Map();
  const reused = new Set();
  for (const entry of entries) {
    const { node, up, key } = entry;
    if (node.type !== 'Identifier' || isPropertyName(entry)) continue;
    const parent = up.node;
    const declared = (key === 'id' && isFunction(parent) && parent)
      || (key === 'id' && parent.type === 'VariableDeclarator' && up.up.node.kind === 'const' && isFunction(parent.init) && parent.init);
    if (declared) {
      if (!functions.has(node.name)) functions.set(node.name, []);
      functions.get(node.name).push(declared);
      if (functions.get(node.name).length > MAX_HOMONYMS) unclear();
      continue;
    }
    const onlyRead = (parent.type === 'CallExpression')
      || (parent.type === 'AssignmentExpression' && key === 'right')
      || (parent.type === 'Property' && up.up.node.type === 'ObjectExpression');
    if (!onlyRead) reused.add(node.name);
  }
  for (const name of reused) functions.delete(name);
  return functions;
}

const isExports = (node) => (node.type === 'Identifier' && node.name === 'exports')
  || (isMember(node, 'exports') && node.object.type === 'Identifier' && node.object.name === 'module');

/**
 * Exige que lo exportado se vea entero: `module.exports.evaluate = …` o
 * `module.exports = { … }`. Si `module` o `exports` se usan de otra forma (una
 * instancia, Object.assign…), el `evaluate` real podría ser otro.
 */
function checkExports(entries) {
  for (const entry of entries) {
    const { node, up, key } = entry;
    if (node.type === 'Identifier' && node.name === 'module' && !isPropertyName(entry)) {
      if (key !== 'params' && !(isPlainObject(entry) && isExports(up.node))) unclear();
    }
    if (!isExports(node) || isPropertyName(entry) || key === 'params' || isPlainObject(entry)) continue;
    const parent = up.node;
    if (parent.type !== 'AssignmentExpression') unclear();
    if (key === 'right') {
      if (!isExports(parent.left)) unclear();
      continue;
    }
    let value = parent.right;
    while (value.type === 'AssignmentExpression' && isExports(value.left)) value = value.right;
    const visible = value.type === 'ObjectExpression' && value.properties.every((p) => p.type === 'Property' && !p.computed);
    if (!visible && !isExports(value)) unclear();
  }
}

/** Las funciones que pueden ser `evaluate`, cuyo primer parámetro es ctx. */
function evaluateFunctions(entries, functions) {
  checkExports(entries);
  const found = new Set();
  for (const { node, up } of entries) {
    if (/^(MethodDefinition|PropertyDefinition)$/.test(node.type) && node.key.name === 'evaluate') unclear();
    let value = null;
    if (node.type === 'AssignmentExpression' && isMember(node.left, 'evaluate')) value = node.right;
    else if (node.type === 'Property' && !node.computed && node.key.name === 'evaluate' && up.node.type === 'ObjectExpression') {
      if (node.kind !== 'init') unclear();
      value = node.value;
    }
    if (!value) continue;
    const targets = isFunction(value) ? [value] : functions.get(value.name);
    if (!targets) unclear();
    targets.forEach((fn) => found.add(fn));
  }
  return found.size ? found : unclear();
}

function analyze(source) {
  // Igual que el motor, que lo compila dentro de una función.
  const root = Parser.parse(`(function (module, exports) {\n${source}\n})`, { ecmaVersion: 'latest', sourceType: 'script' });
  const entries = flatten(root);
  const functions = namedFunctions(entries);
  const slugs = new Set();
  const contexts = new Set(); // variables que contienen ctx
  const groups = new Set(); // variables que contienen ctx.indicators
  const checked = new Set();

  /** `{ a, b: c }` sacado de ctx: sin resto ni claves calculadas, que esconderían lo que llevan. */
  function checkPattern(pattern) {
    if (checked.has(pattern)) return;
    checked.add(pattern);
    if (pattern.properties.some((p) => p.type !== 'Property' || p.computed)) unclear();
  }
  function bind(target, names) {
    if (target?.type === 'Identifier') names.add(target.name);
    else if (target?.type === 'ObjectPattern') checkPattern(target);
    else unclear();
  }
  function bindParam(fn, index) {
    const params = fn.params.slice(0, index + 1);
    if (params.some((p) => p.type === 'RestElement')) unclear();
    const param = params[index];
    if (param) bind(param.type === 'AssignmentPattern' ? param.left : param, contexts);
  }
  /** Una lectura de ctx o de ctx.indicators. */
  function checkUse(entry, names) {
    const { node, up, key } = entry;
    const parent = up.node;
    if (isPlainObject(entry)) return;
    if (parent.type === 'VariableDeclarator') {
      if (key === 'init') bind(parent.id, names);
      return;
    }
    if (names === contexts && node.type === 'Identifier') {
      if (key === 'params' || (parent.type === 'AssignmentPattern' && key === 'left' && up.key === 'params')) return;
      if (parent.type === 'CallExpression' && key === 'arguments' && parent.callee.type === 'Identifier') {
        const args = parent.arguments.slice(0, MAX_ARGUMENTS);
        const index = args.indexOf(node);
        if (index === -1 || args.slice(0, index).some((a) => a.type === 'SpreadElement')) unclear();
        (functions.get(parent.callee.name) || unclear()).forEach((fn) => bindParam(fn, index));
        return;
      }
    }
    if (names === groups && key === 'value' && parent.type === 'Property' && up.up.node.type === 'ObjectPattern') return;
    unclear();
  }

  for (const entry of entries) {
    const { node, up, key } = entry;
    if (node.type === 'WithStatement' || (node.type === 'Identifier' && node.name === 'arguments' && !isPropertyName(entry))) unclear();
    if (isMember(node, 'custom')) {
      const slug = up.node.type === 'CallExpression' && key === 'callee' ? literalString(up.node.arguments[0]) : null;
      slugs.add(slug ?? unclear());
    } else if (node.type === 'Identifier' && node.name === 'custom' && !(up.node.type === 'MemberExpression' && key === 'property')) {
      unclear();
    } else if (NAMES.includes(literalString(node))) {
      unclear();
    }
    if (isMember(node, 'indicators')) checkUse(entry, groups);
    if (node.type === 'Property' && up.node.type === 'ObjectPattern' && !node.computed && node.key.name === 'indicators') {
      if (node.value.type !== 'Identifier') unclear();
      groups.add(node.value.name);
    }
  }

  evaluateFunctions(entries, functions).forEach((fn) => bindParam(fn, 0));
  // Cada alias puede descubrir otro: se repite hasta que no aparece ninguno.
  let known = -1;
  for (let pass = 0; known !== contexts.size + groups.size; pass += 1) {
    if (pass === MAX_PASSES) unclear();
    known = contexts.size + groups.size;
    for (const entry of entries) {
      if (entry.node.type !== 'Identifier' || isPropertyName(entry)) continue;
      if (contexts.has(entry.node.name)) checkUse(entry, contexts);
      if (groups.has(entry.node.name)) checkUse(entry, groups);
    }
  }
  return slugs;
}

/**
 * Slugs literales que usa el código, o null si no se puede asegurar cuáles son:
 * depende solo del código, así que se puede repetir y da lo mismo. Agotar la pila
 * no, y por eso lanza. Con un código hostil tarda minutos (acorn es cuadrático en
 * las declaraciones): se llama desde el ejecutor aislado, no desde el servidor.
 */
function readUsedSlugs(source) {
  try {
    return [...analyze(source)].sort();
  } catch (error) {
    // Código que acorn no entiende: lo juzga el motor al validarlo.
    if (error instanceof Unclear || error instanceof SyntaxError) return null;
    throw error;
  }
}

module.exports = { readUsedSlugs };
