/**
 * Las rutas de los campos de un objeto («current.trades», «shadow.gaps[]»), para comparar
 * la forma de lo que da el servidor con la de lo que finge la prueba E2E. En las listas
 * mira solo el primer elemento; null y los valores sueltos son hojas.
 */
function contractPaths(value, prefix = '') {
  if (Array.isArray(value)) {
    const path = `${prefix}[]`;
    return value.length ? [path, ...contractPaths(value[0], path).filter((item) => item !== path)] : [path];
  }
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().flatMap((key) => {
      const path = prefix ? `${prefix}.${key}` : key;
      const inner = contractPaths(value[key], path);
      return inner.includes(path) ? inner : [path, ...inner];
    });
  }
  return prefix ? [prefix] : [];
}

module.exports = { contractPaths };
