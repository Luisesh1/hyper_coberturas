-- Paso a real (fase 5): lo que se enseñó y lo que se aprobó, en la misma solicitud.
--   shadow_values_json   los valores de la sombra al pedirlo (margen, stop loss, take
--                        profit, tamaño, apalancamiento): lo que ve la persona. Si la
--                        sombra cambia después, aprobar se niega.
--   approved_values_json lo que aprobó la persona, tal cual: cuenta, tamaño,
--                        apalancamiento, pérdida diaria, margen, stop loss y take profit.
-- Solo añade dos columnas sin valor por defecto: no reescribe la tabla ni toca
-- bot_instances. Las solicitudes de antes quedan con NULL y se aprueban como hasta
-- ahora. Se puede repetir.
SET LOCAL lock_timeout = '10s';

ALTER TABLE live_requests ADD COLUMN IF NOT EXISTS shadow_values_json JSONB;
ALTER TABLE live_requests ADD COLUMN IF NOT EXISTS approved_values_json JSONB;
