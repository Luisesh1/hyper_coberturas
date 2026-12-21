# Volver a una versión anterior con bots `parity`

**Cuándo:** antes de desplegar una versión del servidor anterior a la que
introdujo la ejecución `parity` (commit 3f0c1b0, `feat(bots): execute shared
intents`), o anterior a la que introdujo una ejecución nueva que tengan los bots.

## Por qué

- Las versiones anteriores a 3f0c1b0 no leen `bot_instances.execution_profile`:
  operarían un bot `parity` como `legacy`. Eso cambia lo que hace sin que nadie
  lo haya aceptado:
  - un bot con tamaño en % del capital operaría el importe fijo guardado
    (`size`);
  - el SL/TP saldría del cierre de la vela, no del precio medio;
  - las órdenes de salida parcial que sigan en Hyperliquid no las conocería.
- Desde esta versión, el servidor no evalúa ni deja editar un bot cuya ejecución
  no conoce: lo deja en error (`execution_profile_unknown`) y no toca sus órdenes.
  Eso protege las vueltas atrás **futuras**, pero no las que van a una versión
  anterior a esta.

## El interruptor `BOTS_PARITY_ENABLED`

- Apagado (por defecto, cualquier valor que no sea exactamente `true`):
  - crear o guardar un bot no lo pasa a `parity`: queda `legacy`, como antes;
  - el tamaño en % del capital no se acepta;
  - un bot que ya sea `parity` no se puede activar (`403 BOT_PARITY_DISABLED`).
    Los que ya estuvieran activos se cargan, protegen y pausan igual;
  - el laboratorio (backtests, barridos, walk-forward) funciona igual.
- Se enciende solo después de pasar las comprobaciones de testnet
  (`server/src/scripts/lab-testnet-checks.js`, todas en verde).
- Apagarlo es la primera vuelta atrás, sin redesplegar código: ningún bot más
  pasa a `parity` y los `parity` pausados no se reactivan. Los activos siguen
  hasta que se pausen (pasos 1 y 2).

## Pasos

1. Con la versión actual aún desplegada, listar todos los bots con ejecución
   nueva que no estén archivados (los pausados también: la versión anterior los
   operaría como `legacy` si alguien los reactiva):
   `SELECT id, user_id, asset, status FROM bot_instances WHERE execution_profile <> 'legacy' AND archived_at IS NULL ORDER BY status, id;`
2. Pausar cada uno de los activos desde la web (o la API de bots) con su
   posición como esté. Pausar no cierra la posición: su SL/TP sigue en Hyperliquid.
3. Cancelar desde el laboratorio los barridos y walk-forward que estén en cola o
   en marcha. La versión anterior ejecuta las pruebas de entrenamiento de un
   walk-forward pero no añade sus pruebas de test: el experimento acabaría
   «completado» sin ellas, y al volver a esta versión se le añadirían a un
   experimento ya completado. Para verlos:
   `SELECT id, user_id, kind, status FROM experiments WHERE kind <> 'single' AND status IN ('pending', 'running');`
4. Revisar en Hyperliquid las órdenes de esas cuentas. Una salida parcial
   (TP reduce-only más pequeño que la posición) sigue puesta, y la versión
   anterior no la gestionará. Decidir con el dueño del bot si se deja o se quita.
5. Desplegar la versión anterior.
6. No reactivar esos bots hasta volver a una versión que conozca su ejecución.
   En la anterior a 3f0c1b0 se verían como bots normales: reactivarlos los
   operaría como `legacy`.

## Al volver a una versión actual

- Los bots que la versión anterior dejó en error por una ejecución desconocida
  se reactivan a mano tras revisarlos.
- La migración 061 no se deshace al volver atrás: sus columnas
  (`strategy_state_json`, `sizing_mode`, `pct_equity`) son nuevas y con valores
  por defecto, y la versión anterior no las usa.
