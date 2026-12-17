/**
 * Análisis estático: ¿algún archivo firma órdenes con un cliente de Hyperliquid
 * obtenido sin origen? Sin origen, la orden falla al enviarse; esto lo detecta
 * antes, en los tests, aunque el cliente llegue renombrado, desestructurado o
 * inyectado. Lo que no sabe interpretar lo da por malo.
 */
const acorn = require('acorn');

const ORIGINS = ['hedge', 'bot', 'manual'];
const REGISTRY = /(^|\/)hyperliquid\.registry$/;
const SERVICE = /(^|\/)hyperliquid\.service$/;
const FACTORY = /(^|\/)trading\.factory$/;
const OTHER_REGISTRY = /(^|\/)(telegram|hedge|bot)\.registry$/;

const parse = (source) => acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, locations: true });

function walk(node, visit, parents = []) {
  visit(node, parents);
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child && typeof child.type === 'string') walk(child, visit, [node, ...parents]);
    }
  }
}

const literal = (node) => (node?.type === 'Literal' ? node.value : undefined);
/** Nombre de `x`, `a.x`, `a['x']` o de la clave de una propiedad; undefined si es dinámico. */
function nameOf(node) {
  if (!node) return undefined;
  if (node.type === 'Identifier' || node.type === 'PrivateIdentifier') return node.name;
  if (node.type === 'MemberExpression') return node.computed ? literal(node.property) : nameOf(node.property);
  if (node.type === 'Property') return node.computed ? literal(node.key) : nameOf(node.key) ?? literal(node.key);
  if (node.type === 'AssignmentPattern') return nameOf(node.left);
  if (node.type === 'ChainExpression') return nameOf(node.expression);
  return undefined;
}

/** Métodos y funciones que llaman, directa o indirectamente, a alguno de `targets`. */
function callersOf(source, targets) {
  const calls = new Map();
  walk(parse(source), (node) => {
    if (!['MethodDefinition', 'FunctionDeclaration'].includes(node.type)) return;
    const called = new Set();
    walk(node.value ?? node.body, (inner) => { if (inner.type === 'CallExpression') called.add(nameOf(inner.callee)); });
    calls.set(nameOf(node.key ?? node.id), called);
  });
  const found = new Set(targets);
  for (let size = -1; size !== found.size;) {
    size = found.size;
    for (const [method, called] of calls) if ([...called].some((name) => found.has(name))) found.add(method);
  }
  return found;
}

/** De qué módulos puede venir cada nombre del archivo, siguiendo asignaciones y valores por defecto. */
function buildOrigins(ast) {
  const bindings = new Map();
  const bind = (name, value, member = null) => {
    if (!name || !value) return;
    if (!bindings.has(name)) bindings.set(name, []);
    bindings.get(name).push({ value, member });
  };
  const bindTarget = (target, value) => {
    if (target.type === 'ObjectPattern') {
      for (const property of target.properties) {
        if (property.type !== 'Property') continue;
        bind(nameOf(property.value), value, nameOf(property));
        if (property.value.type === 'AssignmentPattern') bind(nameOf(property.value), property.value.right);
      }
    } else if (target.type === 'AssignmentPattern') {
      bindTarget(target.left, target.right);
    } else {
      bind(nameOf(target), value);
    }
  };
  walk(ast, (node) => {
    if (node.type === 'VariableDeclarator') bindTarget(node.id, node.init);
    else if (node.type === 'AssignmentExpression') bindTarget(node.left, node.right);
    else if (node.type === 'AssignmentPattern') bindTarget(node, null);
    else if (node.type === 'Property' && node.value) bind(nameOf(node), node.value);
  });

  /** Conjunto de 'ruta' o 'ruta#miembro'. */
  const resolve = (node, seen = new Set()) => {
    const out = new Set();
    const add = (items) => items.forEach((item) => out.add(item));
    if (!node) return out;
    switch (node.type) {
      case 'CallExpression':
        if (nameOf(node.callee) === 'require' && literal(node.arguments[0])) out.add(literal(node.arguments[0]));
        break;
      case 'AwaitExpression': add(resolve(node.argument, seen)); break;
      case 'ChainExpression': add(resolve(node.expression, seen)); break;
      case 'LogicalExpression': add(resolve(node.left, seen)); add(resolve(node.right, seen)); break;
      case 'ConditionalExpression': add(resolve(node.consequent, seen)); add(resolve(node.alternate, seen)); break;
      case 'AssignmentExpression': add(resolve(node.right, seen)); break;
      case 'Identifier': case 'MemberExpression': {
        const name = nameOf(node);
        if (node.type === 'MemberExpression') for (const base of resolve(node.object, seen)) out.add(`${base}#${name}`);
        if (name && !seen.has(name)) {
          for (const { value, member } of bindings.get(name) || []) {
            for (const item of resolve(value, new Set([...seen, name]))) out.add(member ? `${item}#${member}` : item);
          }
        }
        break;
      }
      default:
    }
    return out;
  };
  return resolve;
}

