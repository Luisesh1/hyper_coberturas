# Fase 1: cerrar los huecos — plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** Aislar los scripts, fijar cada bot a su código y separar las cuentas de bots y coberturas.

**Architecture:** 1A no cambia qué hacen los bots y se puede desplegar sola. 1B añade versiones, uso de cuenta y ejecuciones, con una migración que pausa bots de cuentas mixtas.

**Tech Stack, Global Constraints y contratos:** ver `2026-12-15-strategy-lab-00-integral.md`.

**Spec:** `docs/superpowers/specs/2026-12-15-strategy-lab-design.md` (§1, §2, §3, §6, §8)

## Review Focus

1. **Nonces por origen:** dos orígenes sobre la misma wallet firmando en el mismo milisegundo deben usar nonces distintos → Task 10.
2. **Bot activo con posición abierta al migrar:** tras desplegar puede pausarse y reactivarse sin que se trate como posición ajena → Task 9.
3. **Dos usuarios con la misma wallet:** si uno la usa para coberturas, el otro no puede poner un bot → Task 10.
4. **Socket abandonado tras una caída del ejecutor:** el contenedor arranca y vuelve a escuchar → Task 2.
5. **Indicador con slug dinámico:** la versión fija todos los indicadores del usuario, no ninguno → Task 8.

---

## Entrega 1A

### Task 1: Motor sin clonar el histórico

**Files:** Modify `server/src/services/strategy-engine.core.js` (`buildRuntimeContext`), `server/src/services/backtesting.service.js` (`BUY_AND_HOLD_SOURCE`, `buildBenchmarks`). Create `server/test/fixtures/strategy-engine-golden.json`, `server/test/strategy-engine.golden.test.js`.

**Interfaces:** Produces las mismas firmas; `buildBenchmarks` acepta `timeoutMs`.

- [ ] **Step 1:** Antes de tocar el motor, generar el fixture con el código actual: 1.000 velas deterministas (sin `Math.random`), cuatro casos: EMA 9/21, SQZMOM EMA55 (`STRATEGY_SOURCE` y `getDefaultParams()` de `src/scripts/seed-sqzmom-ema55-strategy.js`), una estrategia con `partialTarget` y SL/TP, y una con indicador propio. Guardar `sha256` de `JSON.stringify(result)` más métricas legibles.
- [ ] **Step 2:** Test: cada caso reproduce su `sha256`. Debe pasar con el motor actual.
- [ ] **Step 3:** Test que falla: 5.000 velas con EMA 9/21 terminan en menos de 20 s (hoy ~85 s). Y `buildBenchmarks` pasa `timeoutMs: 300000` a ambas simulaciones (espía sobre `strategyEngine.simulateBacktest`).
- [ ] **Step 4:** Clonar `baseContext` sin `market`. En `BUY_AND_HOLD_SOURCE` usar `limit: 2`. Pasar `timeoutMs` a los benchmarks.
- [ ] **Step 5:** `node --test test/strategy-engine.golden.test.js test/backtesting.service.test.js test/strategy-engine.service.test.js` → PASS.
- [ ] **Step 6:** Commit `perf(backtest): stop cloning the full history on every bar`.

### Task 2: Ejecutor aislado

**Files:** Create `server/src/strategy-runner/{run-job,child,server,client,schemas}.js`, `server/test/strategy-runner.test.js`. Modify `server/src/services/strategy-engine.service.js`, `server/src/config/index.js`, `server/Dockerfile`, `docker-compose.yml`, `docker-compose.prod.yml`, `server/.env.example`. Delete `server/src/services/strategy-engine.worker.js`.

**Interfaces:**
- Produces: `runJob({ type, payload, lane, timeoutMs }) -> Promise<result>` en `client.js`; `type`: `validate | backtest | indicator`; `lane`: `live | interactive | batch`.
- Errores: `RunnerUnavailableError` (`code: 'RUNNER_UNAVAILABLE'`, 503) si no hay ejecutor; `ValidationError` si falla el script o agota el tiempo.
- `strategyEngine.*` conserva sus firmas y acepta `lane`. Por defecto: `validateStrategy` y `validateIndicator` → `interactive`; `backtestStrategy` y `simulateBacktest` → `batch`.

