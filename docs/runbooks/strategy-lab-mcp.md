# Agentes por MCP: conexión y exposición

**Estado:** listo para desplegar. En producción, `MCP_PUBLIC_URL` se queda **sin definir**
hasta cumplir la sección 2. Sin ella, `/mcp` y las rutas de OAuth no existen (404).

Con esto, una aplicación como ChatGPT, Claude o Claude Code puede ver, versionar y probar
las estrategias de una persona en el Laboratorio, si la persona lo permite. **No puede**
mover dinero, activar ni parar bots, ver claves ni cuentas, ni tocar las coberturas.

Permisos que puede pedir una aplicación:

| Permiso | Qué deja hacer |
|---|---|
| Ver (`read`) | Leer estrategias, versiones, pruebas, decisiones y el estado de los bots, sin cuentas, saldos ni tamaños. |
| Investigar (`research`) | Además: crear estrategias, guardar versiones, comprobar código, lanzar y cancelar pruebas, anotar decisiones. |
| Proponer (`propose`) | Existe en la base de datos, pero ninguna aplicación puede pedirlo ni recibirlo hasta la fase 5. |

Las pruebas que lanza una aplicación van detrás de las de la persona, y su trabajo en el
ejecutor de scripts va en un carril propio de baja prioridad (`agent`).

## 1. Qué queda público y qué no

Público quiere decir sin iniciar sesión en la web. Todo lo de esta tabla exige además un
token de la aplicación o solo da datos públicos.

| Ruta | Método | ¿Pública? | Por qué |
|---|---|---|---|
| `/mcp` | POST | Sí | Lo que usa la aplicación. Sin un token válido responde 401. |
| `/.well-known/oauth-protected-resource` y `/.well-known/oauth-protected-resource/mcp` | GET | Sí | Dónde se pide el acceso. Datos públicos. |
| `/.well-known/oauth-authorization-server` | GET | Sí | Cómo se pide el acceso. Datos públicos. |
| `/oauth/register` | POST | Sí | La aplicación se registra sola. Limitado: 20 por hora y red, y 1000 sin usar en total. |
| `/oauth/token` | POST | Sí | Canjea el código y renueva el acceso. |
| `/oauth/revoke` | POST | Sí | La aplicación se desconecta. Solo acepta sus propios tokens. |
| `/oauth/authorize` | GET | **No** | Lleva a la pantalla de permiso: tiene que verla una persona con su sesión. |
| `/autorizar-agente` (pantalla de permiso) | GET | **No** | Igual que el resto de la web. |
| `/api/…`, `/ws` y el resto de la web | todos | **No** | Sin cambios. |

## 2. Antes de activarlo

1. **Las cabeceras de seguridad de nginx tienen que estar en producción.** Son las de
   `nginx/security-headers.conf` y, con HTTPS, `security-headers-https.conf`. Compruébalo
   desde fuera:

   ```sh
   curl -sI https://tudominio.com/ | grep -iE 'x-frame-options|content-security-policy|x-content-type-options'
   ```

   Tiene que salir `X-Frame-Options: DENY`, una CSP con `frame-ancestors 'none'` y
   `X-Content-Type-Options: nosniff`. Hasta que salgan, deja `MCP_PUBLIC_URL` sin definir.
2. **El ejecutor y el servidor se despliegan juntos.** El servidor manda trabajo al carril
   `agent`, y un ejecutor anterior lo rechaza: fallarían las comprobaciones de código de las
   aplicaciones (las coberturas y los bots no se ven afectados). Los dos
   `docker-compose*.yml` ya ponen `STRATEGY_RUNNER_LANES: interactive,batch,agent`. Primero
   el ejecutor, después el servidor (DEPLOYMENT.md, 6.2).
3. **Migraciones 057 y 058.** Se aplican solas al arrancar. La 058 añade la versión de
   sesión: las sesiones web abiertas siguen valiendo hasta que esa persona cambie su
   contraseña.
4. **HTTPS en el puerto 443.** Claude lo exige, y `MCP_PUBLIC_URL` tiene que ser `https://`.
5. **Puerta obligatoria: el servidor ve la IP real de quien conecta.** No definas
   `MCP_PUBLIC_URL` hasta que los pasos de abajo salgan como se indica. Ver la sección 2.1.

