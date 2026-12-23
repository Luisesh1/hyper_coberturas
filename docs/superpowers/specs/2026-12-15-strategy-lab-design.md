# Laboratorio de estrategias — diseño

Fecha: 2026-12-15 · Estado: aprobado por el usuario el 2026-12-15

Prototipo: https://claude.ai/artifact/4y5yGjPqnSQyk5WJJ1BSpZ (privado, datos de
muestra). Si el prototipo y este documento difieren, manda este documento.

## Por qué

Hoy existen un editor de estrategias, un backtester y bots que operan solos en
Hyperliquid, pero no comparten un recorrido. El usuario quiere más libertad
para crear estrategias, probarlas y cargar esa misma estrategia en una cuenta
para que opere de forma autónoma. También quiere que los agentes de IA puedan
crear y editar estrategias por MCP, y una cola y un registro de backtests que
permitan seguir las decisiones y evolucionarlas.

Problemas del código actual que condicionan el diseño:

- `node:vm` no aísla: un script puede alcanzar `process` del servidor, que
  tiene las claves de cifrado (comprobado en local, sin leer valores).
- El bot activo relee `script_source` en cada evaluación: guardar la estrategia
  cambia un bot en marcha.
- Borrar una estrategia borra en cascada sus bots, aunque estén activos.
- `bot.registry.activate` solo busca choques con otros bots, no con coberturas
  ni protecciones de LP, y `closePosition` cierra todo el activo.
- El backtest admite salidas parciales, `entryBarsAgo` y tamaño en % del
  capital; el bot real no. El backtest no modela funding.
- La cola es un `Map` en memoria y el historial vive en `localStorage`.
- El motor clona todo el histórico en cada vela: 5.000 velas tardan 85 s en
  local. Sin ese clon tardaron 5,5 s (salida idéntica comprobada con 1.000
  velas y una estrategia).

## Objetivos

1. Una estrategia recorre idea → backtest → sombra → real con el mismo código.
2. Crear, probar y comparar variantes es rápido, para personas y agentes.
3. Cada prueba y cada decisión quedan registradas con su motivo.
4. Ningún bot comparte cuenta con una cobertura.
5. Ningún script llega a claves, red o datos de otro usuario.
6. La operativa de una estrategia se ve sobre la gráfica de precio en el módulo
   TradingView.

## Fuera de alcance

- Compartir o copiar estrategias entre usuarios.
- Operar en real desde un agente, con cualquier permiso.
- Otros exchanges, opciones y alertas: siguen como están.
- Convertir estrategias a Pine Script o publicarlas en tradingview.com. El
  módulo `/trading-view` es propio y usa `lightweight-charts`.
- Generar estrategias con IA dentro de la app: el agente es externo y usa MCP.

Sería un fracaso que el backtest diera un resultado que el bot real no pudiera
reproducir por diseño, o que un bot tocara una cobertura.

## Decisiones del usuario

| Tema | Decisión |
|---|---|
| Usuarios | Varias personas y sus agentes |
| Visibilidad | Estrategias siempre privadas |
| Sombra | Un agente puede iniciarla sin preguntar |
| Real | Exige backtest y sombra; una persona puede saltárselo escribiendo el motivo |
| Cuentas | Una cuenta de coberturas no puede usarla un bot |
| Cuenta mixta al migrar | Queda para coberturas; se pausan sus bots y se avisa; no se cierra nada |
| Manual en cuenta de bots | Solo cerrar o reducir |
| Gráfica | Las estrategias se cargan en el módulo TradingView para ver su operativa sobre el precio |
| Enfoque | Delegó la elección: unir en torno a la versión |

## Enfoques considerados

- **Unir en torno a la versión (elegido).** Una versión inmutable conecta
  editor, backtest y bots. Reutiliza motor, bots y pantallas. Cuesta una
  migración y un ejecutor nuevo.
- **Puente mínimo.** Un botón «crear bot desde este backtest». Es lo más
  rápido, pero el código de un bot activo seguiría cambiando y no habría
  historia de decisiones.
- **Motor nuevo aparte.** Más libertad técnica, a cambio de duplicar lo que
  funciona y mantener dos motores.

## Diseño