const originOf = (node) => {
  if (node?.type !== 'ObjectExpression') return undefined;
  return literal(node.properties.find((property) => nameOf(property) === 'origin')?.value);
};

/**
 * @returns {{ problems: string[], readers: string[], signs: string[], origins: string[] }}
 *   `readers`: clientes obtenidos sin origen; `origins`: el de cada uno que lo lleva; `signs`: métodos que firman que el archivo nombra.
 */
function analyze(source, signingMethods) {
  const ast = parse(source);
  const resolve = buildOrigins(ast);
  const problems = [];
  const readers = [];
  const signs = new Set();
  const origins = [];
  const at = (node, text) => `línea ${node.loc.start.line}: ${text}`;
  const some = (modules, pattern, member) => [...modules].some((item) => {
    const [path, ...members] = item.split('#');
    return pattern.test(path) && (member === undefined ? !members.length : members.at(-1) === member);
  });

  walk(ast, (node, [parent, grandparent]) => {
    const named = node.type === 'Literal' ? node.value : node.type === 'Identifier' ? node.name : undefined;
    if (signingMethods.has(named)) signs.add(named);

    if (node.type === 'NewExpression') {
      const modules = resolve(node.callee);
      if (!some(modules, SERVICE)) return;
      const isView = parent?.type === 'MemberExpression' && nameOf(parent) === 'withOrigin' && grandparent?.type === 'CallExpression';
      if (!isView || !ORIGINS.includes(literal(grandparent.arguments[0]))) readers.push(at(node, 'new HyperliquidService sin origen'));
      return;
    }

    if (node.type === 'CallExpression') {
      const name = nameOf(node.callee);
      const origin = name === 'withOrigin' ? literal(node.arguments[0]) : originOf(node.arguments[2]);
      if (ORIGINS.includes(origin)) origins.push(origin);
      const modules = resolve(node.callee);
      const isFactory = some(modules, FACTORY, 'getTradingService') || name === 'getTradingService';
      const isRegistry = some(modules, REGISTRY, 'getOrCreate');
      if (isFactory || isRegistry) {
        if (!ORIGINS.includes(originOf(node.arguments[2]))) readers.push(at(node, `${name} sin origen`));
      } else if (name === 'getOrCreate' && !some(modules, OTHER_REGISTRY, 'getOrCreate') && !ORIGINS.includes(originOf(node.arguments[2]))) {
        const object = node.callee.object && resolve(node.callee.object);
        const isLocal = node.callee.type === 'Identifier' && !modules.size;
        const isOwn = node.callee.object?.type === 'Identifier' && node.callee.object.name === 'registry' && !object.size;
        if (!isLocal && !isOwn) problems.push(at(node, 'getOrCreate de un registro que no se reconoce'));
      }
      if (['get', 'getAllEntries'].includes(name) && node.callee.object && some(resolve(node.callee.object), REGISTRY)) {
        readers.push(at(node, `${name} del registro, sin origen`));
      }
      // La función o el registro pasados a otra: ya no se sabe con qué origen se usan.
      for (const argument of node.arguments) {
        if (!['Identifier', 'MemberExpression', 'LogicalExpression'].includes(argument.type)) continue;
        const passed = resolve(argument);
        if (some(passed, REGISTRY) || some(passed, REGISTRY, 'getOrCreate') || some(passed, FACTORY) || some(passed, FACTORY, 'getTradingService')) {
          problems.push(at(argument, 'se pasa a otra función algo que entrega clientes'));
        }
      }
      return;
    }

    // registro[variable]: no se puede saber qué se pide.
    if (node.type === 'MemberExpression' && nameOf(node) === undefined) {
      const modules = resolve(node.object);
      if (some(modules, REGISTRY) || some(modules, FACTORY)) problems.push(at(node, 'acceso dinámico al registro'));
    }
  });
  return { problems, readers, signs: [...signs].sort(), origins };
}

module.exports = { analyze, callersOf };