### 2.1. La IP real (puerta obligatoria)

**Por qué.** Los límites por IP (los de nginx y los del servidor) solo protegen si cada
cliente tiene su IP. El contenedor de nginx publica los puertos 80 y 443, pero su bloque
HTTPS está comentado y no lleva Authelia. Así que, si el dominio tiene HTTPS y Authelia,
**hay otro proxy delante**, y sin ajustes nginx ve la IP de ese proxy para todo el mundo.
El servidor confía en un solo salto (`trust proxy` = 1) y toma esa misma IP. Entonces:

- `/oauth/register`: 20 por hora **para todo el mundo**;
- `/oauth/*`: 120 por minuto para todo el mundo, y el límite general de la API, 100 por
  minuto para todo el mundo;
- los tokens rechazados en `/mcp` (60 por minuto) se cuentan juntos: quien pruebe tokens
  falsos hace que los demás tokens falsos reciban 429. Los tokens válidos entran siempre;
- las zonas de nginx (`api` para la web y `mcp` para los agentes) tendrían una sola
  clave: la web de todas las personas compartiría 10 peticiones por segundo.

**Qué hace hoy `docker-compose.prod.yml`.** Publica `${NGINX_PORT:-80}:80` y
`${NGINX_TLS_PORT:-443}:443` en **todas** las interfaces de la máquina (IPv4 e IPv6).
Ningún otro servicio publica puertos. No sé qué hay delante en producción: no lo he
comprobado.

**Antes de empezar:** las reglas de Authelia de la sección 4 tienen que estar puestas.
Sin ellas, el proxy de delante manda la petición a la página de inicio de sesión y nunca
llega al nginx del contenedor: no saldrá ninguna línea en el paso 2. La marca va en el
`User-Agent`, que nginx guarda en su registro, y sobre una ruta que Authelia deja pasar
**sin nada después** (`?…` la saca de la regla: Authelia compara también la consulta).
Con `MCP_PUBLIC_URL` sin definir, el servidor responde 404, pero nginx anota la línea.

**Pasos** (unos minutos; el 1 y el 4, desde **fuera**: otra red, por ejemplo el móvil sin
wifi):

1. Anota tu IP pública de esa red (la que te dé tu operador o un servicio como
   `ifconfig.me`) y haz una petición marcada:

   ```sh
   curl -s -o /dev/null -A "comprobar-ip-$(date +%s)" https://tudominio.com/.well-known/oauth-authorization-server
   ```

2. En el servidor, mira quién llegó según nginx. El primer campo de la línea es la IP:

   ```sh
   docker logs --since 5m testbot-nginx-prod 2>&1 | grep comprobar-ip | tail -n1
   ```

