/** Uso de una wallet: 'hedge', 'bots' o null. Lo decide y lo comprueba el servidor. */

export const HEDGE_ACCOUNT_REASON = 'Una cuenta de coberturas no puede usarla un bot: Hyperliquid mantiene una sola posición por activo y se mezclarían.';

const LABELS = { bots: 'Para bots', hedge: 'Para coberturas' };

export const purposeLabel = (purpose) => LABELS[purpose] || 'Sin asignar';

/** Un bot puede usarla, o al menos intentarlo: al guardarlo queda reservada para bots. */
export const isUsableByBots = (account) => account?.purpose !== 'hedge';
