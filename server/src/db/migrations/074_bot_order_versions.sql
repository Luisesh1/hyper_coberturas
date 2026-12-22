-- La versión de la estrategia con la que un bot real envió cada orden (fase 5, tarea 8):
-- la gráfica etiqueta cada operación con la suya, no con la que tenga el bot ahora.
--
-- Solo añade una columna sin valor por defecto (sin reescribir la tabla ni tocar
-- ninguna fila): un bot que esté operando sigue igual, y las órdenes de antes quedan
-- sin versión conocida (NULL). Sin clave foránea: las versiones no se borran nunca
-- (052) y así no se bloquea strategy_versions. Se puede repetir. Si un bot tiene la
-- tabla ocupada más de 10 s, falla (migration_failed) sin cambios.
SET LOCAL lock_timeout = '10s';

ALTER TABLE bot_orders ADD COLUMN IF NOT EXISTS strategy_version_id INTEGER;
