# ──────────────────────────────────────────────
# Hyperliquid Bot — Backend
# ──────────────────────────────────────────────
# Dev:  docker-compose up (node --watch, hot reload)
# Prod: docker-compose -f docker-compose.prod.yml up (node)

# === Base compartida ===
# Pin por digest (sha256) — supply-chain reproducibility. Refrescar
# manualmente tras revisar release notes y CVEs.
FROM node:22-alpine@sha256:8ea2348b068a9544dae7317b4f3aafcdc032df1647bb7d768a05a5cad1a7683f AS base
WORKDIR /app
COPY package*.json ./

# === Desarrollo (node --watch + hot reload) ===
# Nota: el target de desarrollo corre como root para evitar colisiones de
# cuota inotify con el usuario host (uid 1000 compartido). El hardening
# non-root se aplica solo en el target de produccion.
FROM base AS development
RUN npm ci
# Puntos de montaje de los sockets de los ejecutores: solo root y el grupo node.
# Igual en todas las imagenes: el volumen lo hereda del primero que lo monta.
RUN install -d -o root -g node -m 0750 /run/strategy /run/strategy-live
# El codigo se monta como volumen en docker-compose
EXPOSE 3001
STOPSIGNAL SIGTERM
# node --watch, como `npm run dev`: sin dependencias, y al recibir SIGTERM se lo
# pasa al servidor y espera a que acabe (cierre ordenado, stop_grace_period).
CMD ["node", "--watch", "index.js"]

# === Dependencias de produccion ===
FROM base AS production-deps
RUN npm ci --omit=dev

# === Ejecutor de scripts de usuario (sin red ni secretos; de npm, solo acorn) ===
# Dos contenedores usan esta imagen: ver strategy-runner y strategy-runner-live
# en docker-compose. Los limites van alli.
FROM node:22-alpine@sha256:8ea2348b068a9544dae7317b4f3aafcdc032df1647bb7d768a05a5cad1a7683f AS runner
WORKDIR /app
COPY src/strategy-runner/engine-version.js src/strategy-runner/run-job.js src/strategy-runner/child.js src/strategy-runner/server.js src/strategy-runner/governor.js src/strategy-runner/
COPY src/strategy-runner/strategy-child.js src/strategy-runner/strategy-host.js src/strategy-runner/strategy-client.js src/strategy-runner/strategy-probe.js src/strategy-runner/seccomp-filter.js src/strategy-runner/
COPY src/strategy-runner/channel.js src/strategy-runner/safe-json.js src/strategy-runner/simulator.js src/strategy-runner/
COPY src/strategy-runner/contract src/strategy-runner/contract/
COPY src/services/strategy-engine.core.js src/services/indicator-library.js src/services/
COPY src/errors/app-error.js src/errors/
# Lee los indicadores que usa un codigo, sin ejecutarlo (trabajo `analyze`).
COPY src/services/lab/indicator-usage.js src/services/lab/
COPY --from=production-deps /app/node_modules/acorn node_modules/acorn
# a+rX: los scripts corren con otros usuarios y Node lee este codigo como ellos.
# Filtro seccomp de los scripts: sin sockets, ni siquiera por loopback. Lo instala el
# setpriv de util-linux; si faltara, el ejecutor no correria nada y lo diria en /health.
# Version fija (la de Alpine 3.23 de la imagen base): uno sin --seccomp-filter, o en otra
# ruta, dejaria sin ejecutor tambien a los bots. Si Alpine la retira, el build falla:
# subirla aqui tras comprobarla. El build tambien falla si setpriv no instala el filtro
# o si un proceso con el filtro aun puede abrir sockets o mandar senales.
ARG SETPRIV_VERSION=2.41.6-r1
RUN apk add --no-cache "setpriv=${SETPRIV_VERSION}" \
 && node src/strategy-runner/seccomp-filter.js /app/strategy.seccomp \
 && /bin/setpriv --help | grep -q -- --seccomp-filter \
 && /bin/setpriv --no-new-privs --seccomp-filter /app/strategy.seccomp node src/strategy-runner/strategy-probe.js
RUN chmod -R a+rX /app && install -d -o root -g node -m 0750 /run/strategy
# Root con el grupo node, solo para dar a cada script un usuario propio: hueco N =
# 20000 + N. Sin root, el ejecutor no arranca. docker-compose le quita las
# capacidades salvo SETUID, SETGID y KILL.
USER 0:1000
ENV STRATEGY_RUNNER_CHILD_UID=20000 STRATEGY_RUNNER_FILTER=/app/strategy.seccomp
STOPSIGNAL SIGTERM
# --disable-sigusr1: un script no debe poder abrir el depurador de este proceso.
CMD ["node", "--disable-sigusr1", "src/strategy-runner/server.js"]

# === Produccion (dependencias minimas, usuario non-root) ===
FROM production-deps AS production
COPY . .
RUN chown -R node:node /app && install -d -o root -g node -m 0750 /run/strategy /run/strategy-live
USER node
EXPOSE 3001
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=15s --timeout=5s --retries=3 --start-period=30s \
  CMD node -e "fetch('http://localhost:3001/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "index.js"]
