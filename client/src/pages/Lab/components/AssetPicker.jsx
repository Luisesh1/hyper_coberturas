import { useId, useMemo, useState } from 'react';
import ui from '../Lab.module.css';
import { PORTFOLIO_ASSETS, cleanPortfolioAsset } from '../lib/portfolio';
import { SOURCE_EXAMPLES, SOURCE_LABELS, cleanAsset } from '../lib/runConfig';
import styles from './Portfolio.module.css';

const POPULAR = {
  hyperliquid: ['BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'DOGE', 'BNB', 'AVAX'],
  binance: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT', 'DOGEUSDT', 'ADAUSDT', 'AVAXUSDT'],
  yahoo: ['^NDX', '^GSPC', 'GC=F', 'CL=F', 'NVDA', 'AAPL', 'TSLA', 'EURUSD=X'],
};
const SHOWN = 8;
// La misma regla que el servidor para el nombre de un activo. Yahoo usa ^ y =.
const ASSET_NAME = /^[A-Za-z0-9:@_./^=-]{1,40}$/;

/** Los activos de una fuente en el catálogo, por símbolo. */
export const sourceAssets = (catalog, datasource) => new Map((catalog?.assets || [])
  .filter((asset) => asset.datasource === datasource)
  .map((asset) => [asset.symbol, asset]));

/** Los perpetuos de Hyperliquid del catálogo, por símbolo. Los `dex:ACTIVO` no están: se escriben. */
export const hyperliquidAssets = (catalog) => sourceAssets(catalog, 'hyperliquid');

/** Solo en Hyperliquid hay `dex:ACTIVO`, con el mercado en minúsculas. */
const cleanFor = (datasource) => (datasource === 'hyperliquid' ? cleanPortfolioAsset : cleanAsset);

/**
 * Los activos de una cartera, como botones grandes que se marcan y desmarcan. Sin buscar,
 * los elegidos, los de la estrategia y los más conocidos; buscando, los de la fuente
 * elegida (`datasource`) que coinciden y, si no está, el escrito tal cual (se comprueba al
 * lanzar o al pedir sus velas): así se eligen los `dex:ACTIVO` y lo que el catálogo no
 * trae. `catalog`: un useRequest.
 */
export function AssetPicker({ value, onChange, catalog, suggested = [], error, datasource = 'hyperliquid' }) {
  const searchId = useId();
  const countId = useId();
  const [query, setQuery] = useState('');
  const known = useMemo(() => sourceAssets(catalog.data, datasource), [catalog.data, datasource]);
  const clean = cleanFor(datasource);
  const isOwn = datasource === 'hyperliquid';
  const sourceName = SOURCE_LABELS[datasource];
  const isFull = value.length >= PORTFOLIO_ASSETS.max;
  const text = query.trim();

  const shown = useMemo(() => {
    if (!text) {
      // Los de la estrategia son nombres de Hyperliquid: en otra fuente no se sugieren.
      const base = [...value, ...(isOwn ? suggested.filter((asset) => asset !== '*').map(clean) : []), ...POPULAR[datasource]];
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
    const typed = clean(text);
    const same = (symbol) => symbol.toLowerCase() === typed.toLowerCase();
    if (!ASSET_NAME.test(typed) || matches.some(same) || value.some(same)) return matches.length ? matches : value.filter(same);
    return [...matches, typed];
  }, [text, value, suggested, known, clean, isOwn, datasource]);
  const typedIsInvalid = Boolean(text) && !ASSET_NAME.test(clean(text));

  const toggle = (asset) => {
    if (value.includes(asset)) onChange(value.filter((item) => item !== asset));
    else if (!isFull) onChange([...value, asset]);
  };
  const subtitle = (asset) => {
    const meta = known.get(asset);
    if (!isOwn) return (meta?.name && meta.name !== asset ? meta.name : null) || (meta ? sourceName : 'Se comprueba al pedir sus velas');
    if (meta?.maxLeverage) return `Perpetuo · hasta ${meta.maxLeverage}x`;
    if (meta) return 'Perpetuo';
    if (asset.includes(':')) return `${asset.split(':')[0]} · otro mercado de Hyperliquid`;
    return catalog.isLoading ? 'Perpetuo' : 'Se comprueba al lanzar';
  };

  return (
    <div className={ui.stack}>
      <label className={ui.field} htmlFor={searchId}>
        <span>Buscar en {sourceName}</span>
        <input
          id={searchId} className={ui.input} type="search" value={query} placeholder={SOURCE_EXAMPLES[datasource]} autoComplete="off" autoCapitalize="characters"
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
      {typedIsInvalid && <p className={ui.muted}>«{text}» no puede ser un activo: solo letras, cifras y : @ _ . / ^ = -, sin espacios.</p>}
      {catalog.error && <p className={ui.muted}>No se ha podido leer la lista de {sourceName}: escribe el activo y elígelo igual.</p>}
    </div>
  );
}
