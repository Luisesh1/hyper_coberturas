/** Diferencias entre dos contenidos de versión. */

// Trabajo máximo de una comparación entera, con todos sus indicadores: ocupa el
// hilo principal unas decenas de milisegundos como mucho.
const MAX_CELLS = 1_000_000; // líneas distintas de un lado por las del otro
const MAX_LINES = 20_000;

/** Presupuesto que comparten todas las llamadas a diffLines de una comparación. */
function createDiffBudget() {
  return { cells: MAX_CELLS, lines: MAX_LINES };
}

/** Líneas de un texto, sin contar más allá de `max`. */
function countLines(text, max) {
  if (text == null) return 0;
  let count = 1;
  for (let at = text.indexOf('\n'); at !== -1 && count <= max; at = text.indexOf('\n', at + 1)) count += 1;
  return count;
}

/**
 * Líneas comunes, quitadas y añadidas, en orden. Lista vacía si el texto es el
 * mismo. Sin presupuesto para comparar un tramo, se da entero como quitado y
 * añadido; sin él para separar las líneas, cada texto va en una sola entrada.
 */
function diffLines(before, after, budget) {
  if (before === after) return [];
  const count = countLines(before, budget.lines) + countLines(after, budget.lines);
  if (count > budget.lines) {
    return [
      ...(before == null ? [] : [{ type: 'removed', line: before, aLine: 1, bLine: null }]),
      ...(after == null ? [] : [{ type: 'added', line: after, aLine: null, bLine: 1 }]),
    ];
  }
  budget.lines -= count;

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
  if (rows * cols <= budget.cells) {
    budget.cells -= rows * cols;
    // Un número por línea distinta: comparar textos largos en cada celda es caro.
    const ids = new Map();
    const idOf = (line) => ids.get(line) ?? ids.set(line, ids.size).get(line);
    const left = Uint32Array.from(a.slice(start, endA), idOf);
    const right = Uint32Array.from(b.slice(start, endB), idOf);
    // Subsecuencia común más larga.
    const width = cols + 1;
    const lengths = new Uint32Array((rows + 1) * width);
    for (let r = rows - 1; r >= 0; r -= 1) {
      for (let c = cols - 1; c >= 0; c -= 1) {
        lengths[(r * width) + c] = left[r] === right[c]
          ? lengths[((r + 1) * width) + c + 1] + 1
          : Math.max(lengths[((r + 1) * width) + c], lengths[(r * width) + c + 1]);
      }
    }
    while (i < rows && j < cols) {
      if (left[i] === right[j]) same(start + i++, start + j++);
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

module.exports = { createDiffBudget, diffKeys, diffLines };