Salvo lo recogido en «Decisiones del usuario», lo que sigue son propuestas
del diseño.

### 1. Cuentas con un solo uso

- Cada wallet tiene un uso: `hedge`, `bots` o sin asignar. Se guarda por
  **dirección normalizada en minúsculas**, no por fila de cuenta: hoy dos
  usuarios pueden registrar la misma wallet. Tabla `wallet_purposes`
  (`address` PK, `purpose`, `assigned_at`).
- El uso se elige al añadir la cuenta o se asigna en su primer uso, en la misma
  transacción que crea la cobertura, protección, orquestador o bot.
- Se comprueba en dos sitios: al crear o activar, y en el cliente de
  Hyperliquid justo antes de firmar, porque coberturas y margen lo llaman sin
  pasar por `TradingService`. Toda orden lleva su origen (`hedge`, `bot`,
  `manual`); sin origen, se rechaza. Incluye los caminos que usan la cuenta
  predeterminada sin indicarla.
- La primera asignación a `bots` exige que la wallet no tenga posiciones ni
  órdenes abiertas. Si no se puede consultar el exchange, no se asigna.
- Activar un bot exige además que no haya posición en su activo, salvo que sea
  la que ese mismo bot dejó registrada.
- No se puede cambiar la dirección de una cuenta con coberturas, protecciones,
  orquestadores o bots sin archivar. Alias y clave sí.
- En una cuenta `bots`, el origen `manual` solo puede cerrar o reducir
  (`reduceOnly`). Las cuentas `hedge` y sin asignar conservan el comportamiento
  manual actual.
- Cambiar el uso exige que no haya coberturas, protecciones, orquestadores ni
  bots sin archivar, ni posiciones u órdenes abiertas en esa wallet.
- Si la wallet está asignada por otro usuario, el error dice que no está
  disponible para ese uso, sin revelar de quién es.
- Dentro de una cuenta `bots` sigue habiendo un solo bot real por activo.
- **Migración:** con coberturas, protecciones u orquestadores sin cerrar o
  archivar → `hedge`. Solo con bots → `bots`. Con ambos → `hedge`: sus bots
  pasan a `paused` con motivo visible y aviso en la app y Telegram. Las
  posiciones y sus SL/TP no se tocan; el aviso dice que nadie las gestiona y
  hay que revisarlas. Resto → sin asignar. La asignación por migración no
  exige que la wallet esté vacía.
- **Dos entregas:** un push a `main` acaba en despliegue y las migraciones
  corren al arrancar, así que primero se publica el informe de cuentas mixtas,
  de solo lectura. La migración que pausa bots va en otra entrega, después de
  que el usuario lo revise y lo apruebe.

### 2. Ejecutor aislado

- Contenedor `strategy-runner` nuevo, **sin red** (`network_mode: none`), sin
  variables secretas, usuario sin privilegios, disco de solo lectura y límites
  de CPU y memoria. El servidor le habla por un socket Unix en un volumen
  compartido solo entre ambos.
- Cada trabajo corre en un proceso hijo nuevo, con los permisos de Node
  restringidos, y se mata al terminar o agotar el tiempo. Nunca se reutiliza un
  proceso entre usuarios.
- Recibe código, indicadores, parámetros, velas y estado simulado. Devuelve
  señales o resultados, validados con Zod en el servidor. Nunca recibe claves
  ni direcciones.
- Tiene carriles separados: evaluar bots siempre tiene hueco aunque la cola de
  backtests esté llena.
- Si no responde, los bots no abren ni cierran por señal, quedan en
  `degraded`, avisan una vez y reintentan hasta que vuelva. Esta caída no suma
  para la pausa automática por fallos ni por tiempo degradado: hoy bastan 5 seguidos y una sola caída
  pararía todos los bots. Los SL/TP siguen en el exchange. No hay vuelta automática a la ejecución dentro del servidor.
- Se quita el clon del histórico completo en cada vela. Un conjunto de
  estrategias de referencia, incluida SQZMOM EMA55, debe dar la misma salida
  antes y después.

### 3. Versiones