**Decisiones:**
- `STRATEGY_RUNNER_MODE=socket|embedded`, `STRATEGY_RUNNER_SOCKET=/run/strategy/runner.sock`. `embedded` crea el mismo proceso hijo desde el servidor, para desarrollo sin Docker y tests. Con `NODE_ENV=production` y modo distinto de `socket`, el arranque falla.
- Un proceso hijo nuevo por trabajo: `fork` con `env: {}`, `execArgv: ['--permission', '--allow-fs-read=<strategy-runner>', '--allow-fs-read=<core>', '--allow-fs-read=<indicator-library>', '--max-old-space-size=256']`. Se mata con `SIGKILL` al acabar o al vencer el plazo. `batch` corre con prioridad 10.
- Huecos: `live` 2, `interactive` 1, `batch` 2. Cada carril tiene su cola; el plazo cuenta desde que empieza, y la espera máxima en cola es 30 s para `live` e `interactive`.
- El servidor del socket es HTTP: `GET /health`, `POST /jobs`. Petición máxima 32 MB, respuesta 64 MB. Al arrancar borra un socket abandonado y escribe un token aleatorio en `/run/strategy/token` (0600); el cliente lo envía y el hijo no puede leerlo.
- El cliente valida la respuesta con Zod. La señal acepta `type` en `hold|long|short|close`.
- Contenedor `strategy-runner`: target `runner` con solo esos archivos y sin `node_modules`; `network_mode: none`, `read_only: true`, `cap_drop: [ALL]`, `security_opt: ['no-new-privileges:true']`, `pids_limit: 64`, 1 GB, 1 CPU, `tmpfs: /tmp`, `user: node`, healthcheck sobre el socket, volumen `strategy_socket:/run/strategy` compartido solo con `server`. Sin `env_file`. El servidor no depende de que esté sano para arrancar: las coberturas deben funcionar sin él.

- [ ] **Step 1: tests que fallan**
```js
// estrategia que intenta escapar: const P = signal.hold.constructor('return process')();
assert.equal(escape.env, 0);                 // Object.keys(process.env).length
assert.match(escape.readError, /ERR_ACCESS_DENIED/); // leer server/package.json
assert.match(escape.spawnError, /ERR_ACCESS_DENIED/); // child_process
assert.equal(await secondJobSeesGlobalFromFirst(), false);
await assert.rejects(runJob({ ...infiniteLoop, timeoutMs: 300 }), { code: 'VALIDATION_ERROR' });
await assert.rejects(runJobOnMissingSocket(), { code: 'RUNNER_UNAVAILABLE' });
assert.ok(liveFinishedBeforeBatchQueueDrained); // batch lleno no bloquea live
```
  Además: arranca con un socket abandonado; petición sin token → 401; respuesta con `type: 'transfer'` → `ValidationError`.
- [ ] **Step 2:** Implementar y pasar esos tests, los del motor y el golden de la Task 1.
- [ ] **Step 3:** `docker compose config` y `docker compose -f docker-compose.prod.yml config` con variables ficticias; construir el target `runner` y comprobar con un nombre de proyecto propio que `GET /health` responde y que dentro no hay red ni secretos. No tocar los contenedores en marcha.
- [ ] **Step 4:** Commit `feat(strategies): run user scripts in an isolated runner`.

### Task 3: Caída del ejecutor sin pausar bots

**Files:** Modify `server/src/services/bot.service.js` (`_evaluateStrategy`, `_handleRuntimeFailure`, `_markHealthy`). Test `server/test/bot.service.test.js`.

**Interfaces:** Consumes `RunnerUnavailableError`, `lane: 'live'`. Produces etapa `runner`, acción `runner_unavailable`.

- [ ] **Step 1: tests que fallan:** tras 12 fallos `RUNNER_UNAVAILABLE` y 2 h degradado, `status` es `active`, `runtime.state` es `degraded`, `consecutiveFailures` es 0 y hubo un solo `runtime_warning`; no se llamó a `openPosition` ni `closePosition`; al volver emite `runtime_recovered`. Cinco fallos `market_data` siguen pausando.
- [ ] **Step 2:** Implementar. Reintento con `getRetryDelay`, máximo `retryMaxMs`.
- [ ] **Step 3:** `node --test test/bot.service.test.js` → PASS. Commit `fix(bots): keep retrying when the strategy runner is down`.

### Task 4: Firma para testnet

