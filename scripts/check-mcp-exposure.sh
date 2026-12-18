#!/usr/bin/env bash
# Comprueba desde fuera qué deja ver el servidor a los agentes (MCP) y que lo demás sigue
# como estaba. No usa tokens ni crea nada: el registro y el token se prueban con datos
# que no valen, a propósito. Guía: docs/runbooks/strategy-lab-mcp.md, sección 7.
#
# Cada vez gasta 1 de los 20 registros por hora de tu red en /oauth/register (se rechaza
# antes de guardar nada, pero cuenta) y 2 de los 60 tokens rechazados por minuto en /mcp.
#
#   scripts/check-mcp-exposure.sh https://tudominio.com            # con portal de acceso (Authelia)
#   scripts/check-mcp-exposure.sh http://localhost:5174 --sin-portal
#
# --sin-portal: no hay nada delante que pida iniciar sesión (desarrollo, o sin Authelia).
# Sale con 0 si todo está bien y con el número de fallos si no.
set -uo pipefail

BASE="${1:-}"
PORTAL=1
[[ "${2:-}" == "--sin-portal" ]] && PORTAL=0
if [[ ! "$BASE" =~ ^https?://[^/]+$ ]]; then
  echo "Uso: $0 https://tudominio.com [--sin-portal]   (solo el origen, sin / final)" >&2
  exit 64
fi

FAILS=0
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

ok() { printf '  OK     %s\n' "$1"; }
bad() { printf '  FALLA  %s\n' "$1"; FAILS=$((FAILS + 1)); }

# req MÉTODO RUTA [args de curl...]: deja el estado en $STATUS, cabeceras en $TMP/h, cuerpo en $TMP/b.
req() {
  local method="$1" path="$2"; shift 2
  STATUS="$(curl -sS --path-as-is --max-time 15 -o "$TMP/b" -D "$TMP/h" -w '%{http_code}' -X "$method" "$@" "$BASE$path" 2>"$TMP/e")" || STATUS="000"
}
header() { grep -i "^$1:" "$TMP/h" | tail -n1 | cut -d: -f2- | tr -d '\r' | sed 's/^ *//'; }
body_has() { grep -q -- "$1" "$TMP/b"; }
is_redirect_or_401() { [[ "$STATUS" =~ ^(301|302|303|307|401)$ ]]; }

echo "Comprobando $BASE ($([[ $PORTAL == 1 ]] && echo 'con portal de acceso' || echo 'sin portal'))"

echo "1. Lo que tiene que ser público"
for path in /.well-known/oauth-protected-resource /.well-known/oauth-protected-resource/mcp; do
  req GET "$path"
  if [[ "$STATUS" == 200 ]] && body_has "\"resource\":\"$BASE/mcp\""; then ok "GET $path: 200 y resource=$BASE/mcp"
  else bad "GET $path: esperaba 200 con resource=$BASE/mcp, llegó $STATUS"; fi
done
req GET /.well-known/oauth-authorization-server
if [[ "$STATUS" == 200 ]] && body_has "\"issuer\":\"$BASE\""; then ok "GET /.well-known/oauth-authorization-server: 200 e issuer=$BASE"
else bad "GET /.well-known/oauth-authorization-server: esperaba 200 con issuer=$BASE, llegó $STATUS"; fi

req POST /mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
if [[ "$STATUS" == 401 ]] && [[ "$(header www-authenticate)" == *"resource_metadata=\"$BASE/.well-known/oauth-protected-resource"* ]]; then
  ok "POST /mcp sin token: 401 con WWW-Authenticate intacto"
else bad "POST /mcp sin token: esperaba 401 con WWW-Authenticate (resource_metadata), llegó $STATUS: $(header www-authenticate)"; fi

req POST /mcp -H 'authorization: Bearer hca_no-vale' -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
if [[ "$STATUS" == 401 ]] && [[ "$(header www-authenticate)" == *'error="invalid_token"'* ]]; then ok "POST /mcp con un token que no vale: 401 invalid_token (la cabecera Authorization llega)"
else bad "POST /mcp con token falso: esperaba 401 invalid_token, llegó $STATUS: $(header www-authenticate)"; fi

req POST /oauth/register -H 'content-type: application/json' --data '{"client_name":"comprobacion","redirect_uris":["https://no-vale.invalid/cb"]}'
if [[ "$STATUS" == 400 ]] && body_has '"error"'; then ok "POST /oauth/register con una vuelta no permitida: 400 de OAuth (no se registra nada)"
else bad "POST /oauth/register: esperaba 400 con error de OAuth, llegó $STATUS"; fi

req POST /oauth/token -H 'content-type: application/x-www-form-urlencoded' --data 'grant_type=authorization_code&client_id=hcc_no-existe&code=no-vale&code_verifier=no-vale&redirect_uri=https%3A%2F%2Fno-vale.invalid%2Fcb'
if [[ "$STATUS" =~ ^(400|401)$ ]] && body_has '"error"'; then ok "POST /oauth/token con datos que no valen: $STATUS de OAuth"
else bad "POST /oauth/token: esperaba 400 o 401 con error de OAuth, llegó $STATUS"; fi

# Con una aplicación que no existe el servidor responde 401 invalid_client. Un 401 pelado
# (sin el JSON de OAuth) sería del portal, no del servidor.
req POST /oauth/revoke -H 'content-type: application/x-www-form-urlencoded' --data 'client_id=hcc_no-existe&token=no-vale'
if [[ "$STATUS" =~ ^(400|401)$ ]] && body_has '"error"' && ! [[ "$(header location)" ]]; then ok "POST /oauth/revoke: $STATUS de OAuth, sin redirigir"
else bad "POST /oauth/revoke: esperaba 400 o 401 con error de OAuth y sin redirección, llegó $STATUS $(header location)"; fi

echo "2. Lo que sigue detrás del inicio de sesión"
req GET '/oauth/authorize?response_type=code&client_id=hcc_no-existe'
if [[ $PORTAL == 1 ]]; then
  if is_redirect_or_401; then ok "GET /oauth/authorize: $STATUS del portal"; else bad "GET /oauth/authorize: esperaba que el portal pidiera sesión, llegó $STATUS"; fi
else
  if [[ "$STATUS" == 400 ]]; then ok "GET /oauth/authorize con una aplicación que no existe: 400, sin redirigir a nadie"; else bad "GET /oauth/authorize: esperaba 400, llegó $STATUS"; fi
fi
req GET /mcp
if [[ $PORTAL == 1 ]]; then
  if is_redirect_or_401; then ok "GET /mcp: $STATUS del portal (solo POST es público)"; else bad "GET /mcp: esperaba el portal, llegó $STATUS"; fi
else
  if [[ "$STATUS" == 405 ]]; then ok "GET /mcp: 405, solo POST"; else bad "GET /mcp: esperaba 405, llegó $STATUS"; fi
fi
for path in /api/strategies /oauth/../api/strategies /mcp/../api/strategies /.well-known/oauth-authorization-server/../../api/strategies; do
  req GET "$path"
  if is_redirect_or_401 || [[ "$STATUS" =~ ^(400|404)$ ]]; then ok "GET $path: $STATUS (nada sin sesión)"
  else bad "GET $path: llegó $STATUS; sin sesión no debería responder nada"; fi
done
req GET /autorizar-agente
if [[ $PORTAL == 1 ]]; then
  if is_redirect_or_401; then ok "GET /autorizar-agente: $STATUS del portal"; else bad "GET /autorizar-agente: esperaba el portal, llegó $STATUS"; fi
else
  ok "GET /autorizar-agente: $STATUS (la página pide sesión por su cuenta)"
fi

echo "3. Cabeceras de seguridad en lo público"
for path in /.well-known/oauth-authorization-server /mcp; do
  if [[ "$path" == /mcp ]]; then req POST /mcp -H 'content-type: application/json' --data '{}'; else req GET "$path"; fi
  missing=()
  [[ "$(header x-frame-options)" == DENY ]] || missing+=("X-Frame-Options: DENY")
  [[ "$(header x-content-type-options)" == nosniff ]] || missing+=("X-Content-Type-Options: nosniff")
  [[ "$(header content-security-policy)" == *"frame-ancestors 'none'"* ]] || missing+=("Content-Security-Policy con frame-ancestors 'none'")
  [[ -n "$(header referrer-policy)" ]] || missing+=("Referrer-Policy")
  if [[ "$BASE" == https://* ]]; then [[ -n "$(header strict-transport-security)" ]] || missing+=("Strict-Transport-Security"); fi
  if [[ ${#missing[@]} == 0 ]]; then ok "$path: cabeceras de seguridad presentes"; else bad "$path: faltan ${missing[*]}"; fi
done

echo
if [[ $FAILS == 0 ]]; then echo "Todo bien."; else echo "$FAILS fallo(s). No actives MCP_PUBLIC_URL, o quítalo, hasta corregirlos."; fi
exit "$FAILS"