- `strategy_versions`: `id`, `strategy_id`, `number`, `parent_version_id`,
  `script_source`, `params_json`, `indicators_json` (copia del código de cada
  indicador), `contract` (`legacy` | `v2`), `content_hash`, `change_note`,
  `created_by_user_id`, `created_by_token_id`, `created_at`. No admite `UPDATE`.
- La estrategia conserva un borrador editable. «Guardar versión» lo congela; si
  el contenido no cambió, devuelve la versión existente.
- Un backtest desde el borrador crea antes la versión, para que todo resultado
  apunte a código exacto.
- La versión fija código, parámetros e indicadores. Activo, temporalidad,
  tamaño, apalancamiento, margen, SL y TP son configuración de la prueba o bot.
- Un bot queda fijado a una versión. Cambiar versión, parámetros, cuenta o
  activo exige que esté pausado y sin posición, y lo hace una persona. Desde la
  fase 5 exige también los requisitos para real.
- Desde la fase 1, la ficha del bot avisa «hay cambios sin aplicar» y ofrece
  «Actualizar bot», que congela el código actual como versión nueva. Guardar la
  estrategia avisa de que los bots no cambian solos.
- Una estrategia se archiva, no se borra, y no puede archivarse con bots
  activos. Las claves foráneas pasan de `CASCADE` a `RESTRICT`. Lo mismo vale
  para una cuenta con bots o protecciones de LP.
- Los bots también se archivan en vez de borrarse (`archived_at`), solo si
  están detenidos y sin posición. Sus `bot_runs` se conservan.
- **Migración:** cada estrategia genera una v1 con su código e indicadores. Si
  un bot tiene otros parámetros, se crea una versión propia para él. Los bots
  activos siguen activos en la versión equivalente, salvo los de cuentas
  mixtas, y se registra que son anteriores a los requisitos.

### 4. Escribir estrategias

- Contrato `v2`: `data` declara activos y temporalidades extra; `params` declara
  tipo, rango y valor inicial; `onBar(ctx)` devuelve una lista de intenciones.
- Intenciones: abrir, cerrar total o parcialmente, invertir, y fijar SL/TP. El
  tamaño puede ser USD o % del capital.
- `ctx` da velas cerradas, indicadores, posición, capital, barras desde la
  entrada y un `state` JSON pequeño que persiste entre velas.
- Las estrategias `evaluate(ctx)` siguen funcionando con un adaptador.
- **Paridad:** backtest, sombra y real usan el mismo intérprete de intenciones.
  Solo cambia quién las ejecuta: simulador de histórico, simulador en vivo u
  operador de Hyperliquid. Una capacidad no se publica hasta existir en los
  tres.
- Todos usan la misma ventana de calentamiento: 300 velas, o la que declare la
  estrategia con el contrato `v2`. Las 300 se aplican a experimentos y
  simulaciones desde la fase 2. Una estrategia nunca ve velas futuras, tampoco en
  temporalidades extra.
- Costes: comisión, deslizamiento y funding. Si falta funding, el resultado lo
  indica y no cuenta como evidencia para pasar a real.

### 5. Cola y registro

- `experiments`: versión, hipótesis, tipo (`single`, `sweep`, `walk_forward`),
  configuración, estado, autor. `experiment_runs`: combinación de parámetros,
  periodo, estado, métricas, operaciones, huella de los datos, versión del
  motor, error y tiempos.
- La cola vive en Postgres. El servidor reclama trabajos con
  `FOR UPDATE SKIP LOCKED` y una reserva temporal renovable: tras un reinicio,
  el trabajo se recupera hasta 3 intentos. Se puede cancelar.
- **Fuente de las velas (pedido del usuario, 2026-12-23):** un experimento usa
  la fuente que se elija (Hyperliquid por defecto, Binance o Yahoo), también en
  una cartera. Si a la fuente pedida le falta historia del periodo, se usa el
  mismo par en la fuente que menos velas deje sin evaluar. Que es el mismo par
  se comprueba comparando sus últimos cierres diarios, no por el nombre. El
  resultado dice con qué fuente se calculó (`coverage.source`). Solo una prueba
  con velas de Hyperliquid vale para pasar a sombra o a real, porque es donde
  operará el bot. Un corte de la fuente no cambia de fuente: se reintenta.