3. Según lo que salga:
   - **Tu IP pública:** no hay proxy delante, o ya está bien configurado. Sigue al paso 4.
   - **Otra IP** (`172.x`, `10.x`, `127.0.0.1`…): esa es la del proxy de delante.
     1. En `nginx/nginx.prod.conf`, descomenta el bloque «IP real detrás de otro proxy» y
        pon en `set_real_ip_from` **esa IP exacta** (nunca `0.0.0.0/0` ni una red que no
        controles). Deja `real_ip_header X-Forwarded-For` y `real_ip_recursive off`.
        No cambies `trust proxy` en el servidor: con esto, la última dirección de
        `X-Forwarded-For` que le llega es la del cliente.
     2. El proxy de delante tiene que **añadir** la IP de quien conecta a
        `X-Forwarded-For` (Caddy lo hace por defecto; con nginx,
        `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for`) o sobrescribirla.
     3. Que nadie llegue al nginx del contenedor sin pasar por el proxy (ni por Authelia):
        - **Lo preferible:** si el proxy está en la misma máquina y llega a nginx por
          `127.0.0.1`, pon `NGINX_BIND=127.0.0.1:` (con los dos puntos) en el `.env` de la
          raíz. Docker publica entonces los puertos solo ahí, ni en la IPv4 pública ni en
          IPv6.
        - **Si no puede ser** (el proxy llega por otra dirección), cierra los puertos que
          publica nginx en la cadena **`DOCKER-USER`** de iptables, para IPv4 y para IPv6.
          ufw y las reglas de `INPUT` **no** filtran los puertos que publica Docker: una
          regla ahí parece correcta y deja el puerto abierto.
          - Antes, `ip6tables -S DOCKER-USER`. **Si falla**, Docker no gestiona IPv6
            (`"ip6tables": false`, lo normal antes de Docker 27) y esta cadena no ve ese
            tráfico: **usa `NGINX_BIND`**, no el cortafuegos.
          - Para cada puerto que publica nginx (`<puerto>`) y la interfaz pública
            (`<interfaz>`), primero el `DROP` y **después** el `RETURN` del proxy de delante
            (`-I` pone cada regla la primera, así que el `RETURN` queda encima; sin él, el
            `DROP` corta también al proxy y la web se cae):

            ```sh
            iptables  -I DOCKER-USER -i <interfaz> -p tcp -m conntrack --ctorigdstport <puerto> -j DROP
            iptables  -I DOCKER-USER -i <interfaz> -s <IPv4 del proxy> -p tcp -m conntrack --ctorigdstport <puerto> -j RETURN
            ip6tables -I DOCKER-USER -i <interfaz> -p tcp -m conntrack --ctorigdstport <puerto> -j DROP
            # Solo si el proxy llega por IPv6:
            ip6tables -I DOCKER-USER -i <interfaz> -s <IPv6 del proxy> -p tcp -m conntrack --ctorigdstport <puerto> -j RETURN
            ```

            (`--ctorigdstport`: Docker ya ha cambiado el puerto de destino cuando la
            petición pasa por esa cadena.) Estas reglas no sobreviven a un reinicio:
            guárdalas como guardes las demás.
     4. Despliega nginx (`docker compose -f docker-compose.prod.yml up -d --build nginx`)
        y repite los pasos 1 y 2 hasta que salga tu IP pública.
4. Comprueba que no se puede falsear ni saltar.
   1. **Falsear.** Desde fuera:

      ```sh
      curl -s -o /dev/null -A "comprobar-ip-falsa-$(date +%s)" -H 'X-Forwarded-For: 203.0.113.9' \
        https://tudominio.com/.well-known/oauth-authorization-server
      ```

      En el registro (paso 2, con `grep comprobar-ip-falsa`), el **primer campo** tiene
      que ser **tu IP**, no `203.0.113.9` (al final de la línea sale la cabecera tal cual
      llegó, con la dirección falsa dentro: eso es normal).
   2. **Saltar el proxy** (solo si hay proxy delante). **Lo que decide es lo que se ve en
      el servidor:**

      ```sh
      docker port testbot-nginx-prod
      ```

      - Con `NGINX_BIND`: pasa solo si **todas** las líneas son `127.0.0.1:…` o `[::1]:…`.
        Una con `0.0.0.0`, `[::]` o una dirección pública no pasa.
      - Con el cortafuegos: pasa solo si `iptables -S DOCKER-USER` **y**
        `ip6tables -S DOCKER-USER` listan, para **cada** puerto que muestra `docker port`,
        el `RETURN` del proxy encima del `DROP`. Si `ip6tables -S DOCKER-USER` falla, no
        pasa: usa `NGINX_BIND` (paso 3.3).

      **Confirmación desde fuera** (no basta por sí sola: `000` solo dice «no pude
      conectar», y puede ser culpa de la red desde la que pruebas). Mira las direcciones
      públicas de la máquina (`ip -4 addr show scope global; ip -6 addr show scope global`)
      y, desde fuera, **cada `000` va precedido de un control en esa misma red que tiene
      que responder** (cualquier cosa menos `000`):

      ```sh
      # IPv4. Control: un puerto que sabes abierto en la misma IPv4 (el 443 del proxy).
      curl -sk -m 5 -o /dev/null -w '%{http_code}\n' https://<IPv4>/
      # Luego cada puerto que muestra docker port: tiene que dar 000.
      curl -s  -m 5 -o /dev/null -w '%{http_code}\n' http://<IPv4>:<puerto>/

      # IPv6 (si la máquina tiene). Control: un sitio que responde por IPv6.
      curl -6 -s -m 5 -o /dev/null -w '%{http_code}\n' https://ipv6.google.com/
      # Luego cada puerto publicado: tiene que dar 000.
      curl -s  -m 5 -o /dev/null -w '%{http_code}\n' 'http://[<IPv6>]:<puerto>/'
      ```

      - **Si un control da `000`, esa prueba no cuenta:** tu red no llega por IPv6, o no
        deja salir ese tipo de puerto. Repítela desde otra red.
      - El puerto de TLS del contenedor hoy no sirve nada (su bloque HTTPS está
        comentado): da `000` aunque esté publicado, y por ahí no se expone nada. Para él
        cuenta `docker port`. Si algún día se activa ese bloque, pruébalo con
        `curl -sk https://<IPv4>:<puerto TLS>/`, con su control.
      - No pruebes el 80 o el 443 de la máquina si los tiene el proxy y no nginx: ahí
        contesta el proxy.
      - Si alguna responde, la aplicación está abierta sin pasar por el proxy, diga lo que
        diga el servidor: vuelve al paso 3.3.

