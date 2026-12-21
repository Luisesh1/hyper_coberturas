# Antes de desplegar el laboratorio, fase 4 (contrato v2 y ejecución nueva)

Lista corta para esta versión. Primero lo que solo lee; después, una prueba en
seco de la imagen nueva del ejecutor en el servidor de producción, **antes** de
sustituir los ejecutores que están corriendo. Si algo falla, no se despliega.

**Las secciones 1 a 3 las hace solo el despliegue** (`.github/workflows/deploy.yml`,
con `scripts/deploy/strategy-runner-preflight.sh before`): tras construir la imagen
nueva y antes de sustituir nada. Si una falla, el job se para ahí y los ejecutores
y el servidor en marcha no se tocan. La prueba en seco usa `docker compose run` del
servicio `strategy-runner`, con los mismos ajustes de aislamiento que compose. El
despliegue también se para si `BOTS_PARITY_ENABLED` vale `true`, en el servidor en
marcha o en el nuevo, salvo con el acuse `BOTS_PARITY_ACK=testnet-ok-AAAA-MM-DD`
(docs/runbooks/bots-parity-rollback.md, «Encender la ejecución nueva»). Tras levantar los ejecutores, espera a que los dos estén
sanos (`runners-healthy`) antes de tocar el servidor; si no lo están, se para y lo
dice: no hay vuelta atrás automática a la imagen anterior. Las órdenes de abajo
sirven para repetirlas a mano.

## 1. Interruptores

- `docker exec testbot-server-prod printenv BOTS_PARITY_ENABLED`: vacío o
  `false`. La ejecución nueva se enciende solo después de pasar las
  comprobaciones de testnet (`server/src/scripts/lab-testnet-checks.js`).
- `docker exec testbot-server-prod printenv BOTS_LIVE_ACTIVATION_ENABLED`:
  anotar su valor. Con `BOTS_PARITY_ENABLED` apagado, ningún bot pasa a la
  ejecución nueva aunque este esté encendido.

Cada orden imprime solo esa variable. No leer el `.env` entero.

## 2. El host admite seccomp

- `uname -m` es `x86_64` o `aarch64` (el filtro mata cualquier otra arquitectura).
- `grep Seccomp /proc/self/status` devuelve una línea.
- `docker info --format '{{.SecurityOptions}}'` incluye `seccomp`.
- Los ejecutores **no** arrancan con `seccomp=unconfined` ni con un perfil propio
  que bloquee `seccomp` o `prctl`.

## 3. Prueba en seco de la imagen nueva del ejecutor

Con una etiqueta nueva, sin tocar los contenedores en marcha. `<img>` es esa
etiqueta:

```sh
docker run --rm --network none --read-only --tmpfs /tmp:mode=0700 \
  --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add KILL \
  --security-opt no-new-privileges:true --pids-limit 64 --user 0:1000 <img> \
  sh -c '/bin/setpriv --help | grep -q seccomp-filter && /bin/setpriv --no-new-privs --seccomp-filter /app/strategy.seccomp node src/strategy-runner/strategy-probe.js; echo rc=$?'
```

- Debe dar `rc=0` y nada más.
- Repetirla con `--user 20000:20000` (el usuario de un script).
- La imagen ya no se construye si setpriv no tiene `--seccomp-filter` o si la
  comprobación falla en la máquina que la construye. Esta prueba mira el host de
  producción, que puede ser distinto.

## 4. Al levantar `strategy-runner` y `strategy-runner-live`

Antes que el servidor, como dice DEPLOYMENT.md, 6.2:

- los dos están `healthy` (`docker inspect --format '{{.State.Health.Status}}' <contenedor>`);
- ninguno de sus logs dice «no puede aislar».

## 5. Concurrencia con los límites reales

En el ejecutor de backtests (pids_limit 64, 768m, 1 CPU), a la vez:

- una validación de la persona;
- un backtest de la cola;
- una validación de un agente.

No debe haber errores `EAGAIN` ni de `spawn`, ni OOM en `docker events`: cada
trabajo son ahora dos procesos de node. Mirar también una evaluación en el
ejecutor live de un bot legacy que ya exista.

## 6. Vuelta atrás preparada

- Dejar etiquetadas las imágenes actuales del ejecutor y del servidor.
- Si hay que volver atrás: `docs/runbooks/bots-parity-rollback.md`. En el primer
  despliegue no hay bots con la ejecución nueva.

## 7. Antes de migrar

- Copia de seguridad de la base.
- Ninguna transacción larga abierta sobre `bot_instances` ni `experiments`
  (`pg_stat_activity`, columna `xact_start`).
- La migración 061 comprueba su CHECK sobre `bot_instances` con un bloqueo
  exclusivo: con el tamaño de hoy es breve, y lleva `lock_timeout 10s`.

## 8. Después de desplegar

- `SELECT execution_profile, count(*) FROM bot_instances GROUP BY 1` da solo
  `legacy`.
- Las primeras `bot_runs` de cada bot legacy activo son como antes: mismos
  tamaños, y ningún `execution_profile_unknown` ni `runner_unavailable`.
- Los logs de coberturas no muestran errores nuevos.

## 9. Los primeros backtests largos

Llenan `funding_rates`. Vigilar que el presupuesto de peso de Hyperliquid
(`hl-weight-budget`) no estrangule las coberturas. El funding usa la cuota de
historial, que cede ante las coberturas.
