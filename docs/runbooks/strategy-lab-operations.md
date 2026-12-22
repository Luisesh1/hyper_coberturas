# Laboratorio de estrategias: operación (sombras y paso a real)

Cómo funciona en producción lo que llega con la fase 5 (sombras, requisitos,
paso a real, límites) y qué hacer cuando algo va mal. Lo de antes de desplegar
está en `strategy-lab-4-predeploy.md`, las vueltas atrás de código en
`bots-parity-rollback.md` y las aplicaciones conectadas por MCP en
`strategy-lab-mcp.md`.

Regla de todo lo de aquí: **un límite o un interruptor solo frena** (reduce,
pausa o bloquea). Nada de lo que se describe abre ni aumenta una posición, y
ninguna migración para un bot que esté en marcha.

## 1. Sombras

- Una sombra es una fila de `bot_instances` con `mode = 'shadow'`. Sigue velas en
  vivo con dinero simulado (`shadow_equity_usd`). **No tiene cuenta**
  (`hyperliquid_account_id` NULL) ni envía órdenes.
- La inicia la persona en Laboratorio › Despliegue, o una aplicación con
  `start_shadow` (MCP, permiso `research`). Como mucho `lab_policy.max_active_shadows`
  activas por persona (5 por defecto), contando las suyas y las de sus aplicaciones.
- Evidencia que cuenta (`shadowEvidence`): días activos hasta la última vela
  procesada, menos los huecos, y operaciones cerradas. Los huecos no cuentan, ni lo
  que se operó durante ellos:
  - `source_missing`: Hyperliquid ya no tiene esa vela (guarda unas 5.000 por
    temporalidad);
  - `market_silent`: más de 6 h (o 240 velas) seguidas sin velas publicadas. La
    sombra lo avisa (`warning`): el mercado puede estar parado o retirado;
  - `filled_mismatch` / `filled_unverified`: una vela plana que se dio por buena y
    luego no coincidió, o no llegó a publicarse.
- Si falta el funding de alguna hora con la posición abierta,
  `funding.complete = false` y esa sombra **no cuenta** para pasar a real.
- Una estrategia legacy que pide abrir con `sizeMultiplier` > 1 no abre en sombra (si
  era darse la vuelta, solo cierra), igual que el bot real, que no pasa del tamaño
  máximo aprobado. La sombra lo avisa (`warning`) con el multiplicador y la vela.
  Los bots legacy de antes, sin límites, siguen abriendo con el multiplicador.
- Detenerla (web o `stop_shadow`) conserva todo como evidencia. Una aplicación solo
  detiene las que inició ella (`created_by_grant_id`); las de la persona o de otra
  aplicación dan `SHADOW_NOT_STARTED_BY_APP` (403). Si la detuvo una aplicación,
  queda `stoppedBy` con su nombre y la tarjeta dice «La detuvo «App»».
- Ver cómo van: la pestaña Despliegue, o `get_shadows` (MCP, permiso `read`). Las
  dos van por páginas en la base (`GET /api/lab/shadows?strategyId&cursor&limit`, de
  la más nueva a la más antigua) y **sin leer** las operaciones cerradas ni el `state`
  de la estrategia: lo que cerró y lo que cuenta como evidencia sale de
  `shadow_state_json.tradesSummary`, que se actualiza al cerrar una operación o al
  cambiar los huecos. El requisito de sombra lee solo las de esa versión, activo y
  temporalidad.
- Detenidas a la vista: como mucho 30 por persona y 10 por aplicación. Al detener
  otra, las más antiguas se archivan solas (`archived_at`; no se borra nada), menos
  las que tienen una solicitud pendiente. La persona también puede archivar una
  detenida desde Despliegue (`POST /api/lab/shadows/:id/archive`, solo con la sesión
  web). Archivar solo la oculta: sigue contando para el requisito de sombra
  (`listForGate` incluye las archivadas), así que pasar de 30 no quita la prueba.

Consultas útiles (solo lectura):

```sql
SELECT id, user_id, asset, timeframe, status, runtime_state, last_candle_at
  FROM bot_instances WHERE mode = 'shadow' AND archived_at IS NULL ORDER BY status, id;
SELECT id, shadow_state_json->'warning' AS warning, jsonb_array_length(COALESCE(shadow_state_json->'gaps', '[]')) AS gaps
  FROM bot_instances WHERE mode = 'shadow' AND status = 'active';
```

## 2. Requisitos para pasar a real (gates)

Los calcula `server/src/services/lab/gates.service.js` con `lab_policy`. Se
comprueban al pedir, **otra vez al aprobar** y otra vez al activar
(`live-gates.js`), siempre con los datos de ese momento.