Hasta que los cuatro pasos salgan así, `MCP_PUBLIC_URL` se queda sin definir.

## 3. Activarlo

1. En `server/.env` de producción, el origen público, sin ruta ni `/` final:

   ```
   MCP_PUBLIC_URL=https://tudominio.com
   ```

   Es el emisor de OAuth y la base de `/mcp`. No cae a `CLIENT_URL` ni a `PUBLIC_BASE_URL`,
   y nunca se toma de las cabeceras de la petición. **Cambiarlo después desconecta a todas
   las aplicaciones.**
2. Opcional: `MCP_OAUTH_REDIRECT_URIS` cambia la lista de direcciones a las que se puede
   devolver el acceso (la de ChatGPT, la de Claude y los puertos locales de Claude Code).
   La lista por defecto está en `server/.env.example`.
3. Reinicia el servidor y pasa la comprobación de la sección 7 **desde fuera** del servidor.

## 4. Authelia (requiere decisión del dueño)

> **Requiere decisión del dueño.** Todavía no se ha decidido si estas rutas se abren en
> Authelia. Sin estas reglas, Authelia manda a su página de inicio de sesión a ChatGPT y a
> Claude, y no pueden conectarse. Con ellas, quedan abiertas solo las rutas de la tabla de
> la sección 1.

Reglas exactas: expresiones regulares ancladas, con método.

- POST `^/mcp$`
- GET `^/\.well-known/oauth-(protected-resource(/mcp)?|authorization-server)$`
- POST `^/oauth/(register|token|revoke)$`

En la configuración de Authelia, antes de la regla general del dominio:

```yaml
access_control:
  rules:
    - domain: 'tudominio.com'
      resources: ['^/mcp$']
      methods: ['POST']
      policy: bypass
    - domain: 'tudominio.com'
      resources: ['^/\.well-known/oauth-(protected-resource(/mcp)?|authorization-server)$']
      methods: ['GET']
      policy: bypass
    - domain: 'tudominio.com'
      resources: ['^/oauth/(register|token|revoke)$']
      methods: ['POST']
      policy: bypass
    # … después, la regla general del dominio (one_factor / two_factor), sin cambios.
```

Requisitos:
- **Nada de prefijos** como `/oauth/*` o `^/oauth/`. Si el proxy evalúa la ruta tal cual
  llega, `/oauth/../api/…` pasaría sin sesión. Hoy el servidor responde 404, pero la
  regla no debe depender de eso.
- **La cabecera `Authorization` tiene que llegar intacta** al servidor: ahí va el token
  de la aplicación.
- **Los 401 y 403 del servidor vuelven tal cual**, con su `WWW-Authenticate`, sin
  redirigir a la página de inicio de sesión. Con eso la aplicación sabe que tiene que
  pedir acceso o renovarlo.
- `/oauth/authorize`, `/autorizar-agente`, `/api/` y todo lo demás siguen detrás de
  Authelia. Está bien así: la persona inicia sesión antes de dar el permiso.
- Las reglas con `methods` necesitan una versión de Authelia que los admita: comprueba la
  tuya.
