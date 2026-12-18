import { describe, expect, it } from 'vitest';
import { layoutTree, linePath, MAX_LANES } from './versionTree';

const tree = (...parents) => parents.map((parentVersionId, i) => ({ id: i + 1, parentVersionId })).reverse();
const lanes = (versions) => Object.fromEntries(layoutTree(versions).nodes.map(({ id, lane }) => [id, lane]));

describe('árbol de versiones', () => {
  it('una línea seguida usa un solo carril', () => {
    expect(layoutTree(tree(null, 1, 2)).lanes).toBe(1);
  });
  it('el de la maqueta: el tronco recto y cada rama a su lado', () => {
    // v3 sale de v2; v8 de v6; v9 de v4.
    const found = lanes(tree(null, 1, 2, 2, 4, 5, 6, 6, 4));
    expect([1, 2, 4, 5, 6, 7].map((id) => found[id])).toEqual([0, 0, 0, 0, 0, 0]);
    expect(found[3]).toBe(1);
    expect(found[8]).not.toBe(found[9]);
  });
  it('un padre que no consta no rompe el dibujo', () => {
    expect(layoutTree([{ id: 2, parentVersionId: 99 }, { id: 1, parentVersionId: null }]).nodes[0].parentRow).toBeNull();
  });
  it('con muchas ramas no ensancha la columna sin fin', () => {
    expect(layoutTree(tree(null, ...Array(30).fill(1))).lanes).toBeLessThanOrEqual(MAX_LANES);
  });
  it('dibuja recto en su carril y con curva entre carriles', () => {
    expect(linePath({ lane: 0, row: 0, parentLane: 0, parentRow: 1 })).toBe('M20,36V108');
    expect(linePath({ lane: 1, row: 0, parentLane: 0, parentRow: 2 })).toContain('C');
  });
});
