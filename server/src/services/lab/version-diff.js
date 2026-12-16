/** Diferencias entre dos contenidos de versión. */

// Celdas de la tabla de comparación: unas 1.000 × 1.000 líneas en el tramo distinto.
const MAX_CELLS = 1_000_000;

/** Líneas comunes, quitadas y añadidas, en orden. Lista vacía si el texto es el mismo. */
function diffLines(before, after) {
  if (before === after) return [];
  const a = before == null ? [] : before.split('\n');
  const b = after == null ? [] : after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; }

  const out = [];
  const same = (i, j) => out.push({ type: 'same', line: a[i], aLine: i + 1, bLine: j + 1 });
  const removed = (i) => out.push({ type: 'removed', line: a[i], aLine: i + 1, bLine: null });
  const added = (j) => out.push({ type: 'added', line: b[j], aLine: null, bLine: j + 1 });

  for (let i = 0; i < start; i += 1) same(i, i);
  const rows = endA - start;
  const cols = endB - start;
  let i = 0;
  let j = 0;
  // Subsecuencia común más larga. Si el tramo distinto es enorme, se da entero
  // como quitado y añadido: correcto, aunque menos fino.
  if (rows * cols <= MAX_CELLS) {
    const width = cols + 1;
    const lengths = new Uint32Array((rows + 1) * width);
    for (let r = rows - 1; r >= 0; r -= 1) {
      for (let c = cols - 1; c >= 0; c -= 1) {
        lengths[(r * width) + c] = a[start + r] === b[start + c]
          ? lengths[((r + 1) * width) + c + 1] + 1
          : Math.max(lengths[((r + 1) * width) + c], lengths[(r * width) + c + 1]);
      }
    }
    while (i < rows && j < cols) {
      if (a[start + i] === b[start + j]) same(start + i++, start + j++);
      else if (lengths[((i + 1) * width) + j] >= lengths[(i * width) + j + 1]) removed(start + i++);
      else added(start + j++);
    }
  }
  while (i < rows) removed(start + i++);
  while (j < cols) added(start + j++);
  for (let k = 0; endA + k < a.length; k += 1) same(endA + k, endB + k);
  return out;
}

/** Claves que cambian entre dos mapas, ordenadas. `equal` compara dos valores. */
function diffKeys(a, b, equal) {
  return [...new Set([...a.keys(), ...b.keys()])].sort().flatMap((key) => {
    if (!a.has(key)) return [{ key, type: 'added', before: null, after: b.get(key) }];
    if (!b.has(key)) return [{ key, type: 'removed', before: a.get(key), after: null }];
    return equal(a.get(key), b.get(key)) ? [] : [{ key, type: 'changed', before: a.get(key), after: b.get(key) }];
  });
}

module.exports = { diffKeys, diffLines };
