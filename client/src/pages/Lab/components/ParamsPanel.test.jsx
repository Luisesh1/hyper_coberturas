import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { GUIDE, describeSource } from '../test/guide';
import { ParamsPanel } from './ParamsPanel';

vi.mock('../../../components/shared/CodeEditor', () => ({
  CodeEditor: ({ label, value, onChange }) => <textarea aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} />,
}));

const [CROSS, BREAKOUT] = GUIDE.templates.map(({ scriptSource }) => describeSource(scriptSource).params);

/** El panel con su JSON en estado, como en el editor. `seen` recibe cada cambio. */
function Panel({ initial = '{}', schema, seen = () => {} }) {
  const [value, setValue] = useState(initial);
  return <ParamsPanel value={value} schema={schema} onChange={(next) => { seen(JSON.parse(next)); setValue(next); }} />;
}

const row = (name) => screen.getByText(name, { selector: 'b' }).closest('div');

describe('ParamsPanel con lo que declara el código', () => {
  it('un campo por parámetro, con su rango y su valor inicial', () => {
    render(<Panel schema={CROSS} />);
    expect(within(row('mediaRapida')).getByText('Entero de 2 a 100 · inicial 9')).toBeTruthy();
    expect(within(row('stopPct')).getByText('De 0,2 a 10 · inicial 2')).toBeTruthy();
    expect(within(row('mediaRapida')).getByRole('textbox').value).toBe('9');
    expect(within(row('lados')).getByRole('combobox').value).toBe('ambos');
    expect(screen.queryByText(/no tiene parámetros/)).toBeNull();
  });

  it('guarda lo que vale; lo que no, lo explica y no lo guarda', () => {
    const seen = vi.fn();
    render(<Panel schema={CROSS} seen={seen} />);
    const input = within(row('mediaRapida')).getByRole('textbox');
    fireEvent.change(input, { target: { value: '12' } });
    expect(seen).toHaveBeenLastCalledWith({ mediaRapida: 12 });

    seen.mockClear();
    fireEvent.change(input, { target: { value: '500' } });
    expect(within(row('mediaRapida')).getByText('Debe ser 100 como máximo')).toBeTruthy();
    expect(input.getAttribute('aria-invalid')).toBe('true');
    fireEvent.change(input, { target: { value: '7.5' } });
    expect(within(row('mediaRapida')).getByText('Debe ser un número entero')).toBeTruthy();
    expect(seen).not.toHaveBeenCalled();
    // Al salir vuelve al último valor bueno, y dice por qué.
    fireEvent.blur(input);
    expect(input.value).toBe('12');
    expect(within(row('mediaRapida')).getByText('Debe ser un número entero: se queda en 12')).toBeTruthy();
  });

  it('admite la coma decimal, las casillas y las listas', () => {
    const seen = vi.fn();
    render(<Panel schema={{ ...CROSS, ...BREAKOUT }} seen={seen} />);
    fireEvent.change(within(row('stopPct')).getByRole('textbox'), { target: { value: '1,8' } });
    expect(seen).toHaveBeenLastCalledWith({ stopPct: 1.8 });
    fireEvent.click(within(row('breakEven')).getByRole('checkbox'));
    expect(seen).toHaveBeenLastCalledWith({ stopPct: 1.8, breakEven: false });
    fireEvent.change(within(row('lados')).getByRole('combobox'), { target: { value: 'solo largos' } });
    expect(seen).toHaveBeenLastCalledWith({ stopPct: 1.8, breakEven: false, lados: 'solo largos' });
  });

  it('lo escrito no agrupa miles: un 10 000 se lee y se cambia sin errores de un punto', () => {
    const seen = vi.fn();
    const schema = { nivel: { type: 'number', default: 10_000, min: -50_000, max: 100_000 }, velas: { type: 'integer', default: 12_000, min: 1, max: 20_000 } };
    render(<Panel schema={schema} seen={seen} />);
    const nivel = within(row('nivel')).getByRole('textbox');
    expect(nivel.value).toBe('10000');
    expect(within(row('velas')).getByRole('textbox').value).toBe('12000');
    // La pista sí puede agrupar: no se escribe en ella.
    expect(within(row('nivel')).getByText('De -50.000 a 100.000 · inicial 10.000')).toBeTruthy();
    fireEvent.change(nivel, { target: { value: '99005' } });
    expect(seen).toHaveBeenLastCalledWith({ nivel: 99_005 });
    for (const [text, value] of [['12345,5', 12_345.5], ['12345.25', 12_345.25], ['-2500', -2_500], ['0,75', 0.75]]) {
      fireEvent.change(nivel, { target: { value: text } });
      expect(seen).toHaveBeenLastCalledWith({ nivel: value });
    }
    seen.mockClear();
    for (const text of ['', '-', '1.000,5', '10.000.000', 'abc']) {
      fireEvent.change(nivel, { target: { value: text } });
      expect(within(row('nivel')).getByText('Debe ser un número')).toBeTruthy();
    }
    expect(seen).not.toHaveBeenCalled();
    fireEvent.blur(nivel);
    expect(nivel.value).toBe('0,75');
  });

  it('una opción numérica vuelve a ser un número', () => {
    const seen = vi.fn();
    render(<Panel schema={{ riesgo: { type: 'choice', default: 1, options: [1, 2.5] } }} seen={seen} />);
    fireEvent.change(within(row('riesgo')).getByRole('combobox'), { target: { value: '2.5' } });
    expect(seen).toHaveBeenLastCalledWith({ riesgo: 2.5 });
  });

  it('avisa de un valor guardado que ya no vale y de los que el código ya no tiene', () => {
    const seen = vi.fn();
    render(<Panel schema={CROSS} initial={JSON.stringify({ mediaRapida: 400, fast: 9, slow: 21 })} seen={seen} />);
    expect(within(row('mediaRapida')).getByText('El valor guardado (400) no vale: debe ser 100 como máximo')).toBeTruthy();
    expect(screen.getByText(/El código ya no tiene estos parámetros: fast, slow/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Quitarlos' }));
    expect(seen).toHaveBeenLastCalledWith({ mediaRapida: 400 });
    expect(screen.queryByText(/ya no tiene estos parámetros/)).toBeNull();
  });

  it('sin parámetros declarados lo dice; sin esquema, sigue con los valores sueltos', () => {
    const { unmount } = render(<Panel schema={{}} />);
    expect(screen.getByText('El código no declara parámetros.')).toBeTruthy();
    unmount();
    render(<Panel initial={JSON.stringify({ fast: 9 })} />);
    expect(screen.getByText('fast')).toBeTruthy();
  });
});
