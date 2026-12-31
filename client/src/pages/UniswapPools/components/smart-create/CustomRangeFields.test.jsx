import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import CustomRangeFields from './CustomRangeFields';

function Harness({ currentPrice = 1600, lower = '1520', upper = '1680' }) {
  const [lowerPrice, setLower] = useState(lower);
  const [upperPrice, setUpper] = useState(upper);
  return (
    <>
      <CustomRangeFields
        currentPrice={currentPrice}
        lowerPrice={lowerPrice}
        onLowerPriceChange={setLower}
        upperPrice={upperPrice}
        onUpperPriceChange={setUpper}
      />
      <button type="button" onClick={() => { setLower('1536'); setUpper('1664'); }}>Aplicar rango</button>
      <output>{`${lowerPrice}|${upperPrice}`}</output>
    </>
  );
}

const prices = () => screen.getByRole('status').textContent;
const usePercent = () => userEvent.click(screen.getByRole('button', { name: '% desde el precio actual' }));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('CustomRangeFields', () => {
  it('por defecto se escribe en precio y muestra el % equivalente', () => {
    render(<Harness />);
    expect(screen.getByLabelText(/Precio inferior/).value).toBe('1520');
    expect(screen.getByText('-5% desde el precio actual')).toBeTruthy();
    type(/Precio superior/, '1760');
    expect(prices()).toBe('1520|1760');
    expect(screen.getByText('+10% desde el precio actual')).toBeTruthy();
  });

  it('en % calcula los precios, con lados distintos y sin tocar el otro', async () => {
    render(<Harness />);
    await usePercent();
    expect(screen.getByLabelText(/Límite inferior/).value).toBe('-5');
    expect(screen.getByLabelText(/Límite superior/).value).toBe('5');
    type(/Límite inferior/, '-2.5');
    expect(prices()).toBe('1560|1680');
    type(/Límite superior/, '7.25');
    expect(prices()).toBe('1560|1716');
  });

  it('cambiar de forma no altera el rango', async () => {
    render(<Harness lower="1534.82123456" upper="1633.9" />);
    await usePercent();
    await userEvent.click(screen.getByRole('button', { name: 'Precio' }));
    expect(prices()).toBe('1534.82123456|1633.9');
  });

  it('conserva lo tecleado, pero se actualiza si el rango cambia por fuera', async () => {
    render(<Harness />);
    await usePercent();
    type(/Límite inferior/, '-3.333');
    expect(screen.getByLabelText(/Límite inferior/).value).toBe('-3.333');
    await userEvent.click(screen.getByRole('button', { name: 'Aplicar rango' }));
    expect(screen.getByLabelText(/Límite inferior/).value).toBe('-4');
    expect(screen.getByLabelText(/Límite superior/).value).toBe('4');
  });

  it('un % vacío o que daría un precio de cero o menos deja el límite sin definir', async () => {
    render(<Harness />);
    await usePercent();
    type(/Límite inferior/, '');
    expect(prices()).toBe('|1680');
    type(/Límite inferior/, '-100');
    expect(prices()).toBe('|1680');
  });

  it('no pierde precisión con tokens de precio muy bajo', async () => {
    render(<Harness currentPrice={0.00002} lower="0.000019" upper="0.000021" />);
    await usePercent();
    type(/Límite inferior/, '-1.25');
    expect(Number(prices().split('|')[0])).toBeCloseTo(0.00001975, 12);
  });

  it('sin precio actual solo ofrece precios absolutos', () => {
    render(<Harness currentPrice={null} />);
    expect(screen.queryByRole('button', { name: /% desde/ })).toBeNull();
    expect(screen.queryByText(/% desde/)).toBeNull();
    type(/Precio inferior/, '1500');
    expect(prices()).toBe('1500|1680');
  });
});
