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

## Pasos

1. Con la versión actual aún desplegada, listar los bots activos con ejecución
   nueva:
   `SELECT id, user_id, asset, status FROM bot_instances WHERE execution_profile <> 'legacy' AND status = 'active';`
2. Pausar cada uno desde la web (o la API de bots) con su posición como esté.
   Pausar no cierra la posición: su SL/TP sigue en Hyperliquid.
3. Revisar en Hyperliquid las órdenes de esas cuentas. Una salida parcial
   (TP reduce-only más pequeño que la posición) sigue puesta, y la versión
   anterior no la gestionará. Decidir con el dueño del bot si se deja o se quita.
4. Desplegar la versión anterior.
5. No reactivar esos bots hasta volver a una versión que conozca su ejecución.
   En la anterior a 3f0c1b0 se verían como bots normales: reactivarlos los
   operaría como `legacy`.

## Al volver a una versión actual

- Los bots que la versión anterior dejó en error por una ejecución desconocida
  se reactivan a mano tras revisarlos.
- La migración 061 no se deshace al volver atrás: sus columnas
  (`strategy_state_json`, `sizing_mode`, `pct_equity`) son nuevas y con valores
  por defecto, y la versión anterior no las usa.

## Volver a una versión anterior a los límites de los bots (migración 073)

**Cuándo:** antes de desplegar una versión del servidor anterior a la que
introdujo los límites de los bots reales (commit 3e5c82f, `feat(bots): enforce
trading limits`; migración 073).

**Por qué:** una versión que conoce `parity` pero no 073 evalúa estos bots como
cualquier otro y no lee `max_size_usd`, `max_leverage` ni `max_daily_loss_usd`.
Esos límites los aprobó la persona al pasar el bot a dinero real: sin ellos, el
bot podría abrir con más tamaño, más apalancamiento o más pérdida del día de lo
aprobado. Además, la versión anterior a 072 tampoco exige los requisitos del
Laboratorio (pruebas, sombra, cuenta) para activar un bot.

**Pasos:**

1. Con la versión actual aún desplegada, listar los bots activos con límites:
   `SELECT id, user_id, asset, status FROM bot_instances WHERE status = 'active' AND (max_daily_loss_usd IS NOT NULL OR max_size_usd IS NOT NULL OR max_leverage IS NOT NULL);`
   (los paréntesis importan: sin ellos saldrían también bots en pausa).
2. Pausar cada uno desde la web. Pausar no cierra la posición: su SL/TP sigue
   en Hyperliquid.
3. Desplegar la versión anterior.
4. No reactivar esos bots hasta volver a una versión con 073 (o posterior). En
   la anterior se verían como bots normales y operarían sin sus límites.

**Al volver a una versión actual:** la migración 073 no se deshace al volver
atrás (columnas nuevas, sin valor por defecto, que la versión anterior no lee).
Los bots pausados se reactivan a mano. Un bot creado mientras tanto con la
versión anterior no tiene excepción ni límites: para activarlo de nuevo tendrá
que cumplir los requisitos o llevar un motivo (falla cerrado).