- Reparto por turnos entre usuarios. Límites iniciales configurables: 20
  experimentos pendientes por usuario, 200 combinaciones por barrido, 20.000
  velas por prueba y 2 trabajos simultáneos en total, más un hueco reservado para
  simulaciones de la gráfica. Un barrido se reparte combinación a combinación.
- Las velas usadas se guardan una vez y se identifican por huella, para repetir
  la prueba con los mismos datos. Si la fuente no cubre el periodo pedido, el
  resultado muestra el periodo real; no se acorta en silencio.
- **Uso de recursos (pedido del usuario, 2026-12-15):** un backtest nunca debe
  saturar la máquina; se acepta que tarde más. Orden de prioridad: coberturas y
  bots, simulaciones de la gráfica, experimentos. El ejecutor de backtests mide
  la memoria libre y la presión de CPU de la máquina y trabaja en uno de tres
  modos: `normal` (hasta 2 a la vez), `ahorro` (1) y `espera` (no empieza
  ninguno y congela los que corren hasta que haya margen). El tiempo congelado
  no cuenta para el plazo. La cola muestra el motivo de la espera.
- **Menos trabajo, no solo más lento:** una prueba idéntica reutiliza el
  resultado guardado; las comparativas se calculan una tras otra; los barridos
  guardan solo métricas y el detalle se recalcula al abrirlo.
- Cada combinación de un barrido elegida para seguir se convierte en una
  versión nueva.
- `strategy_decisions`: versión, decisión (`continuar`, `descartar`,
  `sombra`, `real`, `excepcion`, `detener`), motivo, experimentos que la
  apoyan, autor y fecha. Solo se añade, no se edita.
- Las métricas y decisiones se conservan; velas y operaciones detalladas se
  podan a los 180 días salvo que sean evidencia de un bot sin archivar.
- El historial de `localStorage` no se migra: no guarda el código exacto.

### 6. Sombra y real

- `bot_instances` gana `mode` (`shadow` | `live`) y `strategy_version_id`. La
  sombra no necesita cuenta: usa capital simulado y precios reales. Máximo 5
  sombras activas por usuario, configurable.
- **Requisitos para real**, iniciales y configurables por el administrador, para
  esa versión, activo y temporalidad:
  - un backtest válido con costes, al menos 30 operaciones y resultado neto
    positivo en el último 30 % del periodo, reservado y marcado como tal;
  - 14 días de sombra y al menos 10 operaciones cerradas;
  - cuenta de uso `bots` y sin conflicto en el activo.
- Los dos primeros admiten excepción con motivo obligatorio de una persona. El
  requisito de cuenta nunca admite excepción.
- Pasar a real crea un bot `live` enlazado a la sombra y empieza sin posición:
  no copia la posición simulada. La persona confirma cuenta, activo, tamaño,
  apalancamiento y pérdida máxima.
- El operador valida cada intención con límites propios de la app: tamaño
  máximo, apalancamiento máximo y pérdida diaria máxima. Al superar la pérdida,
  el bot deja de abrir y avisa; mantiene SL/TP y puede cerrar.
- La misma intención para la misma vela no puede enviarse dos veces, tampoco
  tras reiniciar. Si el resultado de una orden es incierto, se consulta el
  exchange antes de reintentar.
- Las ejecuciones de los bots (precio, hora, tamaño, comisión, orden) se guardan
  en `bot_fills` desde la fase 1, también las de SL/TP y cierres manuales. Hoy
  `bot_runs.price` guarda el cierre de la vela, no el precio de ejecución. No se
  reconstruyen operaciones anteriores.
- Al cerrar por señal se cancelan los SL/TP del bot. Que hoy queden huérfanos
  está sin confirmar; hay que comprobarlo en testnet antes de cambiarlo.

### 7. MCP

- Ruta `/mcp` (Streamable HTTP) en el servidor, sobre los mismos servicios que
  la API web.
- Acceso por OAuth 2.1 con PKCE, compatible con ChatGPT y Claude (decisión del
  usuario, 2026-12-16). La persona inicia sesión en la web, ve qué aplicación
  pide acceso y qué permisos, y acepta. En Ajustes ve las aplicaciones
  conectadas y puede revocarlas. De los tokens se guarda solo su hash; solo
  sirven para `/mcp` y solo ven los datos de su dueño.
