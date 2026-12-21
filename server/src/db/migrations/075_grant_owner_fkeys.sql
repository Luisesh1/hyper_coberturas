-- La aplicación (concesión de agent_grants, 057) que creó una sombra o un bot (070) o
-- pidió un paso a real (072) es siempre del mismo usuario: como en 057, una clave
-- foránea compuesta (user_id, created_by_grant_id). Sin ON DELETE CASCADE: una concesión
-- con algo creado no se borra (se revoca).
--
-- Primero NOT VALID (candado breve, sin leer la tabla) y luego VALIDATE, que lee las
-- filas sin bloquear las escrituras: un bot que esté operando sigue igual. Las filas de
-- antes tienen created_by_grant_id NULL, que no se comprueba. Se puede repetir. Si un
-- bot tiene la tabla ocupada más de 10 s, falla (migration_failed) sin cambios.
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