**Files:** Modify `server/src/config/index.js` (`hyperliquid.isTestnet`), `server/src/services/hyperliquid.service.js:355`. Test `server/test/hyperliquid.service.test.js`.

- [ ] **Step 1: tests que fallan:** con host `api.hyperliquid-testnet.xyz` el agente firma con `source: 'b'`; con `api.hyperliquid.xyz`, `'a'`; con cualquier otro host, la configuración lanza `ConfigError` salvo `HL_NETWORK=mainnet|testnet`. REST y WS de redes distintas → `ConfigError`.
- [ ] **Step 2:** Implementar `resolveHyperliquidNetwork({ apiUrl, wsUrl, network }) -> { isTestnet }` y pasar tests. Commit `fix(hyperliquid): sign with the configured network`.

### Task 5: Operaciones normalizadas del motor

**Files:** Modify `server/src/services/strategy-engine.core.js`. Create `server/src/services/lab/operations.js`, `server/test/lab-operations.test.js`.

**Interfaces:** Produces `operationsFromBacktest(result) -> Operation[]`. Cada `trade` del motor añade `positionId` y `riskHistory: [{ from, to, stopPrice, takeProfitPrice }]`.

- [ ] **Step 1: tests que fallan:** una entrada con parcial y cierre produce una `Operation` con 2 `exits` y `pnl` igual a la suma de ambos; tras el parcial con break-even, `stop` tiene 2 tramos y el segundo vale el precio de entrada; `end_of_range` conserva su motivo.
- [ ] **Step 2:** Implementar. El golden de la Task 1 se compara sin los dos campos nuevos.
- [ ] **Step 3:** Commit `feat(backtest): expose operations with exits and risk levels`.

### Task 6: Informe de cuentas mixtas

**Files:** Create `server/src/services/wallet-purpose/usage.js`, `server/src/scripts/ops/wallet-purpose-report.js`, `server/test/wallet-usage.test.js`. Modify `server/src/scripts/ops/README.md`.

**Interfaces:** Produces `WALLET_USAGE_SQL` y `classifyWalletUsage(rows) -> [{ address, purpose: 'hedge' | 'bots' | null, mixed, hedges, protections, orchestrators, bots, activeBots }]`.

**Decisiones:** cuentan como uso de cobertura: `hedges` con estado distinto de `closed` y `cancelled`; protecciones `active`; orquestadores distintos de `archived`. Como uso de bots: todos los `bot_instances`. Se agrupa por `lower(address)` entre todos los usuarios.

- [ ] **Step 1: tests que fallan:** los casos solo cobertura, solo bots, mixta, sin uso y dos usuarios con la misma wallet en distinta capitalización.
- [ ] **Step 2:** Implementar. El script abre `BEGIN TRANSACTION READ ONLY`, muestra dirección abreviada, alias, recuentos y qué bots activos se pausarían, y nunca descifra claves.
- [ ] **Step 3:** Commit `feat(ops): read-only report of accounts shared by bots and hedges`.

### Task 6b: Backtests con consumo acotado

**Files:** Modify `server/src/strategy-runner/{run-job,server}.js`, `server/src/services/backtesting.service.js`, los dos compose, `DEPLOYMENT.md`. Tests en `strategy-runner.test.js` y `backtesting.service.test.js`.

**Decisiones:** anticipo pequeño de la Task 3b de la fase 2, pedido por el usuario: antes lento que saturar. Un backtest a la vez por defecto (`STRATEGY_RUNNER_BATCH_SLOTS`, 1 a 2). Las dos comparativas se calculan una tras otra, no a la vez. Memoria y CPU del ejecutor de backtests configurables en compose (`STRATEGY_RUNNER_MEMORY`, por defecto `768m`; `STRATEGY_RUNNER_CPUS`, por defecto `1`; el servidor del usuario tiene 4 GB y 4 núcleos). El ejecutor de bots en real no cambia.

- [ ] **Step 1: tests que fallan:** dos trabajos `batch` no corren a la vez por defecto y sí con 2; valor fuera de rango no arranca; las comparativas no se solapan; resultados idénticos a los de antes.
- [ ] **Step 2:** Implementar. Medir en un contenedor aislado con esos límites un backtest de 5.000 y otro de 20.000 velas con 13 indicadores: tiempo, pico de memoria, sin cierre por memoria. Si 768 MB no bastan, informar en vez de subirlo en silencio.
- [ ] **Step 3:** Commit `feat(backtest): bound resource usage`.

