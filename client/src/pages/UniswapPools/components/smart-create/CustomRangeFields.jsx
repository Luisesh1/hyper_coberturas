import { useState } from 'react';
import { formatCompactPrice } from '../../utils/pool-formatters';
import { formatNumber } from '../../../../utils/formatters';
import { pctToPrice, priceToPct } from '../position-action/form-state';
import styles from '../SmartCreatePoolModal.module.css';

const UNITS = [
  { value: 'price', label: 'Precio' },
  { value: 'percent', label: '% desde el precio actual' },
];

function RangeLimitField({ label, unit, currentPrice, price, onPriceChange }) {
  // Lo tecleado en %, junto al precio que produjo: si el precio cambia por otra
  // vía (p. ej. «Aplicar rango»), el % se vuelve a calcular en vez de quedarse viejo.
  const [typed, setTyped] = useState(null);
  const hasPrice = Number(price) > 0;
  const pct = hasPrice && currentPrice > 0 ? priceToPct(currentPrice, Number(price)) : null;
  const isPercent = unit === 'percent';
  let pctText = pct == null ? '' : String(Number(pct.toFixed(2)));
  if (typed && typed.price === price) pctText = typed.text;

  const handlePercent = (event) => {
    const text = event.target.value;
    const next = text === '' ? 0 : pctToPrice(currentPrice, Number(text));
    // Precisión relativa: con decimales fijos, un token de $0.00002 perdería el rango.
    const nextPrice = next > 0 ? String(Number(next.toPrecision(12))) : '';
    setTyped({ text, price: nextPrice });
    onPriceChange(nextPrice);
  };

  let hint = '—';
  if (isPercent && hasPrice) hint = `= $${formatCompactPrice(Number(price))}`;
  else if (pct != null) hint = `${pct > 0 ? '+' : ''}${formatNumber(pct, 2)}% desde el precio actual`;

  return (
    <label className={styles.field}>
      <span className={styles.fieldLabel}>{label}{isPercent ? ' (%)' : ''}</span>
      <input
        type="number"
        step="any"
        value={isPercent ? pctText : price}
        onChange={isPercent ? handlePercent : (event) => onPriceChange(event.target.value)}
      />
      <span className={styles.fieldHint}>{hint}</span>
    </label>
  );
}

/**
 * Límites del rango personalizado, en precio o en % desde el precio actual.
 * El dato que se guarda es siempre el precio: el % es solo otra forma de escribirlo.
 */
export default function CustomRangeFields({
  currentPrice, lowerPrice, onLowerPriceChange, upperPrice, onUpperPriceChange, children,
}) {
  const [unit, setUnit] = useState('price');
  const priceNow = Number(currentPrice) || 0;
  const limits = [
    { label: 'Precio inferior', pctLabel: 'Límite inferior', price: lowerPrice, onPriceChange: onLowerPriceChange },
    { label: 'Precio superior', pctLabel: 'Límite superior', price: upperPrice, onPriceChange: onUpperPriceChange },
  ];

  return (
    <>
      {priceNow > 0 && (
        <div className={styles.modeToggle} role="group" aria-label="Definir el rango por">
          {UNITS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-pressed={unit === value}
              className={`${styles.modeBtn} ${unit === value ? styles.modeBtnActive : ''}`}
              onClick={() => setUnit(value)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      <div className={styles.fieldGrid}>
        {limits.map(({ label, pctLabel, price, onPriceChange }) => (
          <RangeLimitField
            key={label}
            label={unit === 'percent' ? pctLabel : label}
            unit={unit}
            currentPrice={priceNow}
            price={price}
            onPriceChange={onPriceChange}
          />
        ))}
        {children}
      </div>
    </>
  );
}
