import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { VersionDiff } from './VersionDiff';

const line = (type, text) => ({ type, line: text });
const same = (count, prefix = 'igual') => Array.from({ length: count }, (_, i) => line('same', `${prefix} ${i}`));
const rows = (container) => [...container.querySelectorAll('[data-line]')];
const show = (diff) => render(<VersionDiff diff={{ source: [], params: [], indicators: [], ...diff }} />).container;

describe('VersionDiff', () => {
  it('marca cada línea con texto, no solo con color, y resume los cambios', () => {
    const container = show({ source: [line('same', 'a'), line('removed', 'b'), line('added', 'c'), line('added', 'd')] });
    expect(rows(container).map((row) => row.textContent)).toEqual(['a', '−Quitada: b', '+Añadida: c', '+Añadida: d']);
    expect(screen.getByText('2 líneas nuevas, 1 quitada')).toBeTruthy();
  });

  it('pliega las líneas iguales, salvo dos de contexto, y se pueden abrir', async () => {
    const container = show({ source: [...same(10, 'x'), line('added', 'nuevo'), ...same(10, 'y')] });
    expect(rows(container).map((row) => row.textContent)).toEqual(['x 8', 'x 9', '+Añadida: nuevo', 'y 0', 'y 1']);
    await userEvent.click(screen.getAllByRole('button', { name: /8 líneas iguales/ })[0]);
    expect(rows(container)).toHaveLength(13);
  });

  it('un texto entero en una sola entrada se reparte en líneas y solo se dibuja una parte', async () => {
    const text = (word) => Array.from({ length: 60_000 }, (_, i) => `${word} ${i}`).join('\n');
    const container = show({ source: [line('removed', text('antes')), line('added', text('después'))] });
    const drawn = rows(container);
    expect(drawn.length).toBeLessThanOrEqual(400);
    expect(drawn[1].textContent).toBe('−Quitada: antes 1');
    expect(drawn.some((row) => row.textContent === '+Añadida: después 0')).toBe(true);
    expect(screen.getByText('60,000 líneas nuevas, 60,000 quitadas')).toBeTruthy();
    await userEvent.click(screen.getAllByRole('button', { name: /Mostrar 200 líneas más/ })[0]);
    expect(rows(container).length).toBeGreaterThan(drawn.length);
    expect(rows(container).length).toBeLessThan(900);
  });

  it('con miles de cambios sueltos tampoco los dibuja todos', async () => {
    const source = Array.from({ length: 9_000 }, (_, i) => line(i % 2 ? 'same' : 'added', `l${i}`));
    const container = show({ source });
    expect(rows(container).length).toBeLessThanOrEqual(400);
    await userEvent.click(screen.getByRole('button', { name: /Mostrar más cambios/ }));
    expect(rows(container).length).toBeGreaterThan(400);
  });

  it('corta las líneas larguísimas y lo dice', () => {
    const container = show({ source: [line('added', 'z'.repeat(900_000))] });
    expect(rows(container)[0].textContent.length).toBeLessThan(1_000);
    expect(screen.getByText(/caracteres más/)).toBeTruthy();
  });

  it('enseña parámetros e indicadores que cambian', () => {
    show({
      params: [{ key: 'stop', type: 'changed', before: 1, after: 2 }, { key: 'lado', type: 'added', after: 'long' }, { key: 'viejo', type: 'removed', before: true }],
      indicators: [{ slug: 'sqz', type: 'changed', source: [line('added', 'n')] }],
    });
    expect(screen.getByText('El código no cambia.')).toBeTruthy();
    expect(screen.getByText('stop').closest('li').textContent).toBe('stopAntes 1, ahora 2');
    expect(screen.getByText('lado').closest('li').textContent).toBe('ladoNuevo: "long"');
    expect(screen.getByText('viejo').closest('li').textContent).toBe('viejoQuitado (era true)');
    expect(screen.getByRole('heading', { name: /@sqz/ })).toBeTruthy();
  });

  it('si todo es igual lo dice', () => {
    show({});
    expect(screen.getByText('Las dos versiones son iguales.')).toBeTruthy();
  });
});