**Parada 1:** fusionar 1A. **Parada 2:** ejecutar el informe en producción.

---

## Entrega 1B

### Task 7: Esquema de versiones y archivado

**Files:** Create `server/src/db/migrations/052_strategy_versions.sql`, `server/src/repositories/strategy-versions.repository.js`, `server/test/strategy-versions.repository.test.js`. Modify `.github/workflows/ci.yml` (job `test-migrations`).

**Decisiones:**
- `strategy_versions` con las columnas del diseño salvo `created_by_token_id` (fase 3); `params_json` e `indicators_json` JSONB; `UNIQUE (strategy_id, number)`; índice en `(strategy_id, content_hash)`; trigger que rechaza `UPDATE` y `DELETE`.
- `strategies.archived_at`, `bot_instances.archived_at`, `bot_instances.strategy_version_id` (nullable), `bot_instances.managed_position_json`, `bot_instances.execution_profile` (`legacy` | `parity`, por defecto `legacy`).
- `RESTRICT` para `bot_instances.strategy_id`, `bot_instances.hyperliquid_account_id`, `protected_uniswap_pools.hyperliquid_account_id`, `bot_runs.bot_instance_id`.

**Interfaces:** Produces `create(client, row)`, `getById(userId, id)`, `listByStrategy(userId, strategyId)`, `findByHash(client, strategyId, hash)`, `nextNumber(client, strategyId)` (bloquea la fila de la estrategia).

- [ ] **Step 1:** Test contra un Postgres temporal (`TEST_DATABASE_URL`; se salta si falta, y CI lo define): actualizar o borrar una versión falla; borrar una estrategia con bots falla; dos `create` simultáneos dan números 1 y 2; migrar dos veces no cambia nada.
- [ ] **Step 2:** Implementar, pasar y commit `feat(strategies): add immutable version storage`.

### Task 8: Servicio de versiones

**Files:** Create `server/src/services/lab/strategy-versions.service.js`, `server/test/strategy-versions.service.test.js`. Modify `server/src/services/strategies.service.js`, `server/src/repositories/strategies.repository.js`, `server/src/routes/strategies.routes.js`, `client/src/services/api.js`.

**Interfaces:** Produces
- `collectIndicators(source, userIndicators) -> [{ slug, scriptSource }]`: los slugs literales en `custom('x')`; todos si algún argumento no es literal.
- `hashContent(content) -> string`: sha256 del JSON con claves ordenadas.
- `buildContent(userId, strategy, paramOverrides = {}) -> VersionContent`
- `saveVersion(userId, strategyId, { content?, paramOverrides?, parentVersionId?, changeNote?, tokenId? }) -> StrategyVersion`: misma estrategia y hash devuelven la existente. Sin `content`, usa el borrador.
- `getVersion`, `listVersions`, `diffVersions(userId, aId, bId) -> { source: [...], params: [...], indicators: [...] }`
- Rutas `GET|POST /api/strategies/:id/versions`, `GET /api/strategies/versions/:versionId`, `GET /api/strategies/versions/:a/diff/:b`. `DELETE /api/strategies/:id` archiva; 400 si hay bots activos, con sus nombres.

- [ ] **Step 1: tests que fallan:** guardar dos veces devuelve el mismo `id`; cambiar un parámetro o un indicador usado crea otra; cambiar un indicador no usado no; slug dinámico fija todos; el orden de las claves no cambia el hash; otro usuario recibe 404; archivar con bot activo → 400; una estrategia archivada no sale en la lista pero sus versiones se leen.
- [ ] **Step 2:** Implementar, pasar y commit `feat(strategies): save, list and compare versions`.

### Task 9: Bots fijados a una versión

**Files:** Modify `server/src/services/bot.service.js`, `bots.service.js`, `bot.registry.js`, `server/src/repositories/bots.repository.js`, `server/src/routes/bots.routes.js`, `server/src/db/index.js`. Create `server/src/services/lab/pin-legacy-bots.js`, `server/test/bot-versions.test.js`, `server/test/pin-legacy-bots.test.js`.

