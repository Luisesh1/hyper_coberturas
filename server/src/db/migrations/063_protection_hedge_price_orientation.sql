-- Orden en que una proteccion estatica/dinamica guardo los precios de sus
-- coberturas. 'volatile_usd' = USD por unidad del volatil, como cotiza
-- Hyperliquid. NULL = fila anterior: el motor dinamico solo se fia de ella si
-- el estable es token1 (ahi el orden del pool ya era USD); si no, la pausa sin
-- tocar sus coberturas. Sin valor por defecto ni relleno: la version anterior
-- del servidor puede correr sobre este esquema. Se puede repetir.
SET LOCAL lock_timeout = '10s';

ALTER TABLE protected_uniswap_pools ADD COLUMN IF NOT EXISTS hedge_price_orientation TEXT;