- Permisos: `read`, `research` (crear versiones y experimentos, registrar
  decisiones, iniciar y detener sombras) y `propose` (pedir el paso a real).
- Herramientas: `get_strategy_guide`, `list_strategies`, `get_strategy`,
  `get_version`, `diff_versions`, `create_strategy`, `save_version`,
  `validate_strategy`, `run_experiment`, `get_experiment`, `cancel_experiment`,
  `compare_runs`, `record_decision`, `start_shadow`, `stop_shadow`,
  `get_bot_status`, `propose_live`.
- `propose_live` crea una solicitud pendiente. Solo se aprueba en la web con
  sesión de una persona. Ninguna herramienta cambia cuentas, límites, claves ni
  bots reales.
- Cada llamada que escribe queda registrada con token, herramienta y resultado.
- El servidor ya es accesible desde internet. `/mcp` y las rutas OAuth llevan
  HTTPS, límite de peticiones y validación de `Origin`.

### 8. Privacidad

Estrategias, versiones, experimentos, decisiones y bots se filtran siempre por
su dueño. Las rutas no permiten acceso ampliado de `superuser`: las actuales ya
filtran por dueño y las nuevas lo mantienen, con pruebas. Un recurso ajeno
responde igual que uno inexistente.

### 9. Pantallas

- «Laboratorio» une Estrategias, Backtesting y Bots. Dentro de una estrategia
  hay cuatro vistas: Código, Versiones, Experimentos y Despliegue. Las rutas
  antiguas redirigen.
- Versiones muestra el árbol, las diferencias, los resultados y las decisiones.
  Experimentos muestra cola y comparación. Despliegue muestra requisitos
  cumplidos, sombras, bots reales y solicitudes pendientes.
- En móvil: vistas en una barra deslizable, tablas como tarjetas, botones de al
  menos 44 px, y código en modo lectura con edición a pantalla completa. Al
  abrir Versiones, la lista se coloca en la seleccionada.
- Crear cuenta pide su uso con una frase que explica por qué no puede ser mixto.

### 10. Operativa en el módulo TradingView

- En `/trading-view`, un selector «Estrategias» añade capas a la gráfica, junto
  a indicadores y alertas. Cada capa tiene color, chip en la leyenda, ojo para
  ocultarla y ajustes. Hasta 3 a la vez, para comparar versiones.
- Una capa tiene uno de estos orígenes, siempre escrito en su chip:
  - **Simulación:** ejecuta una versión sobre el activo, la fuente y la
    temporalidad del gráfico. Sirve para explorar; no cuenta como evidencia.
  - **Experimento:** pinta las operaciones ya guardadas, sin recalcular.
  - **Sombra** y **Real:** pinta las operaciones del bot y las actualiza en
    vivo. En real se usan precio y hora de ejecución, no los de la señal.
- **Dibujo por operación:** flecha de entrada (▲ largo bajo la vela, ▼ corto
  sobre la vela), marca de cada salida, parcial o total, línea que une entrada
  y salida (verde si gana, rojo si pierde) y tramos de SL y TP mientras estuvo
  abierta. La posición abierta llega hasta la última vela. Ganar o perder se
  indica también con signo y texto, no solo con color.
- Al tocar una operación aparece una tarjeta: versión, dirección, tamaño,
  precios, motivo de entrada y salida, duración, comisiones, funding y
  resultado. En móvil es una hoja inferior con «anterior / siguiente» que
  centra la gráfica en cada operación.
- La estrategia puede publicar sus propias líneas para ver por qué decidió. Se
  aprovecha el mecanismo de superposiciones del backtest; en el contrato `v2`
  se declaran con `plots`.
- **Rango:** el resultado depende de dónde empieza la simulación. Por eso usa
  un inicio visible, por defecto la primera vela cargada en la gráfica.
  Desplazarse hacia atrás no recalcula ni cambia operaciones; «Ampliar rango»
  sí lo hace de forma explícita.
