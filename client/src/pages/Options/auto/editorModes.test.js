import { describe, expect, it } from 'vitest';
import { initialBotForm, validateBotForm } from './botView';
import {
  EDITOR_MODES, PRESETS, applyPreset, botSummary, errorMode, expiryOf, exitOf, maxHoldHelp, maxHoldOf, presetOf, presetTags, strikeOf, trendFilterHelp,
  withExit, withExpiry, withMaxHold, withRisk, withStrike, RISK_QUANTITY_CAP,
} from './editorModes';

const base = () => ({ ...initialBotForm({ underlying: 'BTC' }), name: 'Bot', underlyings: ['BTC', 'ETH'], alertIds: [1] });

describe('editorModes', () => {
  it('tres modos: Simple, Avanzado y Presets', () => {
    expect(EDITOR_MODES.map((m) => m.label)).toEqual(['Simple', 'Avanzado', 'Presets']);
  });

  it('strike: cercano = delta 0,95, equilibrado 0,35, lejano 0,15; otro valor = sin opción', () => {
    expect(withStrike(base(), 'near').targetDelta).toBe(0.95);
    expect(strikeOf(withStrike(base(), 'far'))).toBe('far');
    expect(strikeOf({ ...base(), targetDelta: 0.35 })).toBe('mid');
    expect(strikeOf({ ...base(), targetDelta: 0.25 })).toBeNull();
    expect(strikeOf({ ...base(), targetDelta: '0.95' })).toBe('near');
  });

  it('vencimiento: fija días y rango; cualquier otra combinación = sin opción', () => {
    const f = withExpiry(base(), 'short');
    expect([f.expiryDays, f.expiryMinDays, f.expiryMaxDays]).toEqual([2, 1, 3]);
    expect(expiryOf(f)).toBe('short');
    expect(expiryOf(withExpiry(base(), 'week'))).toBe('week');
    expect(expiryOf({ ...f, expiryMaxDays: 4 })).toBeNull();
  });

  it('salida: Banda ATR o TP/SL fijo; volatilidad = sin opción', () => {
    expect(exitOf(withExit(base(), 'atr'))).toBe('atr');
    const fixed = withExit(withExit(base(), 'atr'), 'fixed');
    expect(fixed.takeProfitMode).toBe('fixed');
    expect(fixed.stopLossPct).toBe(50);
    expect(exitOf({ ...base(), takeProfitMode: 'volatility' })).toBeNull();
  });

  it('presets: aplicar y reconocer; tocar un ajuste lo vuelve personalizado', () => {
    const fast = applyPreset(base(), 'fast');
    expect(presetOf(fast)).toBe('fast');
    expect(fast).toMatchObject({ targetDelta: 0.95, expiryDays: 2, takeProfitMode: 'atr_band', tpMaxGainPct: 200 });
    const lottery = applyPreset(fast, 'lottery');
    expect(presetOf(lottery)).toBe('lottery');
    expect(lottery).toMatchObject({ targetDelta: 0.15, tpMaxGainPct: 500 });
    const swing = applyPreset(lottery, 'swing');
    expect(presetOf(swing)).toBe('swing');
    expect(swing).toMatchObject({ targetDelta: 0.35, expiryDays: 7, takeProfitMode: 'fixed', takeProfitPct: 80, stopLossPct: 50 });
    expect(presetOf(withStrike(fast, 'mid'))).toBeNull();
    expect(presetOf({ ...fast, tpMaxGainPct: 300 })).toBeNull();
  });

  it('Bot X: banda ATR con tope +100 %, 6 h máx., TP mínimo +20 % y mantiene ante la señal contraria', () => {
    const x = applyPreset({ ...base(), onOpposite: 'reverse', minTpPct: null }, 'botx');
    expect(x).toMatchObject({
      targetDelta: 0.95, expiryDays: 2, expiryMinDays: 1, expiryMaxDays: 3, takeProfitMode: 'atr_band',
      tpMaxGainPct: 100, maxHoldMinutes: 360, minTpPct: 20, onOpposite: 'ignore',
    });
    expect(presetOf(x)).toBe('botx');
    expect(presetOf({ ...x, minTpPct: 30 })).toBeNull();
    expect(presetOf({ ...x, onOpposite: 'reverse' })).toBeNull();
    // Los demás presets no fijan la señal contraria y dejan el TP mínimo vacío.
    const fast = applyPreset(x, 'fast');
    expect(fast).toMatchObject({ minTpPct: null, onOpposite: 'ignore' });
    expect(presetOf(fast)).toBe('fast');
    expect(presetOf({ ...fast, onOpposite: 'reverse' })).toBe('fast');
    expect(presetTags(PRESETS.find((p) => p.value === 'botx'), base())).toEqual([
      'Strike cercano', '1–3 días', 'Banda ATR · tope +100 %', 'Máx. 6 h en posición', 'TP mín. +20 %', 'Mantiene ante señal contraria',
    ]);
  });

  it('Dejar correr 1h ×10: banda de 1 h ×10 con tope +2000 %, sin tiempo máximo, no gira y admite 300 USDT de pérdida diaria', () => {
    const run = applyPreset({ ...base(), onOpposite: 'reverse', atrBandInterval: '15m', minTpPct: 60, maxHoldMinutes: 240 }, 'letrun');
    expect(run).toMatchObject({
      targetDelta: 0.95, expiryDays: 2, expiryMinDays: 1, expiryMaxDays: 3, takeProfitMode: 'atr_band',
      atrBandInterval: '1h', atrBandMultiplier: 10, tpMaxGainPct: 2000, maxHoldMinutes: null, minTpPct: null,
      onOpposite: 'ignore', maxDailyLossUsdt: 300,
    });
    expect(presetOf(run)).toBe('letrun');
    expect(validateBotForm({ ...run, quantity: 1, capitalUsdt: 100 })).toEqual({});
    // Cada ajuste propio forma parte del preset: tocarlo lo vuelve personalizado.
    expect(presetOf({ ...run, atrBandMultiplier: 6 })).toBeNull();
    expect(presetOf({ ...run, atrBandInterval: '15m' })).toBeNull();
    expect(presetOf({ ...run, maxDailyLossUsdt: 100 })).toBeNull();
    expect(presetOf({ ...run, onOpposite: 'reverse' })).toBeNull();
    expect(presetOf({ ...run, maxHoldMinutes: 240 })).toBeNull();
    expect(presetTags(PRESETS.find((p) => p.value === 'letrun'), base())).toEqual([
      'Strike cercano', '1–3 días', 'Banda ATR 1 h ×10 · tope +2000 %', 'Sin tiempo máximo', 'Mantiene ante señal contraria', 'Pérdida diaria máx. 300 USDT',
    ]);
    expect(botSummary(run)).toMatch(/Vende al tocar la banda ATR\.$/);
  });

  it('al salir de Dejar correr, la banda y la pérdida diaria vuelven a su valor por defecto; un ajuste del usuario se respeta', () => {
    const run = applyPreset(base(), 'letrun');
    const fast = applyPreset(run, 'fast');
    expect(fast).toMatchObject({ atrBandInterval: '1h', atrBandMultiplier: 2, maxDailyLossUsdt: 100, tpMaxGainPct: 200, maxHoldMinutes: 240 });
    expect(presetOf(fast)).toBe('fast');
    // Aunque el bot ya no coincida con el preset, lo que heredó de él se limpia.
    expect(applyPreset({ ...run, maxHoldMinutes: 60 }, 'botx')).toMatchObject({ atrBandMultiplier: 2, maxDailyLossUsdt: 100 });
    // Lo que el usuario puso a mano no se toca.
    const own = applyPreset({ ...base(), atrBandInterval: '15m', atrBandMultiplier: 3, maxDailyLossUsdt: 250 }, 'fast');
    expect(own).toMatchObject({ atrBandInterval: '15m', atrBandMultiplier: 3, maxDailyLossUsdt: 250 });
    expect(presetOf(own)).toBe('fast');
  });

  it('vender en contra: los presets salen con TP/SL fijo y los valores de venta', () => {
    const sell = { ...base(), structure: 'sell_against' };
    const fast = applyPreset(sell, 'fast');
    expect(fast).toMatchObject({ takeProfitMode: 'fixed', takeProfitPct: 50, stopLossPct: 200 });
    expect(presetOf(fast)).toBe('fast');
  });

  it('riesgo por operación: capital por entrada y la cantidad máxima sube al tope para no limitarlo', () => {
    const f = withRisk(base(), 10);
    expect(f.capitalUsdt).toBe(10);
    expect(f.quantity).toBe(RISK_QUANTITY_CAP);
    expect(withRisk({ ...base(), quantity: 5 }, 10).quantity).toBe(5);
    const cleared = withRisk(f, '');
    expect(cleared.capitalUsdt).toBe('');
    expect(cleared.quantity).toBe(RISK_QUANTITY_CAP);
  });

  it('resumen en una frase', () => {
    const f = withRisk(applyPreset(base(), 'fast'), 10);
    expect(botSummary(f)).toBe('Con cada alerta en BTC o ETH compra la opción a favor (call si es alcista, put si es bajista), cercana al precio, que vence en 1–3 días, arriesgando hasta 10 USDT. Vende al tocar la banda ATR. Cierra como máximo tras 4 h en posición.');
    const sell = applyPreset({ ...base(), structure: 'sell_against', underlyings: ['ETH'] }, 'swing');
    expect(botSummary(sell)).toMatch(/^Con cada alerta en ETH vende la opción en contra \(put si es alcista, call si es bajista\), equilibrada, que vence en ~1 semana, con la cantidad configurada\. Sale con TP \+50 % o stop −200 %\. Cierra como máximo tras 3 días en posición\.$/);
  });

  it('filtro de tendencia: apagado por defecto; activo aparece en el resumen y no rompe el preset', () => {
    const f = applyPreset(base(), 'letrun');
    expect(f.trendFilter).toBe(false);
    expect(botSummary(f)).not.toMatch(/tendencia/);
    expect(trendFilterHelp(f)).toBe('Apagado: opera todas las señales.');
    const on = { ...f, trendFilter: true };
    expect(botSummary(on)).toMatch(/Vende al tocar la banda ATR\. Opera solo a favor de la tendencia diaria \(medias de 10 y 55\)\.$/);
    expect(trendFilterHelp({ ...on, trendFastLength: 20, trendSlowLength: 100 }))
      .toBe('Señales alcistas solo con la media diaria de 20 por encima de la de 100; bajistas solo con la de 20 por debajo. La señal contra la tendencia se ignora.');
    // Cambiar de preset no toca el filtro.
    expect(applyPreset(on, 'fast').trendFilter).toBe(true);
    expect(errorMode({ trendSlowLength: 'x' }, 'simple')).toBe('advanced');
  });

  it('Dejar correr + tendencia 1D: el mismo preset con el filtro de medias diarias 10 y 55', () => {
    const trend = applyPreset({ ...base(), trendFastLength: 20, trendSlowLength: 100 }, 'lettrend');
    expect(trend).toMatchObject({
      targetDelta: 0.95, expiryDays: 2, takeProfitMode: 'atr_band', atrBandInterval: '1h', atrBandMultiplier: 10, tpMaxGainPct: 2000,
      maxHoldMinutes: null, onOpposite: 'ignore', maxDailyLossUsdt: 300, trendFilter: true, trendFastLength: 10, trendSlowLength: 55,
    });
    expect(presetOf(trend)).toBe('lettrend');
    expect(validateBotForm({ ...trend, quantity: 1, capitalUsdt: 100 })).toEqual({});
    expect(presetTags(PRESETS.find((p) => p.value === 'lettrend'), base()).at(-1)).toBe('Tendencia 1D 10/55');
    expect(botSummary(trend)).toMatch(/Opera solo a favor de la tendencia diaria \(medias de 10 y 55\)\.$/);
    // Apagar el filtro lo convierte en «Dejar correr 1h ×10»; otras medias, en personalizado.
    expect(presetOf({ ...trend, trendFilter: false })).toBe('letrun');
    expect(presetOf({ ...trend, trendSlowLength: 100 })).toBeNull();
    // «Dejar correr 1h ×10» apaga el filtro; los presets que no lo fijan lo dejan como está.
    const run = applyPreset(trend, 'letrun');
    expect(run.trendFilter).toBe(false);
    expect(presetOf(run)).toBe('letrun');
    const fast = applyPreset(trend, 'fast');
    expect(fast).toMatchObject({ trendFilter: true, atrBandMultiplier: 2, maxDailyLossUsdt: 100 });
    expect(presetOf(fast)).toBe('fast');
    expect(presetOf(applyPreset(base(), 'fast'))).toBe('fast');
  });

  it('tiempo máximo en Simple: seis opciones, otro valor = Personalizado', () => {
    expect(maxHoldOf(base())).toBe('none');
    expect(withMaxHold(base(), '4h').maxHoldMinutes).toBe(240);
    expect(withMaxHold(base(), 'none').maxHoldMinutes).toBeNull();
    expect(maxHoldOf({ ...base(), maxHoldMinutes: '1440' })).toBe('1d');
    expect(maxHoldOf({ ...base(), maxHoldMinutes: 90 })).toBeNull();
    expect(maxHoldHelp({ ...base(), maxHoldMinutes: 90 })).toBe('Personalizado: 1 h 30 min. Ajústalo en Avanzado.');
    expect(maxHoldHelp({ ...base(), takeProfitMode: 'atr_band', maxHoldMinutes: 240 })).toMatch(/4 h abierta.*se cancela el TP/);
  });

  it('cada preset fija su tiempo máximo y cambiarlo rompe la coincidencia', () => {
    expect(PRESETS.map((p) => [p.value, p.maxHoldMinutes])).toEqual([['fast', 240], ['swing', 4320], ['lottery', null], ['botx', 360], ['letrun', null], ['lettrend', null]]);
    const fast = applyPreset({ ...base(), maxHoldMinutes: 60 }, 'fast');
    expect(fast.maxHoldMinutes).toBe(240);
    expect(presetOf(fast)).toBe('fast');
    expect(presetOf({ ...fast, maxHoldMinutes: 60 })).toBeNull();
    expect(applyPreset(fast, 'lottery').maxHoldMinutes).toBeNull();
    expect(presetTags(PRESETS[0], base())).toContain('Máx. 4 h en posición');
    expect(presetTags(PRESETS[1], base())).toContain('Máx. 3 días en posición');
    expect(presetTags(PRESETS[2], base())).toContain('Sin tiempo máximo');
  });

  it('errores: a qué modo llevar al usuario para verlos', () => {
    expect(errorMode({ name: 'x' }, 'presets')).toBe('simple');
    expect(errorMode({ name: 'x' }, 'simple')).toBe('simple');
    expect(errorMode({ name: 'x', atrBandLength: 'y' }, 'simple')).toBe('advanced');
    expect(errorMode({}, 'presets')).toBe('presets');
  });
});
