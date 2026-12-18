/** Carriles del árbol de versiones: cada rama, en el suyo, y el tronco en el 0. */

export const ROW_HEIGHT = 72;
const LANE_WIDTH = 17;
const FIRST_LANE = 20;
export const MAX_LANES = 6; // más ramas comparten el último: la columna no puede crecer sin fin

/**
 * `versions`, de la más nueva a la más antigua. Devuelve por versión `{ id, row, lane, parentRow }`
 * y cuántos carriles hay. La línea que lleva a la versión más reciente de cada
 * padre sigue en su carril; las demás salen a uno libre.
 */
export function layoutTree(versions) {
  const rowOf = new Map(versions.map((version, row) => [version.id, row]));
  const childrenOf = new Map();
  for (const version of versions) {
    if (!rowOf.has(version.parentVersionId)) continue;
    childrenOf.set(version.parentVersionId, [...(childrenOf.get(version.parentVersionId) || []), version.id]);
  }
  // La continuación de una versión es su hija con la descendencia más larga; a igualdad, la más antigua.
  const depth = new Map();
  for (const { id } of versions) depth.set(id, 1 + Math.max(0, ...(childrenOf.get(id) || []).map((child) => depth.get(child) || 0)));
  const mainChild = (id) => (childrenOf.get(id) || []).reduce((best, child) => (
    best === null || depth.get(child) >= depth.get(best) ? child : best
  ), null);

  const laneOf = new Map();
  const spans = []; // por carril, filas ocupadas [desde, hasta]
  const take = (from, to, wanted) => {
    let lane = wanted ?? 0;
    while (lane < MAX_LANES - 1 && (spans[lane] || []).some(([a, b]) => a <= to && b >= from)) lane += 1;
    spans[lane] = [...(spans[lane] || []), [from, to]];
    return lane;
  };
  for (const version of [...versions].reverse()) {
    if (laneOf.has(version.id)) continue;
    const branch = [version.id];
    for (let next = mainChild(version.id); next !== null; next = mainChild(next)) branch.push(next);
    const parentRow = rowOf.get(version.parentVersionId);
    const top = rowOf.get(branch.at(-1));
    const lane = take(top, parentRow === undefined ? rowOf.get(version.id) : parentRow - 1, parentRow === undefined ? 0 : laneOf.get(version.parentVersionId) + 1);
    branch.forEach((id) => laneOf.set(id, lane));
  }
  const nodes = versions.map((version, row) => ({
    id: version.id, row, lane: laneOf.get(version.id), parentRow: rowOf.get(version.parentVersionId) ?? null,
    parentLane: laneOf.get(version.parentVersionId) ?? null,
  }));
  return { nodes, lanes: Math.max(1, ...nodes.map(({ lane }) => lane + 1)) };
}

export const laneX = (lane) => FIRST_LANE + lane * LANE_WIDTH;
export const rowY = (row) => row * ROW_HEIGHT + ROW_HEIGHT / 2;
export const treeWidth = (lanes) => laneX(lanes - 1) + FIRST_LANE;

/** De una versión hacia abajo hasta la versión de la que parte. */
export function linePath({ lane, row, parentLane, parentRow }) {
  const [x, y, toX, toY] = [laneX(lane), rowY(row), laneX(parentLane), rowY(parentRow)];
  if (x === toX) return `M${x},${y}V${toY}`;
  const turn = toY - 36;
  return `M${x},${y}V${turn}C${x},${toY - 10} ${toX},${toY - 24} ${toX},${toY}`;
}