- **Fuente:** una simulación usa los datos del gráfico y avisa si no son de
  Hyperliquid. Experimentos y bots se pintan solo sobre su activo en
  Hyperliquid; al elegirlos desde otro gráfico se ofrece abrir el correcto.
- **Temporalidad:** con una temporalidad distinta a la de la capa, cada marca va
  en la vela que contiene su hora, sin recalcular. Funciona también en
  Multi‑TF. Las simulaciones conservan la temporalidad con la que se lanzaron.
- **Velas que faltan:** `missingCandles` son las que faltan seguro. Los tramos de
  `possibleClosures` (solo Yahoo) pueden ser un cierre de la bolsa o un fallo de
  la fuente. Se muestra «N tramos sin velas, posibles cierres del mercado», y con
  `weekdays` de 1 o más, «incluyen M días laborables: puede ser un festivo o que
  falten datos». Nunca «completo» ni «cierres normales», tampoco con `weekdays` 0.
- **Replay:** oculta todo lo posterior al instante reproducido, incluidos el
  cierre y el resultado de una operación aún abierta.
- El Laboratorio tiene «Ver en gráfica» en versiones, experimentos y bots; desde
  la gráfica se abre la estrategia en el Laboratorio.
- La simulación pasa por el ejecutor aislado, en su hueco reservado, con una
  activa por usuario y un máximo de 4.000 velas evaluadas (aprobado el 2026-12-17): con 5.000, una estrategia que relee todo el histórico no cabe en los 8 s de ese hueco. No crea experimento ni se
  guarda; «Guardar como experimento» la lanza de nuevo sobre Hyperliquid.
  Las velas de calentamiento se piden aparte, sin restarlas de las visibles. El MCP no controla la gráfica, pero
  `run_experiment` devuelve un enlace para verla.
- Se reutilizan los patrones de `alertMarkers`, la leyenda y la hoja móvil.
  `Backtesting` y TradingView comparten el mismo código para dibujar
  operaciones.

## Orden de entrega

Cada fase tiene su propio plan, se puede desplegar sola y deja la app
funcionando.

1. **Cerrar los huecos.** Uso de cuentas, ejecutor aislado, motor sin clon, bots
   fijados a su versión con «Actualizar bot», archivado seguro, registro de
   ejecuciones y firma para testnet. Se publica en las dos entregas descritas.
2. **Cola, registro y gráfica.** Experimentos, decisiones, pantallas de
   versiones y experimentos, y capas de simulación y experimento en TradingView.
3. **MCP.** Permisos `read` y `research` sin sombras, y tokens.
4. **Contrato v2.** Intérprete común, paridad, costes, barridos y walk-forward.
5. **Sombra y real.** Sombras, requisitos, límites, aprobación, sus
   herramientas MCP y las capas de sombra y real en TradingView.

Hasta la fase 5, activar un bot real se hace como hoy, con la versión fijada y
la separación de cuentas.

## Comprobaciones

- **Aislamiento:** un script que escapa de `vm` no encuentra secretos, red,
  archivos del servidor ni datos de otro trabajo.
- **Cuentas:** dos activaciones simultáneas, una cobertura y un bot, sobre la
  misma wallet: solo gana una. También con dos usuarios.
- **Versiones:** editar el borrador no cambia lo que evalúa un bot activo.
- **Cola:** reiniciar el servidor a mitad de un trabajo no lo pierde ni lo
  duplica.
- **Paridad:** la misma serie de velas produce las mismas intenciones en
  backtest, sombra y real simulado.
- **MCP:** un token no accede a otro usuario, a rutas web ni a acciones reales.
- **Migración:** se ensaya sobre una copia de producción, tras un backup, con
  el informe de cuentas mixtas revisado.
- **Gráfica:** las operaciones pintadas coinciden una a una con las guardadas;
  desplazar la gráfica no las cambia y el replay no revela el futuro.
- **Pantallas:** Playwright contra Docker en `localhost:5174`, en escritorio y
  móvil. Flujo real solo en testnet. Hoy la firma fija el origen de mainnet
  (`hyperliquid.service.js`), así que la fase 1 lo hace configurable.

## A criterio de quien lo construya

Nombres internos, formato del protocolo del socket, índices, organización de
componentes y detalles visuales dentro del sistema de diseño existente.