| Requisito | Qué pide (por defecto) | ¿Admite excepción? |
|---|---|---|
| Backtest | La última prueba **simple** válida de esa versión, activo y temporalidad (los barridos no la desplazan): ≥ 30 operaciones, ≥ 60 días, de hace ≤ 30 días, y **su último 30 % con neto > 0**. Si un barrido **terminado** reservó un tramo al final de esa prueba que cubre ≥ 30 % de ella, ese tramo también tiene que ser > 0 (un barrido solo endurece; cancelados, fallidos o tramos en otro sitio no cuentan). Cuentan los barridos de esa versión y los de otra cuya combinación probada es esta versión: la que sale de «Crear versión» hereda el tramo. | Sí |
| Sombra | Una sombra de esa versión con ≥ 14 días activos y ≥ 10 operaciones cerradas, con el funding completo. | Sí |
| Cuenta | Cuenta con uso «Bots»; sin coberturas, protecciones ni orquestadores vivos en su wallet; sin otro bot activo (o parado con posición u órdenes) en ese activo. | **Nunca** |

Un bot real que ya está activo en una cuenta **sin** el uso «Bots» (de antes del
Laboratorio, o porque se le quitó la marca) sigue operando: nada lo para. Pero tras
una pausa (de la persona o del sistema) no se puede volver a activar hasta marcar la
cuenta «Bots». La tarjeta del bot en Despliegue lo avisa.

`lab_policy` la cambia solo un superusuario (`PUT /api/lab/policy`). Cada cambio
queda en `lab_policy_changes`, que solo admite añadir.

## 3. Aprobar el paso a real

1. La persona (o una aplicación con `propose_live`, permiso `propose`) pide el paso a
   real desde una sombra. Queda una solicitud `pending` en `live_requests`, una por
   sombra, válida 7 días.
2. **Solo la persona con su sesión web** la aprueba (`requireWebSession`; con un token
   de aplicación, 401). Elige cuenta, tamaño, apalancamiento y pérdida diaria máxima,
   y ve y confirma el margen, el stop loss y el take profit (de partida, los de la
   sombra). Sin stop loss, la hoja lo avisa y pide otra casilla; el servidor exige
   `acceptNoStopLoss: true` (400 si falta).
   - La solicitud guarda los valores de la sombra al pedirla (`shadow_values_json`,
     migración 077) y lo aprobado (`approved_values_json`). Si la sombra cambió de
     margen, SL, TP, tamaño o apalancamiento desde entonces, aprobar da 409
     `LIVE_REQUEST_SHADOW_CHANGED` (con `details.changed`) y no crea nada: rechazarla
     y volver a pedirla. Las solicitudes de antes de la 077 no tienen esos valores y
     se aprueban como hasta ahora.
3. Al aprobar, en una transacción: se vuelven a comprobar los requisitos y se crea el
   bot real **en borrador, sin posición**, con la ejecución nueva y la decisión
   `real` (o `excepcion`). Aprobar dos veces da el mismo bot.
4. Activarlo es otro paso, que comprueba todo de nuevo y necesita
   `BOTS_LIVE_ACTIVATION_ENABLED=true` (en testnet no hace falta).

- Con la ejecución nueva apagada (`BOTS_PARITY_ENABLED` distinto de `true`), aprobar
  no crea el bot y lo dice. La sombra y la solicitud siguen.
- Rechazar pide un motivo. Una aplicación no puede volver a pedir la misma versión,
  activo y temporalidad durante 24 h después de un rechazo: recibe 409
  `LIVE_REQUEST_RECENTLY_REJECTED` con el motivo. La persona sí puede.
- Topes: 10 pendientes vigentes por persona y 3 por aplicación (409
  `LIVE_REQUESTS_FULL`); una aplicación espera 1 min entre una solicitud nueva y la
  siguiente (429 `LIVE_REQUEST_COOLDOWN`, con `retryAt`). Repetir una pendiente
  devuelve la que hay y los requisitos de hace menos de 1 min.
- Comprobar requisitos (`GET /api/lab/gates` y `propose_live`) tiene un cupo de 30 por
  minuto y persona, común a la web y sus aplicaciones (429 `RATE_LIMITED`).

### La contraseña, otra vez

Aprobar el paso a real, activar un bot (también reanudarlo), crear un bot con el
motivo de una excepción y subir los máximos de un bot piden la contraseña de la
persona en esa misma petición (`password`; `server/src/middleware/confirm-password.js`).

- Va después de `requireWebSession`: un token de aplicación da 401 antes de mirarla.
- Sin ella, 400 `PASSWORD_REQUIRED`; mal, 403 `PASSWORD_WRONG` (no 401: la web
  cerraría la sesión). 5 fallos en 15 min bloquean a esa persona 15 min (429
  `PASSWORD_LOCKED`, con `retryAt`). El contador está en memoria: reiniciar el
  servidor lo vacía.
