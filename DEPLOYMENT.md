# Guia de Despliegue — Hyperliquid Trading Bot

## Indice

1. [Requisitos previos](#1-requisitos-previos)
2. [Desarrollo — Inicio rapido](#2-desarrollo--inicio-rapido)
3. [Produccion — Despliegue paso a paso](#3-produccion--despliegue-paso-a-paso)
3.8. [Despliegue automatico (CI/CD)](#38-despliegue-automatico-cicd)
4. [Manejo de datos sensibles (Secrets)](#4-manejo-de-datos-sensibles-secrets)
5. [Backups y restauracion](#5-backups-y-restauracion)
6. [Mantenimiento](#6-mantenimiento)
7. [Troubleshooting](#7-troubleshooting)

---

## 1. Requisitos previos

| Componente | Version minima |
|------------|----------------|
| Docker     | 24.0+          |
| Docker Compose | v2 (integrado en Docker Desktop) |
| RAM servidor | 4 GB (produccion) |
| CPU servidor | 2 nucleos (produccion) |
| Disco      | 20 GB minimo   |

Los limites de memoria de los contenedores de produccion suman unos 3,5 GB: 1 GB
el servidor, 1 GB el ejecutor de los bots en real, 768 MB el de los backtests
(ajustable, seccion 3.3), 512 MB PostgreSQL y 128 MB nginx y el backup. En reposo
usan mucho menos. Si la maquina se queda sin memoria, el kernel mata primero a los ejecutores
(`oom_score_adj: 900`), no al servidor, que lleva las coberturas.

Verificar instalacion:

```bash
docker --version
docker compose version
```

---

## 2. Desarrollo — Inicio rapido

### 2.1 Clonar y configurar

```bash
git clone <url-del-repo>
cd testbotCobertura
```

### 2.2 Crear archivo .env en la raiz

```bash
cp .env.example .env
```

Editar `.env` y definir al menos:

```env
POSTGRES_PASSWORD=una_password_de_desarrollo
```

### 2.3 Configurar el servidor

```bash
cp server/.env.example server/.env
```

Para desarrollo los valores por defecto son suficientes. Opcionalmente genera secrets seguros:

```bash
# Generar JWT_SECRET
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# Generar SETTINGS_ENCRYPTION_KEY
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### 2.4 Levantar el sistema

```bash
docker compose up --build
```

Esperar a que todos los servicios esten saludables. Verificar:

```bash
docker compose ps
```

Todos los servicios deben mostrar `(healthy)` en su estado.

### 2.5 Acceder a la aplicacion

Abrir [http://localhost:5174](http://localhost:5174)

### 2.6 Crear usuario administrador

```bash
docker compose exec server npm run seed:dev
```

Credenciales por defecto: `admin` / `admin123` (solo desarrollo).

### 2.7 Comandos utiles en desarrollo

```bash
# Ver logs del backend en tiempo real
docker compose logs -f server

# Reiniciar solo el backend (sin reconstruir)
docker compose restart server

# Acceder a la base de datos
docker compose exec postgres psql -U testbot -d testbot

# Detener todo
docker compose down

# Detener y borrar volumenes (RESET TOTAL — borra datos)
docker compose down -v
```

---

## 3. Produccion — Despliegue paso a paso

### 3.1 Preparar el servidor

```bash
git clone <url-del-repo>
cd testbotCobertura
```

### 3.2 Crear .env en la raiz del proyecto

```bash
cp .env.example .env
```

Editar `.env` con valores de produccion:

```env
# Base de datos
POSTGRES_DB=testbot
POSTGRES_USER=testbot
POSTGRES_PASSWORD=<password-seguro-generado>

# URL del frontend (dominio real o IP del servidor)
CLIENT_URL=http://tu-servidor-ip

# Puerto externo de nginx (opcional, default 80)
# NGINX_PORT=80
```

**Generar password seguro para PostgreSQL:**

```bash
openssl rand -hex 24
```

### 3.3 Configurar server/.env

```bash
cp server/.env.example server/.env
```

Editar `server/.env` con valores de produccion:

```env
NODE_ENV=production
PORT=3001

# APIs externas (pueden quedarse con los defaults)
HL_API_URL=https://api.hyperliquid.xyz
HL_WS_URL=wss://api.hyperliquid.xyz/ws
# Red de firma (mainnet | testnet). Con los hosts oficiales es opcional (si se
# define, debe coincidir). Es OBLIGATORIA si HL_API_URL o HL_WS_URL no es un host
# oficial de Hyperliquid: sin ella el servidor no arranca.
# HL_NETWORK=mainnet

# OBLIGATORIO: generar valores unicos y seguros
JWT_SECRET=<valor-generado>
SETTINGS_ENCRYPTION_KEY=<valor-generado>
```

**Generar secrets:**

```bash
# JWT_SECRET (copiar y pegar en server/.env)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# SETTINGS_ENCRYPTION_KEY (copiar y pegar en server/.env)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**Fondeo cross-chain del asistente LP** (opcional, `server/.env` o `.env` de la raíz):

| Variable | Valores | Uso |
|---|---|---|
| `CROSS_CHAIN_FUNDING` | `off` · `read` · `execute` | `read` muestra saldos multi-red, plan y costos sin ejecutar bridges; `execute` permite firmarlos. Los docker-compose lo fijan en `execute` salvo que la raíz defina otro valor. |
| `CROSS_CHAIN_MONITOR_INTERVAL_MS` | ms (20000) | Cada cuánto se consulta el estado de los envíos en vuelo. |
| `LIFI_API_KEY` | opcional | Sube el límite de peticiones de Li.Fi. |
| `LIFI_API_URL`, `ACROSS_API_URL` | URLs | Solo para apuntar a otra instancia de las APIs. |

La migración `030_cross_chain_funding.sql` crea `cross_chain_plans`, `cross_chain_steps` y `gas_observations`. Los RPC de cada red (`UNI_RPC_*` y `UNI_FALLBACK_RPC_*`) se usan también para leer el gas: si la app de Alchemy no tiene una red habilitada, se usa el respaldo.

**Activar bots con dinero real** (solo en el `.env` de la **raiz**):

| Variable | Por defecto | Valores |
|---|---|---|
| `BOTS_LIVE_ACTIVATION_ENABLED` | `false` | Solo `true` permite activar bots en mainnet. Cualquier otro valor los deja apagados. |
| `BOTS_PARITY_ENABLED` | `false` | Solo `true` deja pasar bots a la ejecución nueva y activarlos. Encenderlo solo tras las comprobaciones de testnet (`docs/runbooks/bots-parity-rollback.md`). |

- Apagado, «Activar» y «Reanudar» aparecen desactivados con su motivo, y la API responde 403
  `BOT_LIVE_ACTIVATION_DISABLED`. En testnet (`HL_NETWORK`, o los hosts de testnet) no se aplica.
- Solo frena activar. Los bots que ya estaban activos se cargan al arrancar y siguen evaluando,
  abriendo, protegiendo y cerrando; pausarlos y detenerlos funciona siempre. Un bot pausado no
  se puede reanudar. No afecta a coberturas ni orquestadores.
- No encenderlo hasta cerrar lo pendiente antes del primer bot real: que se note si desaparece un
  SL ya puesto, que se quiten los SL/TP del bot al cerrar su parte, un tope de bots activos, que dos
  usuarios no puedan operar la misma wallet y las comprobaciones en testnet.
- Para aplicarlo: `docker compose -f docker-compose.prod.yml up -d --timeout 60 --wait server`. Reinicia el
  servidor: las coberturas se paran unos segundos. Despues recargar nginx (seccion 6.2, paso 7).

**Consumo de los backtests** (opcional, solo en el `.env` de la **raiz**):

Limitan el contenedor `strategy-runner`, donde corren los backtests y las
validaciones del editor. El de los bots en real (`strategy-runner-live`) no cambia.

| Variable | Por defecto | Valores |
|---|---|---|
| `STRATEGY_RUNNER_BATCH_SLOTS` | `1` | Backtests de la cola a la vez: `1` o `2`. Los demas esperan su turno. |
| `STRATEGY_RUNNER_MEMORY` | `768m` | Memoria maxima: entero con `m` o `g`, desde `512m`. |
| `STRATEGY_RUNNER_CPUS` | `1` | Nucleos maximos, p. ej. `0.5`. Sin pasar de los que tiene la maquina. |
| `STRATEGY_RUNNER_GOVERNOR` | `on` | `off` deja de adaptar los backtests a la maquina. |
| `STRATEGY_RUNNER_RESERVE` | `512m` | Memoria que se deja libre para el resto de la maquina. Entero con `m` o `g`. |
| `STRATEGY_RUNNER_CPU_SAVE` | `40` | Presion de CPU (%) desde la que solo corre un backtest. Menor que la siguiente. |
| `STRATEGY_RUNNER_CPU_WAIT` | `70` | Presion de CPU (%) desde la que los backtests de la cola se paran. |

- Compose las lee del `.env` de la raiz. **En `server/.env` no tienen efecto**, salvo
  `STRATEGY_RUNNER_BATCH_SLOTS` en desarrollo sin Docker (modo `embedded`), donde no
  hay limite de memoria ni de CPU.
- El backtest del editor no espera a la cola: tiene su propio hueco, que comparte con las
  validaciones, y mas prioridad de CPU. Mientras corre, el de la cola avanza mas lento.
- Para aplicarlas: `docker compose -f docker-compose.prod.yml up -d --wait strategy-runner`.
  Corta el backtest que este en marcha; no toca el servidor ni los bots.
- Con un valor no valido (`0` incluido, que quitaria el limite) el ejecutor no arranca y
  lo explica en `docker compose -f docker-compose.prod.yml logs strategy-runner`. Si el
  texto no es un numero o un tamano, es `docker compose` quien falla, y en todas sus
  ordenes, hasta corregir el `.env`.

**Los backtests de la cola se adaptan a la maquina.** El ejecutor mira cada 2 s la
memoria disponible y la presion de **toda** la maquina, no solo la suya:

| Modo | Cuando | Que hace |
|---|---|---|
| `normal` | Caben dos backtests (320 MB cada uno) sobre la reserva y la CPU esta por debajo de `CPU_SAVE` | Los de `STRATEGY_RUNNER_BATCH_SLOTS` |
| `ahorro` | Solo cabe uno, o la CPU llega a `CPU_SAVE`, o no se puede leer el estado | Uno |
| `espera` | No cabe ninguno, o la CPU llega a `CPU_WAIT` | No empieza ninguno y congela los que corren |

- Frenar es inmediato. Para acelerar hacen falta 15 s seguidos de margen, y sube de un
  modo en uno.
- Si la CPU esta llena, el contenedor de los backtests recibe la ultima parte (`cpu_shares: 64`
  frente a 1024). Incluye los del editor, que entonces tambien tardan mas.
- El plazo de un backtest no cuenta el tiempo que espera un nucleo libre (lo dice el kernel en
  `/proc/<pid>/task/<pid>/schedstat`): con la maquina ocupada tarda mas, pero no falla por eso.
  Dormir o despertar a ratos si cuenta. El tope de reloj es 10 veces el plazo, sin contar lo
  congelado (3 veces en el editor, y 10 s como poco). Si llega a el y mas de la mitad fue espera de
  nucleo, vuelve a la cola con `RUNNER_REQUEUE` («maquina muy ocupada»; en el editor se avisa de
  que la maquina esta ocupada); si no, es un fallo de plazo del script.
- Con un solo backtest a la vez (por defecto), `ahorro` no cambia nada: solo avisa.
- Los experimentos del Laboratorio solo se mandan al ejecutor si tiene un hueco libre y no
  esta en `espera`. Mientras, esperan en la cola y la pantalla dice por que (el motivo del
  ejecutor). Un backtest congelado deja su memoria del servidor a quien espera un backtest en
  pantalla, y la recupera, antes que nadie, al seguir y antes de leer su resultado.
- Un experimento devuelto a la cola por la maquina (`RUNNER_REQUEUE`) no gasta intento. Tras
  20 devoluciones acaba fallido con un mensaje de falta de recursos, no de error del script.
- Los bots en real no se regulan nunca. El backtest y las validaciones del editor tampoco:
  hay una persona esperando.
- **Si la CPU la ocupan otros durante horas**, tras 5 min parado un backtest avanza 1 min de
  cada 6, con la prioridad mas baja. Ese minuto tambien es compartido: con todos los nucleos
  llenos recibe en torno a una decima parte, y uno de 1 min de calculo puede tardar una hora.
- **Si falta memoria** no hay turnos, porque un proceso congelado la sigue ocupando. Si sigue
  faltando y bajando durante 30 s seguidos, o tras 10 min parado con falta de memoria en algun
  momento, se detiene el mas reciente con el codigo `RUNNER_REQUEUE`: no es un fallo del script ni cuenta como intento.
- La presion es `some avg10` de `/proc/pressure/cpu`: el porcentaje del tiempo en que algo
  espera turno. Este servidor ronda el 20 % sin problemas; por eso los umbrales estan en 40 y
  70. Si lo habitual sube, subirlos: `cat /proc/pressure/cpu`. Con `100`, la CPU casi nunca los para.
  Si el kernel no da ese dato, se usa la carga por nucleo: 1 por nucleo equivale a 50.

Para ver el modo y el motivo:

```bash
docker compose -f docker-compose.prod.yml exec strategy-runner node -e \
  "require('http').get({socketPath:'/run/strategy/runner.sock',path:'/health'},r=>r.pipe(process.stdout))"
```

**Comprobaciones tras desplegar.** Con `STRATEGY_RUNNER_BATCH_SLOTS=1` hasta tenerlas; dos a
la vez no estan probados. Cada trabajo de la cola y del editor deja una linea
`[strategy-runner] trabajo {...}` en `docker compose -f docker-compose.prod.yml logs strategy-runner`,
con `activeMs` (tiempo activo, sin lo congelado), `queuedMs` (esperando nucleo) y `outcome`.

- Latencia p95 de los bots en real, alternando ratos con y sin backtests.
- 24 h de presion de CPU y de memoria libre (`/proc/pressure/cpu`, `MemAvailable`).
- Contadores `oom_kill` de `memory.events` de cada contenedor.
- Tiempo en cada modo y numero de backtests devueltos a la cola (`RUNNER_REQUEUE`).
- Cuantos se devuelven por «maquina muy ocupada»: lineas con `"outcome":"starved"` (las
  devueltas por falta de memoria dicen `"requeue"`).
- Por trabajo, `queuedMs` frente a `activeMs`: cuanto espera nucleo un backtest normal.

**Experimentos del Laboratorio.** Tambien van en el `.env` de la raiz, pero los lee el
servidor: para aplicarlos hay que recrear el contenedor `server`. Un valor fuera de rango se
ignora y queda el valor por defecto.

| Variable | Por defecto | Valores |
|---|---|---|
| `LAB_CONCURRENCY` | `STRATEGY_RUNNER_BATCH_SLOTS` (`1` sin Docker) | Experimentos a la vez: `1` o `2`. Mas que los huecos del ejecutor no acelera nada y ocupa memoria del servidor. Dos a la vez no estan probados en el servidor. |
| `LAB_MAX_PENDING_PER_USER` | `20` | Experimentos en cola por usuario. |
| `LAB_MAX_COMBINATIONS` | `200` | Combinaciones por barrido (aun sin uso). |
| `LAB_MAX_CANDLES` | `20000` | Velas por prueba, hasta `20000`. |
| `LAB_LEASE_MS` | `60000` | Tras una caida, lo que tarda en recuperarse una prueba. Desde `15000`. |
| `LAB_MAX_ATTEMPTS` | `3` | Intentos antes de darla por fallida, hasta `10`. |
| `LAB_RETENTION_DAYS` | `180` | Dias que se guardan velas y operaciones. Metricas y decisiones, siempre. |

Si falla algo ajeno a la prueba (ejecutor, memoria, Hyperliquid), se reintenta hasta 20 veces sin gastar intento, esperando de 5 s a 5 min: algo mas de una hora. Despues queda fallida y lo explica. Mientras el ejecutor no responde a nadie, la cola espera y no gasta reintentos.

Al parar, el servidor tiene 60 s (`stop_grace_period`) antes de que Docker lo mate. Es solo un maximo: termina en cuanto acaba, asi que una parada normal tarda lo mismo que antes. Cubre el peor caso, unos 51 s: hasta 15 para las peticiones HTTP, 30 para las evaluaciones de coberturas, 3 para guardar las paradas de los bots y 3 para cerrar la base. Al sustituir un contenedor Docker usa el limite guardado en el antiguo (10 s si no lo tenia): por eso el despliegue pasa `--timeout 60`. Las pruebas en marcha vuelven a la cola en los 5 primeros.

En una maquina mas pequena, bajar primero la CPU (`STRATEGY_RUNNER_CPUS=0.5`) y
despues la memoria (`STRATEGY_RUNNER_MEMORY=512m`), siempre con un solo backtest a la
vez. Con 512 MB cabe uno de 20.000 velas; dos scripts que apuren su memoria a la vez, no:
el kernel corta uno y hay que repetirlo. Con media CPU todo tarda el doble, y los
plazos no cambian: 8 s por simulacion en el editor y 300 s en la pantalla de
backtesting. Un backtest que hoy se acerque a ellos dejara de terminar.

### 3.4 Construir y desplegar

```bash
docker compose -f docker-compose.prod.yml up --build -d
```

### 3.5 Verificar que todo funciona

```bash
# Ver estado de los contenedores (todos deben ser "healthy")
docker compose -f docker-compose.prod.yml ps

# Verificar health endpoint
curl http://localhost/api/health

# Verificar readiness completa
curl http://localhost/api/health/ready

# Verificar security headers
curl -I http://localhost
```

### 3.6 Crear usuario administrador

```bash
docker compose -f docker-compose.prod.yml exec server node src/scripts/seed-dev.js
```

**Cambiar inmediatamente** la contrasena del administrador desde la UI.

### 3.7 Configurar la wallet

1. Acceder a la UI
2. Ir a **Ajustes → Wallet**
3. Agregar direccion de la cuenta y clave privada (o API key)
4. La clave se almacena cifrada en la base de datos

---

## 3.8 Despliegue automatico (CI/CD)

A partir de la primera configuracion manual (pasos 3.1–3.7), los despliegues
siguientes a produccion se automatizan con GitHub Actions.

### 3.8.1 Flujo

```
push a main → ci.yml (lint + test + build) → si pasa → deploy.yml → SSH al servidor → build → comprobar configuracion → ejecutores → resto → recargar nginx → migrate → health check
```

`deploy.yml` se dispara con `workflow_run` cuando `ci.yml` termina en verde sobre
`main` — no duplica lint/test/build, solo se ejecuta si ya pasaron. Si CI falla,
`deploy.yml` ni se ejecuta y produccion no cambia.

### 3.8.2 Secrets de GitHub requeridos

Configurar en **Settings → Secrets and variables → Actions** del repo:

| Secret | Valor |
|--------|-------|
| `SERVER_HOST` | **IP** publica del servidor (no el dominio — ver nota abajo) |
| `SERVER_USER` | Usuario SSH de deploy en el servidor |
| `SERVER_SSH_KEY` | Llave privada SSH (formato PEM) con acceso a `SERVER_USER@SERVER_HOST` |
| `DEPLOY_PATH` | Ruta absoluta del repo clonado en el servidor (`/root/hyper_coberturas`) |

La llave publica correspondiente debe estar en `~/.ssh/authorized_keys` del
usuario de deploy en el servidor.

**Por que IP y no dominio:** al principio `SERVER_HOST` era el dominio
(`hypercover.luisesh1.duckdns.org`), pero `ssh-keyscan` fallaba desde el
runner de GitHub (resolucion DNS distinta a la del equipo local, causa
probable con DuckDNS). Se cambio a la IP fija del servidor y el SSH paso a
funcionar. El health check final necesita igual el dominio (para que nginx
resuelva el vhost/TLS por SNI), asi que `deploy.yml` lo tiene hardcodeado en
`env.PROD_DOMAIN` y usa `curl --resolve` para pinearlo a la IP del secret sin
depender de DNS. Si el servidor cambia de IP, actualizar `SERVER_HOST` (y
`PROD_DOMAIN` en el workflow si cambia el dominio).

**Nota de seguridad:** el deploy actual usa el usuario `root` del servidor
(`DEPLOY_PATH=/root/...`). Es lo que hay configurado hoy; conviene migrar a un
usuario sin privilegios con acceso `sudo` acotado a `docker compose` el dia que
haya tiempo, pero no bloquea activar el flujo automatico.

### 3.8.3 Proteger produccion con aprobacion manual

El workflow usa el **Environment** `production` de GitHub. Si en
**Settings → Environments → production** se agrega un *required reviewer*, cada
deploy queda pausado hasta que alguien lo aprueba manualmente desde la pestaña
Actions, aunque el push y el CI ya hayan pasado. Sin reviewers configurados el
deploy corre solo, apenas CI esta en verde.

### 3.8.4 Que hace el workflow en el servidor

```bash
cd $DEPLOY_PATH
git fetch origin main
git checkout <sha-exacto-que-paso-ci>
# y despues, los pasos 2 a 7 de la seccion 6.2, parando en el primero que falle
```

El servidor en marcha lleva las coberturas, asi que no se sustituye hasta que la
version nueva esta construida, su configuracion carga y los dos ejecutores de
estrategias estan sanos. Si falla algo de eso, el deploy para con el servidor
anterior **en marcha**, pero el repo y las imagenes ya son los nuevos: no lanzar
`up` a mano hasta corregirlo. Si lo que falla son los ejecutores, los bots y los
backtests pueden quedarse sin ejecutor hasta entonces.

Luego verifica `https://hypercover.luisesh1.duckdns.org/api/health` (pineado a
la IP de `SERVER_HOST`) con reintentos (hasta 50 s).
Tambien comprueba que los dos ejecutores siguen sanos.
Si algo de esto falla, el job de GitHub Actions queda en rojo — no hay
rollback automatico, hay que entrar por SSH y diagnosticar (ver seccion 7) o
volver a la version anterior (seccion 6.7).

### 3.8.5 Migraciones

El servidor aplica las migraciones al arrancar (`initSchema` en
`server/src/bootstrap/infra.js`), antes de abrir el WebSocket, arrancar ningun
bucle o escuchar HTTP; si una falla, el proceso sale sin servir nada. Asi el
codigo nuevo nunca corre sobre el esquema viejo. El `npm run migrate` del final
del despliegue solo lo confirma: no deberia aplicar nada.

`npm run migrate` corre en cada deploy. Las migraciones del proyecto son
aditivas (ver convencion en columnas nuevas / tablas nuevas, nunca se
reescriben migraciones ya aplicadas), asi que es seguro correrlas sin
intervencion manual. Si una migracion fuera destructiva, sacarla del flujo
automatico y aplicarla a mano siguiendo la regla de backup de la seccion 5.

#### Primera vez con la 053: si hay bots, revisarlos antes

La migracion 053 asigna un uso a cada wallet y puede pausar bots. Por eso, mientras
no exista la tabla `wallet_purposes`, el despliegue aborta si hay algun bot, activo
o no (codigo 11; el servidor anterior no se toca). Un administrador debe:

1. Sacar el informe de cuentas mixtas con la imagen nueva, que el despliegue abortado
   ya ha construido. Solo lee; no pegarlo en sitios publicos, lleva datos de cuentas:

   ```bash
   docker compose -f docker-compose.prod.yml run --rm --no-deps -T server \
     node src/scripts/ops/wallet-purpose-report.js
   ```
2. Revisar los bots que se pausarian y sus posiciones: pausar un bot no cierra nada.
   Resolver el informe si sale INCOMPLETO (`server/src/scripts/ops/README.md`).
3. Desplegar a mano desde el paso 4 de la seccion 6.2, aceptando solo alli el codigo
   11. El workflow seguira abortando mientras haya bots; `skip_db_gate` no lo evita.

Con la tabla creada, la comprobacion se salta sola en todos los despliegues.

#### Uso de las wallets: volver a una version anterior y actualizar otra vez

Desde la migracion 053 cada wallet de Hyperliquid es para coberturas o para
bots (tabla `wallet_purposes`). Una version anterior a la 053 arranca igual con
esa tabla, pero la ignora: puede crear coberturas en una wallet de bots, o
activar bots en una de coberturas. Por eso, mientras este la version anterior,
no crear coberturas ni activar bots en cuentas con el otro uso.

La 053 no se repite al actualizar otra vez. En su lugar, el servidor revisa en
cada arranque las wallets de bots con coberturas vivas: las pasa a coberturas,
pausa sus bots activos sin cerrar nada y avisa por Telegram. Despues de
actualizar, comprobarlo (solo lectura):

```bash
docker compose -f docker-compose.prod.yml logs server | grep wallet_purpose
docker compose -f docker-compose.prod.yml exec -T postgres psql -U testbot -d testbot \
  -c "SELECT address, purpose FROM wallet_purposes ORDER BY purpose, address"
```

- `wallet_purpose_corrected` con `corrected: true`: corregida. Revisar las
  posiciones de los bots pausados: nadie las gestiona.
- `corrected: false` o `wallet_purpose_check_failed`: no se pudo corregir. Esas
  coberturas pueden cerrar, reducir y cancelar, pero no abrir. Reiniciar el
  servidor para que lo intente otra vez o, si la cuenta no tiene bots sin
  archivar, cambiar su uso a coberturas
  (`PUT /api/settings/hyperliquid-accounts/:id/purpose` con `{"purpose":"hedge"}`).

Una wallet de coberturas con bots activados por la version anterior no se
corrige sola: esos bots no pueden enviar ordenes, tampoco de cierre. Pausarlos y
revisar sus posiciones.

#### Coberturas (063 y 064): volver a una version anterior y actualizar otra vez

Las migraciones 063 (`hedge_price_orientation`) y 064
(`deactivation_requested_at`) son aditivas: una version anterior arranca igual,
pero ignora las dos columnas. Al actualizar otra vez, la version nueva las cree:

- una proteccion que la anterior reactivo con `deactivation_requested_at` aun
  puesto se desactivaria sola (cerrando su short) aunque la persona la acabe de
  encender;
- una normal o dinamica con el estable como token0 que la anterior reactivo
  (disparos en el orden del pool) con `volatile_usd` aun puesto se reapuntaria
  como si sus precios fueran USD.

Por eso, despues de cualquier vuelta atras y **justo antes de actualizar otra
vez**, sin cierres de LP, desactivaciones ni reactivaciones en curso:

1. Anotar el momento de la vuelta atras en milisegundos y exportarlo
   (`export ROLLBACK_MS=...`; p. ej. `date -d '2026-12-21 10:00' +%s000`).
2. Vaciar las dos columnas en las filas que se tocaron desde entonces. Es
   conservador: una fila que no lo necesitaba solo queda como antigua (la
   dinamica con el estable como token0 se pausa y hay que recrearla, sin
   ordenes; la desactivacion pendiente la repite el bucle por la marca de LP
   cerrado o la persona).

```bash
docker compose -f docker-compose.prod.yml exec -T -e ROLLBACK_MS="$ROLLBACK_MS" postgres sh -c \
  'psql -v ON_ERROR_STOP=1 -v rollback_ms="$ROLLBACK_MS" -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
UPDATE protected_uniswap_pools
   SET hedge_price_orientation = NULL, deactivation_requested_at = NULL
 WHERE updated_at >= :rollback_ms;
SQL
```

3. Actualizar y, ya en marcha, sacar a mano el informe de coberturas
   (`server/src/scripts/list-hedge-deploy-risks.js`, cabecera del archivo) y
   revisar cada fila.

### 3.8.6 Volver a deploy manual

Si hace falta desactivar el flujo automatico temporalmente, basta con
deshabilitar el workflow desde la pestaña Actions → Deploy → "..." → Disable
workflow, y seguir con los pasos manuales de la seccion 6.2.

---

## 4. Manejo de datos sensibles (Secrets)

### 4.1 Tabla de secrets

| Variable | Proposito | Como generarlo | Donde va |
|----------|-----------|----------------|----------|
| `POSTGRES_PASSWORD` | Password de la base de datos | `openssl rand -hex 24` | `.env` (raiz) |
| `JWT_SECRET` | Firma de tokens de sesion | `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` | `server/.env` |
| `SETTINGS_ENCRYPTION_KEY` | Cifrado de claves privadas y tokens en la DB | `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` | `server/.env` |
| `CLIENT_URL` | Origen permitido para CORS | Definir manualmente (ej: `http://mi-servidor`) | `.env` (raiz) |

### 4.2 Reglas de seguridad

**HACER:**
- Generar secrets unicos y aleatorios para cada entorno
- Usar al menos 32 bytes (64 caracteres hex) para JWT_SECRET y SETTINGS_ENCRYPTION_KEY
- Usar passwords fuertes para PostgreSQL (minimo 24 caracteres)
- Proteger los archivos `.env` con permisos restrictivos: `chmod 600 .env server/.env`
- Rotar secrets periodicamente (ver seccion 4.3)

**NUNCA:**
- Commitear archivos `.env` al repositorio (`.gitignore` los excluye)
- Usar valores por defecto en produccion (`change-me`, `admin123`, etc.)
- Compartir secrets por canales no seguros (chat, email)
- Dejar `CLIENT_URL=*` en produccion
- Exponer el puerto de PostgreSQL (5432) al exterior

### 4.3 Rotacion de secrets

#### Rotar JWT_SECRET

Esto invalidara todas las sesiones activas. Los usuarios tendran que iniciar sesion de nuevo.

```bash
# 1. Generar nuevo secret
NEW_SECRET=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
echo "Nuevo JWT_SECRET: $NEW_SECRET"

# 2. Actualizar server/.env con el nuevo valor

# 3. Reiniciar el servidor
docker compose -f docker-compose.prod.yml restart server
```

#### Rotar SETTINGS_ENCRYPTION_KEY

**PELIGRO:** Cambiar esta clave hara que las claves privadas y tokens almacenados en la base de datos sean ilegibles. Solo rotar si se sospecha compromiso, y re-configurar wallets y Telegram despues.

```bash
# 1. Actualizar SETTINGS_ENCRYPTION_KEY en server/.env
# 2. Reiniciar el servidor
docker compose -f docker-compose.prod.yml restart server
# 3. Re-configurar wallets y Telegram desde la UI
```

#### Rotar POSTGRES_PASSWORD

```bash
# 1. Acceder al contenedor de postgres
docker compose -f docker-compose.prod.yml exec postgres psql -U testbot -d testbot

# 2. Cambiar la contrasena
ALTER USER testbot WITH PASSWORD 'nueva_password_segura';

# 3. Actualizar .env con la nueva password
# 4. Actualizar DATABASE_URL si esta definida manualmente en server/.env
# 5. Reiniciar el servidor
docker compose -f docker-compose.prod.yml restart server
```

---

## 5. Backups y restauracion

**Regla obligatoria del proyecto:** antes de cualquier proceso con alto impacto sobre la base de datos se debe crear un backup verificable. Esto aplica a restauraciones, migraciones delicadas, limpiezas masivas, reseteos, cambios manuales sobre datos, rotación de claves que afecten datos cifrados y cualquier operación con riesgo de pérdida o corrupción.

### 5.1 Backup manual

```bash
# Backup completo de la base de datos
docker compose -f docker-compose.prod.yml exec postgres \
  pg_dump -U testbot -d testbot --format=custom \
  -f /backups/testbot_$(date +%Y%m%d_%H%M%S).dump

# Listar backups existentes
docker compose -f docker-compose.prod.yml exec postgres ls -la /backups/
```

Checklist minima antes de continuar con una operación de alto impacto:

1. Generar el backup.
2. Confirmar que el archivo existe y tiene un tamaño razonable.
3. Si la operación es crítica, copiar también el backup fuera del contenedor o del host actual.
4. Solo entonces ejecutar el cambio sobre la base de datos.

### 5.2 Restaurar un backup

```bash
# 1. Detener el servidor (para evitar escrituras)
docker compose -f docker-compose.prod.yml stop server

# 2. Restaurar el backup
docker compose -f docker-compose.prod.yml exec postgres \
  pg_restore -U testbot -d testbot --clean --if-exists \
  /backups/testbot_20240101_120000.dump

# 3. Reiniciar el servidor
docker compose -f docker-compose.prod.yml start server
```

### 5.3 Backup automatico con cron

Agregar al crontab del servidor host (`crontab -e`):

```cron
# Backup diario a las 3:00 AM
0 3 * * * cd /ruta/al/proyecto && docker compose -f docker-compose.prod.yml exec -T postgres pg_dump -U testbot -d testbot --format=custom -f /backups/testbot_$(date +\%Y\%m\%d_\%H\%M\%S).dump

# Limpiar backups mayores a 30 dias (cada domingo a las 4:00 AM)
0 4 * * 0 cd /ruta/al/proyecto && docker compose -f docker-compose.prod.yml exec -T postgres find /backups -name "*.dump" -mtime +30 -delete
```

### 5.3.1 Despliegue y volcado nocturno

La migracion corre con `lock_timeout` de 10 s: si `pg_dump` (o una transaccion larga) tiene
la base, falla y el servidor nuevo se reinicia en bucle mientras las coberturas quedan sin
vigilar. Por eso `deploy.yml` ejecuta `server/src/scripts/predeploy-db-check.js` dentro del
servidor en marcha (el archivo entra por stdin) justo despues de construir y validar la
configuracion, **antes de reemplazar ejecutores o servidor**. Cuenta como ocupada una sesion con
`application_name` `pg_dump*` o cualquier transaccion de mas de 30 s (la app usa transacciones de
milisegundos; 30 s triplica el `lock_timeout`). Se ignoran la propia sesion y autovacuum.

- Antes mira los bots, solo mientras no exista `wallet_purposes` (seccion 3.8.5): `predeploy_bots_check=pass` si no hay ninguno, `=skipped` si la tabla ya existe, codigo 11 si hay alguno. Si la consulta falla, codigo 2. `predeploy_db_check=pass` solo sale si todo ha pasado.
- Espera hasta 180 s (comprueba cada 5 s). Si sigue ocupada, aborta con "el servidor anterior no se ha tocado y sigue en marcha"; relanza el deploy al terminar el volcado.
- Una transaccion **ociosa** (`idle in transaction`) de la **misma direccion** que la comprobacion (el contenedor del servidor en marcha) no cuenta: acaba al reemplazarlo y bloquear por ella impediria el despliegue que la arregla. Una consulta **en curso** de esa direccion si cuenta (sobrevive a parar el contenedor y mantiene candados). Si viene de otra direccion o de un socket distinto, tambien cuenta. Un `pg_dump` cuenta siempre, venga de donde venga.
- Cada consulta tiene un limite de 10 s (`PREDEPLOY_QUERY_TIMEOUT_MS`): una base que no responde termina con codigo 2, no se queda colgada.
- El workflow exige salida 0 **y** la linea `predeploy_db_check=pass` en la salida (con stdin vacio `node -` sale con 0 sin comprobar nada) y muestra la salida en el log. Con codigo 10 dice que la base esta ocupada; con 2, que la base de datos no responde (ver 6.2.1); con cualquier otro, incluido el 1 que devuelve `docker compose exec` si el servicio `server` no esta en marcha, o 137, que no se pudo ejecutar la comprobacion (mensaje neutro: mirar la salida). En todos los casos aborta sin tocar el servidor.
- Si la base esta ocupada y esa comprobacion impide justo el despliegue que arregla el problema, un lanzamiento **manual** (Run workflow) admite `skip_db_gate` (por defecto apagado). Nunca esta activo en los despliegues automaticos, solo el literal `true` lo activa y deja un `::warning::PUERTA DE BASE DE DATOS OMITIDA` en el log. La comprobacion de bots corre tambien entonces (`PREDEPLOY_ONLY_BOTS=true`), en un contenedor temporal de la version nueva por si el servidor en marcha esta caido; necesita que la base responda.
- No imprime credenciales ni consultas; solo pid, `application_name`, estado y edad.
- Los umbrales (`PREDEPLOY_MAX_TX_SECONDS` 30, `PREDEPLOY_WAIT_SECONDS` 180, `PREDEPLOY_POLL_SECONDS` 5, `PREDEPLOY_QUERY_TIMEOUT_MS` 10000) solo se pueden cambiar en el despliegue manual de la seccion 6.2 (`docker compose ... exec -T -e PREDEPLOY_WAIT_SECONDS=60 server node - < server/src/scripts/predeploy-db-check.js`); el workflow usa los valores por defecto.
- Probado contra Postgres real en `server/test/predeploy-db-check.test.js` y el bloque del workflow, con ssh/docker/git simulados, en `server/test/predeploy-gate-workflow.test.js`.
- Limite: la comprobacion es previa; un volcado que empiece despues puede aun hacer fallar la migracion. Mantener los despliegues fuera de la ventana de backup (3:00 AM, seccion 5.3).

### 5.4 Copiar backup al host

```bash
# Copiar ultimo backup del contenedor al host
docker cp testbot-postgres-prod:/backups/ ./backups/
```

---

## 6. Mantenimiento

### 6.1 Ver logs

```bash
# Todos los servicios
docker compose -f docker-compose.prod.yml logs -f

# Solo el backend
docker compose -f docker-compose.prod.yml logs -f server

# Ultimas 100 lineas
docker compose -f docker-compose.prod.yml logs --tail=100 server
```

### 6.2 Actualizar la aplicacion

> Con CI/CD activo (seccion 3.8) esto ocurre automaticamente en cada push a
> `main` que pase CI. Usar estos pasos solo para deploys manuales fuera de
> ese flujo (hotfix urgente, CI/CD deshabilitado, etc.).

```bash
# 1. Descargar cambios
git pull origin main

# 2. Construir, sin tocar lo que esta en marcha
docker compose -f docker-compose.prod.yml build

# 3. Comprobar que la configuracion del servidor carga (no conecta con nada)
docker compose -f docker-compose.prod.yml run --rm --no-deps -T server \
  node -e 'try { require("./src/config"); } catch (error) { console.error(error.message); process.exit(1); }'

# 4. Comprobar que ningun pg_dump ni transaccion larga tiene la base (la migracion
#    fallaria por lock_timeout con el servidor viejo ya parado). Debe terminar
#    con codigo 0 Y mostrar predeploy_db_check=pass (10 = ocupada, 2 = base sin
#    respuesta, 11 = hay bots por revisar, ver 3.8.5, otro = no se pudo ejecutar);
#    si no, NO seguir (ver 5.3.1). El 11 sale antes de mirar los volcados: ya
#    revisados los bots, comprobar a mano que no hay ningun pg_dump en marcha.
docker compose -f docker-compose.prod.yml exec -T server node - < server/src/scripts/predeploy-db-check.js

# 5. Arrancar solo los ejecutores de estrategias y esperar a que esten sanos
docker compose -f docker-compose.prod.yml up -d --wait --wait-timeout 150 strategy-runner strategy-runner-live

# 6. Cambiar el servidor, con 60 s para parar el anterior; arrancar el resto y esperarlo
docker compose -f docker-compose.prod.yml up -d --timeout 60 server
docker compose -f docker-compose.prod.yml up -d
docker compose -f docker-compose.prod.yml up -d --wait --wait-timeout 180 server

# 7. Recargar nginx: guarda la direccion del servidor anterior y responderia 502
docker compose -f docker-compose.prod.yml exec -T nginx nginx -t
docker compose -f docker-compose.prod.yml exec -T nginx nginx -s reload

# 8. Migraciones
docker compose -f docker-compose.prod.yml exec -T server npm run migrate

# 9. Verificar que todo esta saludable
docker compose -f docker-compose.prod.yml ps
curl http://localhost/api/health/ready
```

Seguir el orden y **parar en el primer paso que falle**. Hasta el 5 incluido, el
servidor anterior sigue en marcha con sus coberturas. Un solo `up --build -d` no
sirve: si un ejecutor no arranca, compose cancela tambien el arranque del servidor.

Si el servidor falla al arrancar (p. ej. por `lock timeout` en una migracion), nginx puede
quedarse en `Created` y la web caida aunque el servidor se recupere despues solo. Cuando el
servidor este `healthy`:

```bash
docker compose -f docker-compose.prod.yml up -d nginx
```

#### 6.2.1 La comprobacion previa dice que la base no responde

El despliegue se aborto sin tocar el servidor (sigue en marcha, si la base lo permite). Primero
mirar que pasa, con comandos que no borran nada:

```bash
docker compose -f docker-compose.prod.yml ps postgres
docker compose -f docker-compose.prod.yml logs --tail=50 postgres
# Si esta parado, arrancarlo (conserva los volumenes) y esperar a que este sano
docker compose -f docker-compose.prod.yml up -d postgres
docker compose -f docker-compose.prod.yml exec -T postgres pg_isready -U testbot -d testbot
```

Nunca usar `down -v`, `rm -v`, `volume rm` ni `system prune`: el volumen `postgres_data` es la
base. Con `pg_isready` respondiendo, relanzar el despliegue (Run workflow). Si el servidor
tambien estaba parado, arrancarlo con `up -d server` y comprobar `curl http://localhost/api/health/ready`.

### 6.3 Reiniciar servicios individuales

```bash
# Reiniciar solo el backend (sin reconstruir)
docker compose -f docker-compose.prod.yml restart server

# Aplicar un cambio de nginx/ (la configuracion va dentro de la imagen, no montada:
# `restart` o `nginx -s reload` seguirian usando la anterior)
docker compose -f docker-compose.prod.yml build nginx
docker compose -f docker-compose.prod.yml up -d --no-deps nginx
```

El despliegue automatico ya lo hace: reconstruye la imagen y el `up -d` recrea nginx.

#### Cabeceras de seguridad y CSP

Estan en `nginx/security-headers.conf` (y `security-headers-https.conf` para el bloque TLS).
Toda `location` con un `add_header` propio tiene que incluir ese archivo, o pierde todas las
demas. `connect-src` lleva hosts exactos: al cambiar un RPC del cliente, o al definir un
`VITE_UNI_RPC_*`, hay que anadir su host ahi o el navegador lo bloquea.

Comprobar despues de desplegar, desde fuera (el proxy de delante puede quitar o anadir cabeceras):

```bash
curl -sI https://<dominio>/ | grep -iE 'content-security|x-frame|x-content|referrer|permissions'
```

Un navegador con la PWA instalada sirve `index.html` desde su cache **con las cabeceras de
cuando lo guardo**: no aplica una CSP nueva hasta que acepta una version nueva del cliente. Un
despliegue que solo cambia nginx no le llega; para forzarlo, borrar los datos del sitio.

### 6.4 Acceder a la base de datos

```bash
docker compose -f docker-compose.prod.yml exec postgres psql -U testbot -d testbot
```

### 6.5 Monitoreo

El endpoint `/api/health/ready` devuelve el estado de todos los componentes:

```bash
curl -s http://localhost/api/health/ready | jq
```

Respuesta esperada:

```json
{
  "status": "ready",
  "checks": {
    "db": true,
    "hyperliquidWs": true,
    "bootstrapped": true
  }
}
```

Si `status` es `"degraded"`, revisar que componente falla en `checks`.

#### 6.5.1 Coberturas evaluadas hace poco (`hedges_evaluating`)

Cada cinco horas, `options-diagnostics.yml` comprueba en la base, solo leyendo y sin
llamar al exchange ni a ningun RPC, que lo activo se sigue evaluando. El registro es
publico: solo imprime un codigo.

| Codigo | Significado | Job |
|---|---|---|
| `pass` | todo lo activo se ha evaluado hace poco | verde |
| `none` | no hay nada activo que evaluar | verde |
| `stale` | algo lleva demasiado sin evaluarse | rojo |
| `unavailable` | no se pudo comprobar (SSH, contenedor, base o consulta) | rojo |

- Protecciones `delta_neutral`: ultima fila de `protection_decision_log`, limite **30 min**. El motor deja una cada 30 s aunque no opere, tambien en pausa de riesgo o en espera. `updated_at` no sirve: lo mueve ademas el refresco del pool.
- Orquestadores con LP: `last_evaluation_at`, limite **60 min**. Se evaluan cada 10 min; el limite cubre los 30 min que puede durar un cierre, mas un ciclo, mas un reinicio. La espera de 1 h tras un fallo se respeta (`next_eligible_attempt_at`).
- No se miran: protecciones `static` (sin bucle, sus ordenes ya estan en el exchange) y `dynamic` (no guardan cuando se evaluaron), ni orquestadores sin LP.
- Los limites suponen los intervalos por defecto. Si se alargan `DELTA_NEUTRAL_EVAL_INTERVAL_MS` o `LP_ORCHESTRATOR_EVAL_INTERVAL_MS`, subirlos tambien en el workflow.

Con `stale`, mirar en la web la proteccion y el orquestador, y despues los logs del
servidor. Un orquestador tambien da `stale` si espera a una persona: proteccion por
reconciliar (`protection_reconcile_required`) o tokens del LP por cobrar
(`lp_orchestrator_eval_needs_collect`). `unavailable` durante un despliegue es
normal: repetirlo al terminar.

### 6.6 Uso de disco

```bash
# Ver tamano de volumenes Docker
docker system df -v | grep testbot

# Ver tamano de la base de datos
docker compose -f docker-compose.prod.yml exec postgres \
  psql -U testbot -d testbot -c "SELECT pg_size_pretty(pg_database_size('testbot'));"
```

### 6.7 Volver a la version anterior

Las versiones sin ejecutores de estrategias (`e4e77db` y anteriores) no conocen la
marca de "posicion sin SL/TP confirmado" (`pendingProtection`): al volver a una de
ellas, esos bots aparecen sanos y **la posicion desprotegida deja de verse**. Por
eso se empieza por ahi.

**1. Parar los despliegues automaticos** (seccion 3.8.6), o el siguiente push a
`main` volvera a instalar la version nueva.

**2. Listar los bots con la marca.** Solo lee:

```bash
docker compose -f docker-compose.prod.yml exec -T postgres sh -c \
  'PGOPTIONS="-c default_transaction_read_only=on" psql -x -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
SELECT b.id AS bot, b.user_id AS usuario, b.status AS estado,
       a.alias AS cuenta, a.address AS direccion,
       m ->> 'asset' AS activo, m ->> 'side' AS lado,
       m ->> 'confirmed' AS posicion_vista,
       m ->> 'missing' AS falta,
       COALESCE(m ->> 'entryPrice', m ->> 'referencePrice') AS precio_entrada,
       COALESCE(m ->> 'entrySize', m ->> 'requestedSize') AS cantidad,
       b.stop_loss_pct, b.take_profit_pct
  FROM bot_instances b
  LEFT JOIN hyperliquid_accounts a ON a.id = b.hyperliquid_account_id
 CROSS JOIN LATERAL (
       SELECT CASE WHEN b.runtime_context_json LIKE '%"pendingProtection"%'
                   THEN b.runtime_context_json::jsonb -> 'pendingProtection' END AS m
     ) marca
 WHERE m IS NOT NULL
 ORDER BY b.id;
SQL
```

**3. Proteger a mano cada posicion de la lista.** En Hyperliquid, con esa cuenta,
comprobar si la posicion existe (`posicion_vista` distinto de `true` significa que
el bot no llego a verla) y ponerle el SL y el TP que falten, o cerrarla. Incluye los
bots pausados y parados. Repetir la consulta justo antes del paso 4, por si hay
alguno nuevo.

**4. Volver a la version anterior:**

```bash
git fetch origin main
git checkout <sha-anterior>
docker compose -f docker-compose.prod.yml build
docker compose -f docker-compose.prod.yml up -d --timeout 60 server
docker compose -f docker-compose.prod.yml up -d
docker compose -f docker-compose.prod.yml up -d --wait --wait-timeout 180 server
docker compose -f docker-compose.prod.yml exec -T nginx nginx -t
docker compose -f docker-compose.prod.yml exec -T nginx nginx -s reload
curl http://localhost/api/health/ready
```

Las coberturas se paran unos 10 segundos. No hay que deshacer migraciones de
`e4e77db` en adelante: las que hubiera son aditivas.

**5. Quitar los dos ejecutores**, solo si la version a la que se vuelve no los
tiene en su `docker-compose.prod.yml`. Compose ya no los conoce y seguirian
ocupando memoria:

```bash
docker rm -f testbot-strategy-runner-prod testbot-strategy-runner-live-prod
```

Si la version anterior si tiene ejecutores, usar los pasos 2 a 8 de la seccion 6.2
tras el `git checkout`, y saltarse este.

---

## 7. Troubleshooting

### El servidor no arranca

**Sintoma:** `testbot-server-prod` en estado `unhealthy` o `restarting`

```bash
# Ver logs del servidor
docker compose -f docker-compose.prod.yml logs server
```

**Causas comunes:**
- `JWT_SECRET inseguro o ausente en producción` → Generar un JWT_SECRET seguro en `server/.env`
- `SETTINGS_ENCRYPTION_KEY es obligatoria en producción` → Generar en `server/.env`
- `CLIENT_URL=* no está permitido en producción` → Definir `CLIENT_URL` con URL concreta en `.env`
- `DATABASE_URL es requerido en producción` → Se inyecta automaticamente por docker-compose, verificar que postgres esta healthy

### La base de datos no conecta

```bash
# Verificar que postgres esta corriendo
docker compose -f docker-compose.prod.yml ps postgres

# Verificar health check
docker compose -f docker-compose.prod.yml exec postgres pg_isready -U testbot

# Verificar que POSTGRES_PASSWORD coincide
docker compose -f docker-compose.prod.yml exec postgres env | grep POSTGRES
```

### WebSocket no conecta

```bash
# Verificar que el servidor esta escuchando
docker compose -f docker-compose.prod.yml exec server node -e "fetch('http://localhost:3001/api/health').then(r=>r.json()).then(console.log)"

# Verificar que nginx esta proxy-ando
curl -i -N -H "Connection: Upgrade" -H "Upgrade: websocket" http://localhost/ws
```

### Reset total (BORRA TODOS LOS DATOS)

```bash
# Detener y eliminar contenedores + volumenes
docker compose -f docker-compose.prod.yml down -v

# Reconstruir desde cero
docker compose -f docker-compose.prod.yml up --build -d

# Re-crear usuario admin
docker compose -f docker-compose.prod.yml exec server node src/scripts/seed-dev.js
```

---

## Arquitectura de red

```
Internet / LAN
       │
       ▼
┌──────────────┐
│  nginx:80    │  ← Unico punto de entrada
│  (reverse    │
│   proxy)     │
└──────┬───────┘
       │  testbot-network (bridge)
       │
  ┌────┴────┐
  │         │
  ▼         ▼
┌─────┐  ┌──────────────┐
│ /ws │  │ /api/*       │
└──┬──┘  └──────┬───────┘
   │            │
   ▼            ▼
┌──────────────────┐
│  server:3001     │  ← Backend Node.js
│  (Express + WS)  │
└────────┬─────────┘
         │
         ▼
┌──────────────────┐     ┌──────────────────┐
│  postgres:5432   │     │  Hyperliquid API  │
│  (datos)         │     │  (externo)        │
└──────────────────┘     └──────────────────┘
```

Ningun servicio excepto nginx expone puertos al exterior.