**Interfaces:**
- Consumes `saveVersion`, `buildContent`, `hashContent`.
- Produces `pinLegacyBots(client)` (idempotente, con `pg_advisory_xact_lock`, desde `initSchema` antes de cargar usuarios), `updateBotVersion(userId, botId) -> Bot`, `POST /api/bots/:id/update-version`. El bot expone `version: { id, number }` y `hasPendingChanges`.
- `managedPosition = { side, size, openedAt } | null`, que se actualiza tras abrir, cerrar y reconciliar.

**Decisiones:** `params_json` del bot sigue siendo sus ajustes propios; la versión contiene los valores por defecto más esos ajustes. El runtime solo lee la versión. Un bot sin versión no evalúa y queda en `error`. Editar versión, parámetros, cuenta o activo exige estar sin activar y sin posición en el exchange; si la consulta falla, se rechaza. Al migrar, `managedPosition` sale de la última apertura sin cierre posterior en `bot_runs`. Al activar con posición en el activo, se exige mismo lado y tamaño no mayor que el 101 % del registrado.

- [ ] **Step 1: tests que fallan:** editar la estrategia o un indicador no cambia el código que recibe `strategyEngine` para un bot activo y sí `hasPendingChanges`; `updateBotVersion` con bot activo o con posición → 400; dos bots de una estrategia con distintos parámetros migran a versiones distintas; `pinLegacyBots` dos veces no crea nada; bot con `open_long` sin cierre se pausa y reactiva; posición ajena en el activo → 400; borrar un bot lo archiva y conserva `bot_runs`.
- [ ] **Step 2:** Implementar, pasar y commit `feat(bots): pin bots to an immutable strategy version`.

### Task 10: Una wallet, un uso

**Files:** Create `server/src/db/migrations/053_wallet_purposes.sql`, `server/src/repositories/wallet-purposes.repository.js`, `server/src/services/wallet-purpose/wallet-purpose.service.js`, `server/test/wallet-purpose.service.test.js`, `server/test/hyperliquid-origin-guard.test.js`. Modify `hyperliquid.service.js`, `hyperliquid.registry.js`, `trading.factory.js`, `trading.service.js`, `routes/trading.routes.js`, `telegram-command.service.js`, `hedge.registry.js`, `hedge.service.js` (`createHedge`), `uniswap-protection.service.js`, `lp-orchestrator.service.js` (`createOrchestrator`), `protected-pool-delta-neutral*.js`, `delta-neutral-integrity.service.js`, `bots.service.js`, `bot.registry.js`, `bot.service.js`, `hyperliquid-accounts.service.js`, `routes/settings.routes.js` y los scripts que envíen órdenes.

**Interfaces:** Produces
- `claim(client, { userId, accountId, purpose, hl? })`: `INSERT … ON CONFLICT (address) DO UPDATE SET purpose = wallet_purposes.purpose RETURNING`; si el uso no coincide, `ValidationError('Esta cuenta no está disponible para ese uso')`. Para `bots` exige antes cero posiciones y órdenes; si no puede consultarlo, falla.
- `release(userId, accountId)`: solo sin usos vivos, posiciones ni órdenes.
- `assertOrderAllowed({ address, origin, reducing })`.
- `hl.withOrigin('hedge' | 'bot' | 'manual')`; `hlRegistry.getOrCreate(userId, accountId, { origin })`; `getTradingService(userId, accountId, { origin })`.

**Decisiones:** `_sendAction` sin origen lanza un error. `hedge` exige uso `hedge`; `bot`, uso `bots`; `manual` sobre `bots` solo permite órdenes con `r: true` en todas y cancelaciones; en el resto, lo de hoy. El uso conocido se guarda en memoria y se usa solo si la base falla. El contador de nonce pasa a un objeto compartido entre los orígenes de una cuenta. La 053 asigna usos con el criterio de la Task 6 y pausa los bots de wallets mixtas con `runtime_state = 'paused_by_system'` y `system_pause_reason = 'mixed_account'`; tras arrancar se avisa una vez por Telegram. Cambiar la dirección de una cuenta con usos vivos → 400; alias y clave sí. `resolveAccount` sin `accountId` nunca entrega una cuenta `bots` a una cobertura.