- Se quita del cuerpo antes de validar y no se anota en ningún log. En la web no se
  guarda en los borradores.

## 4. Excepciones (waivers)

- Si no se cumplen backtest o sombra, la persona puede aprobar o activar dando un
  motivo de **al menos 20 caracteres visibles**. Queda como decisión `excepcion`
  (en Despliegue se ve con marca de aviso, no con ✓) y en `bot_gate_exemptions`.
- El requisito de cuenta no admite excepción.
- La excepción vale para esa versión, ese activo y esa temporalidad. Al cambiar
  cualquiera de los tres, el bot la pierde.
- Los bots que existían antes del Laboratorio tienen `pre_lab` (migración 072): siguen
  operando como siempre mientras no cambien de versión, activo o temporalidad.

```sql
SELECT e.bot_id, e.reason, e.version_id, e.asset, e.timeframe, d.reason AS motivo
  FROM bot_gate_exemptions e LEFT JOIN strategy_decisions d ON d.id = e.decision_id
 ORDER BY e.id DESC LIMIT 50;
```

## 5. Límites de un bot real

Los fija la persona al aprobar (`max_size_usd`, `max_leverage`,
`max_daily_loss_usd`; migración 073). Lógica en `server/src/services/lab/risk-limits.js`.

- **Solo impiden abrir.** Reducir, cerrar y proteger (SL/TP) siempre se permite.
- Pérdida del día: realizado (neto de comisiones) + abierto desde las 00:00 UTC. Al
  llegar a la máxima no abre hasta el día siguiente. Si no se puede calcular, tampoco
  abre (falla cerrado).
- Tamaño en % del capital (solo con la ejecución nueva y estrategias v2): si falta el
  valor de la cuenta o no es un número, no abre y queda anotado (falla cerrado).
- Al editar o duplicar el bot no se pueden poner por encima: 400 con el máximo y
  «Pedir más» (`assertWithinApproved` en `bots.service.js`); tampoco tamaño en % del
  capital. El formulario de Bots enseña los máximos junto a los campos.
- **Pedir más** (botón en Bots): otra solicitud en `live_requests`, `kind = 'raise'`
  (migración 078), con el bot en `bot_id` y los máximos de ahora en
  `shadow_values_json`. Solo la persona con su sesión web la pide
  (`POST /api/lab/bots/:id/raise-requests`) y la aprueba con su contraseña
  (`POST /api/lab/live-requests/:id/approve-raise`). Al aprobar, en una transacción:
  si los máximos, el activo o la temporalidad del bot cambiaron, 409
  `LIVE_REQUEST_BOT_CHANGED` (el apalancamiento máximo se mira con el activo de ahora); se
  vuelven a comprobar los requisitos del bot (sin excepción nueva; vale la que ya
  tenga); se ponen los máximos pedidos tal cual y queda la decisión `real` con el
  antes y el después. El tamaño del bot no cambia: se sube después en el formulario.
  Una pendiente por bot: pedir otra deja la anterior caducada. No salen en la lista
  de pasos a real (`GET /api/lab/live-requests`); se rechazan igual que ellas.
- Los bots de antes no tienen límites.
- Cada rechazo queda en los detalles de la ejecución del bot (`bot_runs`).

## 6. El interruptor de la ejecución nueva (`BOTS_PARITY_ENABLED`)

Detalle completo en `bots-parity-rollback.md`, «El interruptor» y «Encender la
ejecución nueva». En resumen:

- Por defecto, apagado. Apagado: nada pasa a la ejecución nueva, no se acepta el
  tamaño en % del capital, un bot `parity` no se activa y **aprobar no crea bots**.
  La pantalla de Bots lo sabe por `GET /api/bots/config` (`{ parityEnabled }`) y
  entonces no ofrece «% del capital» ni dice que los bots nuevos usen la ejecución
  nueva.
- Encenderlo es un acto deliberado. El despliegue se para con
  `BOTS_PARITY_ENABLED=true` salvo que el `.env` de la raíz lleve también
  `BOTS_PARITY_ACK=testnet-ok-AAAA-MM-DD`. Lo pone **la persona responsable de
  producción que pasó ella misma las comprobaciones de testnet**, y solo con todas
  en verde.
- Apagarlo es la primera vuelta atrás, sin redesplegar código. **No para** los bots
  `parity` que ya estén activos: hay que pausarlos (§ 8).

## 7. Comprobaciones en testnet

`server/src/scripts/lab-testnet-checks.js`, **solo testnet**: se niega a empezar con
cualquier otra URL, y lee la clave solo de un archivo `chmod 600` fuera del repo.
Modo de uso en la cabecera del script.

