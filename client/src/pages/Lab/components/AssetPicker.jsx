import { useId, useMemo, useState } from 'react';
import ui from '../Lab.module.css';
import { PORTFOLIO_ASSETS, cleanPortfolioAsset } from '../lib/portfolio';
import styles from './Portfolio.module.css';

const POPULAR = ['BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'DOGE', 'BNB', 'AVAX'];
const SHOWN = 8;
// La misma regla que el servidor para el nombre de un activo.
const ASSET_NAME = /^[A-Za-z0-9:@_./-]{1,40}$/;

/** Los perpetuos de Hyperliquid del catálogo, por símbolo. Los `dex:ACTIVO` no están: se escriben. */
export const hyperliquidAssets = (catalog) => new Map((catalog?.assets || [])
  .filter(({ datasource }) => datasource === 'hyperliquid')
  .map((asset) => [asset.symbol, asset]));

/**
 * Los activos de una cartera, como botones grandes que se marcan y desmarcan. Sin buscar,
 * los elegidos, los de la estrategia y los más conocidos; buscando, los de Hyperliquid
 * que coinciden y, si no está, el escrito tal cual (el servidor lo comprueba al lanzar):
 * así se eligen los `dex:ACTIVO`, que el catálogo no trae. `catalog`: un useRequest.
 */
export function AssetPicker({ value, onChange, catalog, suggested = [], error }) {
  const searchId = useId();
  const countId = useId();
  const [query, setQuery] = useState('');
  const known = useMemo(() => hyperliquidAssets(catalog.data), [catalog.data]);
  const isFull = value.length >= PORTFOLIO_ASSETS.max;
  const text = query.trim();

  const shown = useMemo(() => {
    if (!text) {
      const base = [...value, ...suggested.filter((asset) => asset !== '*').map(cleanPortfolioAsset), ...POPULAR];
      return [...new Set(base)].slice(0, Math.max(SHOWN, value.length));
    }
    const needle = text.toLowerCase();
    const matches = [...known.values()]
      .filter(({ symbol, name }) => symbol.toLowerCase().includes(needle) || (name || '').toLowerCase().includes(needle))
      .sort((a, b) => Number(!a.symbol.toLowerCase().startsWith(needle)) - Number(!b.symbol.toLowerCase().startsWith(needle)))
      .map(({ symbol }) => symbol)
      .slice(0, 12);
    // Lo escrito se ofrece tal cual solo si puede ser un activo y no es ya uno de la lista
    // con otras mayúsculas («Btc» es BTC; «kpepe», kPEPE).
    const typed = cleanPortfolioAsset(text);
    const same = (symbol) => symbol.toLowerCase() === typed.toLowerCase();
    if (!ASSET_NAME.test(typed) || matches.some(same) || value.some(same)) return matches.length ? matches : value.filter(same);
    return [...matches, typed];
  }, [text, value, suggested, known]);
  const typedIsInvalid = Boolean(text) && !ASSET_NAME.test(cleanPortfolioAsset(text));

  const toggle = (asset) => {
    if (value.includes(asset)) onChange(value.filter((item) => item !== asset));
    else if (!isFull) onChange([...value, asset]);
  };
  const subtitle = (asset) => {
    const meta = known.get(asset);
    if (meta?.maxLeverage) return `Perpetuo · hasta ${meta.maxLeverage}x`;
    if (meta) return 'Perpetuo';
    if (asset.includes(':')) return `${asset.split(':')[0]} · otro mercado de Hyperliquid`;
    return catalog.isLoading ? 'Perpetuo' : 'Se comprueba al lanzar';
  };

  return (
    <div className={ui.stack}>
      <label className={ui.field} htmlFor={searchId}>
        <span>Buscar en Hyperliquid</span>
        <input
          id={searchId} className={ui.input} type="search" value={query} placeholder="BTC, ETH, xyz:SP500…" autoComplete="off" autoCapitalize="characters"
          aria-describedby={countId} onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      <div className={styles.picker} role="group" aria-label="Activos de la cartera" aria-describedby={countId}>
        {shown.map((asset) => {
          const isOn = value.includes(asset);
          return (
            <button
              key={asset} type="button" className={styles.asset} aria-pressed={isOn} disabled={!isOn && isFull}
              onClick={() => toggle(asset)}
            >
              <span className={styles.assetName}><span aria-hidden="true">{isOn ? '✓' : '+'}</span> {asset}</span>
              {/* Un espacio de verdad: sin él, el nombre accesible junta «A1» y «Se comprueba…» («A1Se…») */}
              {/* donde el lector no toma las dos líneas como bloques (jsdom 27, algunos lectores). */}
              {' '}
              <span className={styles.assetSub}>{subtitle(asset)}</span>
            </button>
          );
        })}
      </div>
      <p id={countId} className={error ? ui.error : ui.muted} aria-live="polite">
        {error ? `${error}. ` : ''}{value.length} {value.length === 1 ? 'elegido' : 'elegidos'} · de {PORTFOLIO_ASSETS.min} a {PORTFOLIO_ASSETS.max}
        {isFull && '. Para elegir otro, quita uno.'}
      </p>
      {typedIsInvalid && <p className={ui.muted}>«{text}» no puede ser un activo: solo letras, cifras y : @ _ . / -, sin espacios.</p>}
      {catalog.error && <p className={ui.muted}>No se ha podido leer la lista de Hyperliquid: escribe el activo y elígelo igual.</p>}
    </div>
  );
}