- **Authelia compara la ruta con la consulta incluida.** `POST /mcp?x=1` no encaja en
  `^/mcp$` y va a la página de inicio de sesión (comprobado con Authelia 4.39). Está bien
  así: las aplicaciones no añaden nada a la dirección. **No lo «arregles» aflojando la
  expresión** (`^/mcp`, `^/mcp(\?.*)?$`…).

## 5. Conectar una aplicación

Primero, en la web: **Ajustes › Acceso de agentes**. Ahí está la dirección para conectar
(`https://tudominio.com/mcp`) con un botón para copiarla, y los mismos pasos que aquí. Al
conectar, cada aplicación abre la pantalla de permiso de HyperCover. La persona ve qué
aplicación es, a dónde vuelve la respuesta y qué permisos pide, y acepta o rechaza.

Pasos comprobados el 17 de diciembre de 2026 en la documentación oficial. Los menús
cambian a menudo:

- **ChatGPT** (solo en la web, no en la aplicación del móvil). Fuentes:
  developers.openai.com/apps-sdk/deploy/connect-chatgpt y el artículo de ayuda de OpenAI
  sobre el modo desarrollador.
  1. Plugins › **+** › **Add custom MCP server**.
  2. Nombre y, en **Connection**, la dirección. Autenticación: **OAuth**.
  3. **I understand and want to continue** › **Create as a plugin**.

  En Business, Enterprise y Edu solo pueden añadirlo los administradores o quien ellos
  permitan. En Plus y Pro no está confirmado.
- **Claude (claude.ai).** Fuente: support.claude.com, artículo 11175166.
  1. claude.ai/customize/connectors › **+ Add** › **Add custom connector**.
  2. La dirección › **Continue**. En **Sign-in method**, OAuth y, entre las opciones de
     cliente, **Automatic registration (DCR)**: el servidor solo admite el registro
     automático. «Claude's OAuth client (CIMD)» y «Your own OAuth client» no funcionan.
  3. **Add** › **Connect**.

  Está en Free (un conector), Pro, Max, Ultra, Team y Enterprise. En Team y Enterprise lo
  añade el propietario en **Organization settings › Connectors**, y cada persona pulsa
  **Connect**. Funciona en el móvil una vez añadido.
- **Claude Code.** Fuente: code.claude.com/docs/en/mcp.

  ```sh
  claude mcp add --transport http --scope user hypercover https://tudominio.com/mcp
  ```

  `--scope user` la deja para todos tus proyectos (sin él, solo para el de la carpeta
  actual). Después, `/mcp` dentro de Claude Code para iniciar sesión en el navegador. Si
  trabajas por SSH, sin navegador: `claude mcp login hypercover --no-browser`.

La conexión se mantiene sola. Caduca si la aplicación pasa 30 días sin usarse.

## 6. Desconectar

| Cómo | Qué pasa |
|---|---|
| **Ajustes › Acceso de agentes › Desconectar** | Esa conexión deja de valer al momento, también lo que tuviera a medias. |
| **Cambiar la contraseña** (también si lo hace un administrador) | Se desconectan todas las aplicaciones de esa persona y se cierran sus otras sesiones web. Quien la cambia sigue dentro. |
| **Desactivar a la persona** | Se desconecta todo. Reactivarla no lo devuelve. |
| Desde la propia aplicación | Puede revocar su token con `/oauth/revoke`. |
| 30 días sin usarla | Caduca. |

Lo que hizo una aplicación (versiones, pruebas, decisiones) se queda, con su nombre al lado.

### 6.1. Emergencia

Son dos pasos distintos. **Pausar** no revoca nada; **revocar todo** sí.

1. **Pausar** (para todos, al momento): quita `MCP_PUBLIC_URL` de `server/.env` y reinicia
   el servidor. `/mcp` y las rutas de OAuth desaparecen (404). Las conexiones siguen en la
   base: **al volver a definirla con la misma dirección, todos los tokens de renovación
   (30 días) vuelven a valer.** Sirve si el problema es del servidor, no de un token.
