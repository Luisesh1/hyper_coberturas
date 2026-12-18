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
5. **¿Hay otro proxy delante del contenedor de nginx?** Por ejemplo, el que termina TLS o
   el de Authelia. El servidor confía en un solo salto (`trust proxy` = 1). Si hay otro
   delante, verá la IP de ese proxy y **todas** las aplicaciones compartirán los límites
   de OAuth: 20 registros por hora y 120 peticiones por minuto. Antes de abrir, haz una de
   estas dos cosas:
   - que el nginx del contenedor tome la IP real (`set_real_ip_from <IP del proxy>` y
     `real_ip_header X-Forwarded-For`);
   - o que nada se ponga delante.

   Requiere decisión del operador. No está comprobado.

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
  2. La dirección › **Continue**. En **Sign-in method**, OAuth › **Add** › **Connect**.

  Está en Free (un conector), Pro, Max, Team y Enterprise. En Team y Enterprise lo añade
  el propietario y cada persona pulsa **Connect**. Funciona en el móvil una vez añadido.
- **Claude Code.** Fuente: code.claude.com/docs/en/mcp.

  ```sh
  claude mcp add --transport http hypercover https://tudominio.com/mcp
  ```

  Después, `/mcp` dentro de Claude Code para iniciar sesión en el navegador.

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

**Emergencia** (apagarlo para todos): quita `MCP_PUBLIC_URL` de `server/.env` y reinicia el
servidor. `/mcp` y las rutas de OAuth desaparecen (404) y ningún token vale.

## 7. Comprobación tras desplegar

Desde una máquina **de fuera**, no desde el servidor:

```sh
scripts/check-mcp-exposure.sh https://tudominio.com          # con Authelia delante
scripts/check-mcp-exposure.sh https://tudominio.com --sin-portal   # sin portal de acceso
```

No usa tokens ni crea nada: el registro y el token se prueban con datos que no valen. Comprueba:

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
| «No se pueden registrar más aplicaciones» o 429 en `/oauth/register` | Se llegó al límite. Si les pasa a todas, revisa el punto 5 de la sección 2: el proxy de delante. |
| Las comprobaciones de código de las aplicaciones fallan | El ejecutor no tiene el carril `agent`: despliega el ejecutor (sección 2, punto 2). |
| La aplicación recibe 401 `invalid_token` o «Esta aplicación ya no está conectada» | Se desconectó, se cambió la contraseña o caducó. Vuelve a conectarla desde la aplicación. |
