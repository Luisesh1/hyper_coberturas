#!/bin/sh
# Informe de coberturas para el despliegue (deploy.yml, «Deploy por SSH»), ANTES de
# sustituir nada: cuantas protecciones necesitan revision tras este cambio
# (server/src/scripts/list-hedge-deploy-risks.js, contra la base en marcha).
#
# Solo informa: nunca para el despliegue (sale siempre con 0).
# El log de Actions es PUBLICO: aqui solo salen cuentas por categoria
# (hedge_deploy_risks_<categoria>=N). Ni ids, ni activos, ni direcciones, ni
# estados, ni el texto de un error. La lista completa se saca a mano en el
# servidor:
#   docker compose -f docker-compose.prod.yml exec -T server node - < server/src/scripts/list-hedge-deploy-risks.js
#
# Se ejecuta desde la raiz del repo. El archivo entra por stdin: la imagen en
# marcha aun no lo lleva.
set -u

COMPOSE="${COMPOSE:-docker compose -f docker-compose.prod.yml}"
# Nunca retiene el despliegue: pasado el plazo se corta y cuenta como no disponible.
# La consulta tiene ademas su propio statement_timeout (15 s) en el script.
TIMEOUT_SEC="${HEDGE_RISKS_TIMEOUT_SEC:-60}"
if ! command -v timeout > /dev/null 2>&1; then
  echo 'hedge_deploy_risks=unavailable'
  echo '::warning::Sin la orden timeout en el servidor no se lanza el informe de coberturas (no para el despliegue).'
  exit 0
fi

out="$(timeout -k 5 "$TIMEOUT_SEC" $COMPOSE exec -T -e HEDGE_RISKS_SUMMARY=true server node - < server/src/scripts/list-hedge-deploy-risks.js 2>/dev/null)" || true
# Solo las lineas de cuenta, aunque el script dijera otra cosa.
counts="$(printf '%s\n' "$out" | grep -E '^hedge_deploy_risks_[a-z0-9_]+=[0-9]+$' || true)"
if ! printf '%s\n' "$counts" | grep -q '^hedge_deploy_risks_total='; then
  echo 'hedge_deploy_risks=unavailable'
  echo '::warning::No se pudo obtener el informe de coberturas (no para el despliegue). Revisalo a mano en el servidor con server/src/scripts/list-hedge-deploy-risks.js.'
  exit 0
fi
printf '%s\n' "$counts"
total="$(printf '%s\n' "$counts" | sed -n 's/^hedge_deploy_risks_total=//p')"
if [ "$total" != 0 ]; then
  echo "::warning::Hay $total protecciones o coberturas que revisar tras este despliegue (cuentas arriba). La lista, solo a mano en el servidor: server/src/scripts/list-hedge-deploy-risks.js."
fi
exit 0