- [ ] **Step 1: tests que fallan:** dos `claim` simultáneos (`hedge` y `bots`) → gana uno; igual con dos usuarios; cuenta con posición → no admite `bots`; consulta caída → no admite; orden sin origen → rechazada antes de firmar; apertura manual en `bots` → 400 y cierre manual → permitido; dos orígenes en el mismo milisegundo → nonces distintos; el error no menciona a otro usuario.
- [ ] **Step 2:** Test de cobertura: recorrer `server/src` y fallar si algún archivo usa un método que firma sobre un `hl` obtenido sin origen.
- [ ] **Step 3:** Test de migración sobre Postgres: mixta → `hedge` y sus bots activos pausados; `hedges`, protecciones y posiciones sin cambios.
- [ ] **Step 4:** Implementar; `npm test` completo → PASS. Commit `feat(accounts): reserve each wallet for bots or hedges`.

### Task 11: Registro de ejecuciones

**Files:** Create `server/src/db/migrations/054_bot_fills.sql`, `server/src/repositories/bot-fills.repository.js`, `server/src/services/lab/bot-fills.service.js`, `server/test/bot-fills.service.test.js`. Modify `bot.service.js`, `trading.service.js` (devolver `oid` de SL y TP), `websocket/wsServer.js`.

**Interfaces:** Produces `bot_orders (bot_instance_id, user_id, oid, role: 'entry' | 'exit' | 'stop' | 'take_profit')`, `bot_fills (bot_instance_id, user_id, tid, oid, time, side, price, size, fee, closed_pnl, role, candle_time)` con `UNIQUE (bot_instance_id, tid)`; `recordOrder(...)`, `ingestFills({ userId, accountId, fills })`, `syncFills(bot)`; `operationsFromFills(fills) -> Operation[]` en `lab/operations.js`.

**Decisiones:** los fills llegan por WebSocket y `syncFills` repasa `getUserFills` tras cada orden y al arrancar. Un fill se asigna por `oid`; si no se conoce, al bot con `managedPosition` en ese activo y cuenta, con papel `manual`. Registrar nunca bloquea ni hace fallar una orden.

- [ ] **Step 1: tests que fallan:** el mismo `tid` por ambos caminos se guarda una vez; un SL deja `managedPosition` en `null`; un cierre manual parcial lo reduce; entrada en dos fills da una `Operation` con precio medio ponderado; si la base falla, la orden sigue y se registra un aviso.
- [ ] **Step 2:** Implementar, pasar y commit `feat(bots): record real executions`.

### Task 12: Pantallas de la fase 1

**Files:** Modify `client/src/pages/Settings/components/{AccountFormModal,HyperliquidAccountsSection}.jsx`, `client/src/pages/Bots/{BotsPage.jsx,components/*}`, `client/src/pages/StrategyStudio/StrategyStudioPage.jsx`, `client/src/services/api.js` y sus estilos. Test junto a cada componente y `e2e/strategy-lab-accounts.spec.js`.

**Requisito previo:** maqueta en artifact.

**Textos fijos:** «Para bots», «Para coberturas», «Sin asignar»; «Una cuenta de coberturas no puede usarla un bot: Hyperliquid mantiene una sola posición por activo y se mezclarían.»; «Hay cambios sin aplicar»; «Actualizar bot»; «Cuenta compartida con coberturas. Nadie gestiona las posiciones abiertas de este bot: revísalas.»; al guardar una estrategia con bots: «Los bots siguen con su versión. Actualízalos cuando quieras aplicar los cambios.»

- [ ] **Step 1: tests que fallan:** el selector de cuenta de un bot no ofrece cuentas de coberturas y lo explica; «Actualizar bot» está desactivado con motivo si el bot está activo o con posición; el aviso de cuenta mixta aparece en lista y ficha; «Archivar» sustituye a «Eliminar».
- [ ] **Step 2:** Implementar. E2E a 1280 y 390 px sin desbordamiento horizontal.
- [ ] **Step 3:** Commit `feat(ui): account purpose, bot versions and mixed account notices`.

### Task 13: Cierre de la fase

- [ ] **Step 1:** Test `server/test/lab-ownership.test.js`: un `superuser` recibe 404 en estrategias, versiones y bots ajenos.
- [ ] **Step 2:** `npm run check` en la raíz; migrar dos veces un Postgres temporal; E2E contra Docker.
- [ ] **Step 3:** Ensayar la migración con una copia de producción **solo si el usuario la facilita**; si no, decirlo.
- [ ] **Step 4:** Actualizar `~/ObsidianVault/proyectos/testbotCobertura.md` (sin código) y commit `docs: record strategy lab phase 1`.

**Parada:** la fusión de 1B la aprueba el usuario tras leer el informe.
