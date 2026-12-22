-- La aplicación (concesión de agent_grants, 057) que creó una sombra o un bot (070) o
-- pidió un paso a real (072) es siempre del mismo usuario: como en 057, una clave
-- foránea compuesta (user_id, created_by_grant_id). Sin ON DELETE CASCADE: una concesión
-- con algo creado no se borra (se revoca).
--
-- NOT VALID y luego VALIDATE, en la misma transacción (el migrador envuelve cada archivo
-- en BEGIN/COMMIT): el candado SHARE ROW EXCLUSIVE de ADD CONSTRAINT sobre bot_instances,
-- live_requests y agent_grants dura hasta el COMMIT, así que las escrituras en esas
-- tablas esperan mientras se comprueban las filas. Es poco: corre al arrancar el servidor,
-- antes de cargar los bots, las tablas son pequeñas y las filas de antes tienen
-- created_by_grant_id NULL, que no se comprueba. Se puede repetir (no hace nada la segunda
-- vez). Si algo tiene una de las tablas ocupada más de 10 s, falla (migration_failed) sin
-- cambios.
SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bot_instances_grant_owner_fkey'
                  AND conrelid = 'bot_instances'::regclass) THEN
    ALTER TABLE bot_instances ADD CONSTRAINT bot_instances_grant_owner_fkey
      FOREIGN KEY (user_id, created_by_grant_id)
      REFERENCES agent_grants (user_id, id) ON DELETE RESTRICT NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'live_requests_grant_owner_fkey'
                  AND conrelid = 'live_requests'::regclass) THEN
    ALTER TABLE live_requests ADD CONSTRAINT live_requests_grant_owner_fkey
      FOREIGN KEY (user_id, created_by_grant_id)
      REFERENCES agent_grants (user_id, id) ON DELETE RESTRICT NOT VALID;
  END IF;
END $$;
ALTER TABLE bot_instances VALIDATE CONSTRAINT bot_instances_grant_owner_fkey;
ALTER TABLE live_requests VALIDATE CONSTRAINT live_requests_grant_owner_fkey;