2. **Revocar todo** (si se filtró un token, hay una aplicación que no debía o no sabes qué
   pasó): con el MCP pausado, en el servidor:

   ```sh
   docker compose -f docker-compose.prod.yml exec -T server npm run agents:revoke-all            # solo cuenta
   docker compose -f docker-compose.prod.yml exec -T server npm run agents:revoke-all -- --apply # revoca
   ```

   Revoca cada conexión viva con el motivo `emergency` y anula los códigos aprobados sin
   canjear. Ningún token de acceso ni de renovación vuelve a valer, tampoco al encender el
   MCP. No borra nada: versiones, pruebas y decisiones conservan el nombre de la aplicación.
   Cada persona tendrá que volver a conectar las suyas. El resultado sale en una línea:
   `left` tiene que ser `{"grants":0,"codes":0}`.

   Sin el script, lo mismo en SQL, en una sola transacción y en este orden:

   ```sql
   BEGIN;
   UPDATE oauth_codes SET expires_at = <ms ahora> WHERE grant_id IS NULL AND expires_at > <ms ahora>;
   UPDATE agent_grants SET revoked_at = <ms ahora>, revoked_reason = 'emergency' WHERE revoked_at IS NULL;
   COMMIT;
   ```

   (`<ms ahora>`: milisegundos desde 1970, por ejemplo `date +%s%3N`.) Cambiar
   `MCP_PUBLIC_URL` a otra dirección también deja sin valor todo lo emitido (sección 3).
3. **Volver a encender:** solo después de entender qué pasó; repite la sección 7.

## 7. Comprobación tras desplegar

Desde una máquina **de fuera**, no desde el servidor:

```sh
scripts/check-mcp-exposure.sh https://tudominio.com          # con Authelia delante
scripts/check-mcp-exposure.sh https://tudominio.com --sin-portal   # sin portal de acceso
```

No usa tokens ni crea nada: el registro y el token se prueban con datos que no valen. Cada
vez gasta 1 de los 20 registros por hora de la red desde la que lo lanzas (y, si el
servidor no ve las IP reales, de todo el mundo: sección 2.1), así que no lo repitas en
bucle. Comprueba:

1. **Lo público responde como debe:**
   - los metadatos con el `issuer` y el `resource` de `MCP_PUBLIC_URL`;
   - `POST /mcp` sin token o con uno falso: 401 con su `WWW-Authenticate` (así se ve que
     `Authorization` llega y que el 401 vuelve sin tocar);
   - `/oauth/register`, `/oauth/token` y `/oauth/revoke` responden con errores de OAuth,
     no con la página de inicio de sesión.
2. **Lo demás sigue cerrado:**
   - `/oauth/authorize`, `GET /mcp`, `/autorizar-agente` y `/api/…` piden sesión (con
     portal) o responden como siempre;
   - con `/../` dentro de la ruta no se llega a la API.
3. **Las cabeceras de seguridad no cambian** en lo público: `X-Frame-Options: DENY`, CSP
   con `frame-ancestors 'none'`, `nosniff`, `Referrer-Policy` y, con HTTPS, HSTS.

Sale con 0 si todo está bien. Si algo falla, quita `MCP_PUBLIC_URL` hasta corregirlo.

## 8. Si algo falla

| Síntoma | Causa probable |
|---|---|
| La aplicación dice que no encuentra cómo autorizarse | `MCP_PUBLIC_URL` sin definir o distinta del dominio, o Authelia sin las reglas de la sección 4. |
| La aplicación vuelve a pedir permiso cada hora | No renueva: comprueba que `/oauth/token` es público (POST) y que los metadatos anuncian `offline_access`. |
| «No se pueden registrar más aplicaciones» o 429 en `/oauth/register` | Se llegó al límite. Si les pasa a todas, revisa la sección 2.1: el proxy de delante. |
| La web va lenta o da 503 cuando hay muchas personas, o todas reciben 429 a la vez | El servidor no ve las IP reales: sección 2.1. |
| Las comprobaciones de código de las aplicaciones fallan | El ejecutor no tiene el carril `agent`: despliega el ejecutor (sección 2, punto 2). |
| La aplicación recibe 401 `invalid_token` o «Esta aplicación ya no está conectada» | Se desconectó, se cambió la contraseña o caducó. Vuelve a conectarla desde la aplicación. |