| Comprobación | Estado |
|---|---|
| 1, 2, 3 y 12 (fase 4: órdenes, salidas parciales, SL/TP desde el precio medio) | Hay que pasarlas antes de encender el interruptor. |
| `sltp` (¿sigue vivo un SL/TP tras cerrar por señal?) | Igual. |
| **Tarea 5 de la fase 5: SL/TP huérfanos en testnet** | **No está hecha.** No se ha comprobado en testnet qué pasa con un SL/TP que queda huérfano (bot parado, archivado o con la posición cerrada a mano). Hasta hacerla, revisar a mano en Hyperliquid las órdenes de la cuenta tras parar o archivar un bot real. |

## 8. Vuelta atrás

De menos a más:

1. **Parar el paso a real sin tocar nada en marcha:** `BOTS_LIVE_ACTIVATION_ENABLED=false`.
   No se activa ningún bot más; los activos siguen.
2. **Ninguna ejecución nueva más:** `BOTS_PARITY_ENABLED=false` (§ 6).
3. **Pausar bots concretos** desde la web (Bots › Pausar). Pausar no cierra la
   posición: su SL/TP sigue en Hyperliquid. Para los que tienen límites:

   ```sql
   SELECT id, user_id, asset, status FROM bot_instances
    WHERE status = 'active' AND (max_daily_loss_usd IS NOT NULL OR max_size_usd IS NOT NULL OR max_leverage IS NOT NULL);
   ```

   (Los paréntesis importan: sin ellos saldrían también bots pausados.)
4. **Detener sombras** si molestan (CPU, cupo de la API): desde Despliegue (todas),
   o `stop_shadow` (solo las que inició esa aplicación). Se conservan como evidencia.
5. **Cortar las aplicaciones:** Ajustes › Acceso de agentes, o la emergencia de
   `strategy-lab-mcp.md` § 6.1.
6. **Volver a una versión anterior del código:** `bots-parity-rollback.md`. Antes de
   una versión anterior a 073, pausar los bots con límites (consulta de arriba): esa
   versión no los leería. Las migraciones 070–076 no se deshacen; sus columnas y
   tablas son nuevas y las versiones anteriores no las usan.

## 9. Después de desplegar

- `docker exec testbot-server-prod printenv BOTS_PARITY_ENABLED BOTS_LIVE_ACTIVATION_ENABLED`:
  los valores que se esperaban. No leer el `.env` entero.
- `SELECT max(version) FROM schema_migrations` da 78.
- Los bots legacy activos siguen igual: sus primeras `bot_runs` con los mismos
  tamaños, ningún `execution_profile_unknown` ni `runner_unavailable`.
- `SELECT mode, execution_profile, status, count(*) FROM bot_instances WHERE archived_at IS NULL GROUP BY 1, 2, 3;`
  Sin bots reales nuevos que nadie haya aprobado.
- Las sombras activas avanzan: `last_candle_at` reciente en las de 1m–1h.
- Los logs de coberturas no muestran errores nuevos y el presupuesto de peso de
  Hyperliquid (`hl-weight-budget`) no estrangula las coberturas. Una sombra que se
  pone al día lee velas por la cola y la cuota del historial y evalúa en el carril
  `batch`, también su última vela. Una al día evalúa su vela en el carril `live`,
  como un bot, y la lee por la caché de velas (hasta la última cerrada, la misma
  petición para todas las del activo); si el peso usado pasa del 40 % del límite,
  esa vela espera al siguiente repaso y deja sitio a las coberturas.
- En la web, como persona: Despliegue de una estrategia muestra requisitos, sombras
  y solicitudes; Bots no ofrece «% del capital» con el interruptor apagado.
- Si hay aplicaciones conectadas: `strategy-lab-mcp.md` § 7.

## 10. Límites conocidos

- **El funding no cuenta en la pérdida del día.** `bot_fills` no lo trae: en una
  posición larga apalancada en un activo con funding alto, la pérdida real del día
  puede ser algo mayor que la medida.
- **Mercados parados más de 6 h:** ese periodo cuenta como hueco (`market_silent`) y
  no suma días a la sombra. Un activo poco líquido puede tardar mucho en reunir 14
  días de evidencia.
- **Tope de 5.000 fills:** las operaciones de un bot real en la gráfica se calculan
  con como mucho sus 5.000 fills más recientes. Más antiguas no se ven, y la
  respuesta lo indica.
- **Las órdenes SL/TP abiertas no entran en el requisito de cuenta.** Mira posiciones,
  coberturas y otros bots activos, pero no los SL/TP sueltos que queden en la cuenta.
  Revisar las órdenes en Hyperliquid antes de aprobar sobre una cuenta que se usó a
  mano.
- **SL/TP huérfanos sin comprobar en testnet** (Tarea 5, § 7).
- **`propose` sin `research`** es válido: esa aplicación puede proponer el paso a real
  de una sombra que inició la persona. Aprobar sigue siendo solo de la persona.
