#!/bin/sh
# Puertas del ejecutor de estrategias en el despliegue (deploy.yml, «Deploy por SSH").
# Son las secciones 1 a 3 de docs/runbooks/strategy-lab-4-predeploy.md, sin nadie a mano.
#
#   before           con la imagen nueva ya construida y ANTES de sustituir nada:
#                    interruptores, arquitectura, seccomp en Docker y la prueba en seco
#                    del aislamiento con los mismos ajustes que docker-compose.prod.yml.
#   runners-healthy  tras levantar los ejecutores y ANTES de tocar el servidor: los dos
#                    tienen que estar sanos.
#
# Sale con 1 y un ::error:: en cuanto algo falla. Se ejecuta desde la raiz del repo.
set -u

COMPOSE="${COMPOSE:-docker compose -f docker-compose.prod.yml}"
HEALTH_TRIES="${HEALTH_TRIES:-30}"
HEALTH_SLEEP="${HEALTH_SLEEP:-5}"
PROBE="/bin/setpriv --help | grep -q seccomp-filter && /bin/setpriv --no-new-privs --seccomp-filter /app/strategy.seccomp node src/strategy-runner/strategy-probe.js"

fail() { echo "::error::$1"; exit 1; }

# Valor de una variable en el servidor en marcha; vacio si no la tiene o no responde.
running_value() { $COMPOSE exec -T server printenv "$1" 2>/dev/null | tr -d '\r'; }

# Valor que recibira el servidor nuevo, segun la configuracion resuelta de compose.
new_value() {
  $COMPOSE config 2>/dev/null \
    | sed -n "s/^ *$1: *[\"']\{0,1\}\([^\"']*\)[\"']\{0,1\} *\$/\1/p" | head -n 1
}

# Con la ejecucion nueva encendida (en marcha o en la nueva), el despliegue solo sigue si
# el .env de la raiz lleva BOTS_PARITY_ACK=testnet-ok-AAAA-MM-DD: quien paso las
# comprobaciones de testnet lo pone, con su fecha, al encenderla
# (docs/runbooks/bots-parity-rollback.md, «Encender la ejecucion nueva»).
check_switches() {
  for name in BOTS_PARITY_ENABLED BOTS_LIVE_ACTIVATION_ENABLED; do
    echo "$name en marcha=$(running_value "$name") nuevo=$(new_value "$name")"
  done
  if [ "$(running_value BOTS_PARITY_ENABLED)" = true ] || [ "$(new_value BOTS_PARITY_ENABLED)" = true ]; then
    ack="$(new_value BOTS_PARITY_ACK)"
    if printf '%s\n' "$ack" | grep -qxE 'testnet-ok-[0-9]{4}-[0-9]{2}-[0-9]{2}'; then
      echo "BOTS_PARITY_ACK=$ack: comprobaciones de testnet acusadas, la ejecucion nueva sigue encendida"
    else
      fail 'BOTS_PARITY_ENABLED vale true sin BOTS_PARITY_ACK=testnet-ok-AAAA-MM-DD en el .env de la raiz: la ejecucion nueva de los bots no se despliega sin el acuse de las comprobaciones de testnet. Ponlo (quien las paso, con su fecha) o deja BOTS_PARITY_ENABLED=false. Ver docs/runbooks/bots-parity-rollback.md.'
    fi
  fi
}

check_host() {
  arch="$(uname -m)"
  case "$arch" in
    x86_64|aarch64) echo "arquitectura=$arch" ;;
    *) fail "Arquitectura $arch: el filtro seccomp de las estrategias solo admite x86_64 y aarch64." ;;
  esac
  security="$(docker info --format '{{.SecurityOptions}}' 2>/dev/null)" || security=''
  case "$security" in
    *seccomp*) echo 'docker_seccomp=si' ;;
    *) fail "Docker no anuncia seccomp (SecurityOptions: ${security:-ninguna}): los ejecutores no podrian aislar las estrategias." ;;
  esac
}

# La imagen nueva, con los ajustes de su servicio en compose (red, solo lectura, capacidades,
# no-new-privileges, pids, tmpfs), como el usuario del ejecutor y como el de un script.
check_probe() {
  for user in 0:1000 20000:20000; do
    rc=0
    out="$($COMPOSE run --rm --no-deps -T --user "$user" strategy-runner sh -c "$PROBE" 2>&1)" || rc=$?
    [ -z "$out" ] || printf '%s\n' "$out"
    echo "prueba_aislamiento usuario=$user rc=$rc"
    [ "$rc" = 0 ] || fail "La imagen nueva del ejecutor no aisla las estrategias en este host (usuario $user, rc=$rc)."
  done
}

check_runners_healthy() {
  for service in strategy-runner strategy-runner-live; do
    state=desconocido
    i=0
    while [ "$i" -lt "$HEALTH_TRIES" ]; do
      id="$($COMPOSE ps -q "$service" 2>/dev/null)"
      state="$( [ -n "$id" ] && docker inspect -f '{{.State.Health.Status}}' "$id" 2>/dev/null)" || state='no existe'
      [ "$state" = healthy ] && break
      i=$((i + 1))
      sleep "$HEALTH_SLEEP"
    done
    if [ "$state" != healthy ]; then
      echo "::error::================================================================"
      echo "::error::EL EJECUTOR $service NO ESTA SANO ($state)."
      echo "::error::Este workflow NO tiene vuelta atras automatica a la imagen anterior: el servidor NO se ha tocado,"
      echo "::error::pero bots y backtests pueden estar sin ejecutor. Volver a la imagen anterior a mano (docs/runbooks/bots-parity-rollback.md)."
      echo "::error::================================================================"
      exit 1
    fi
    echo "$service=healthy"
  done
}

case "${1:-}" in
  before) check_switches; check_host; check_probe; echo 'strategy_runner_preflight=pass' ;;
  runners-healthy) check_runners_healthy ;;
  *) echo "uso: $0 before|runners-healthy" >&2; exit 2 ;;
esac
