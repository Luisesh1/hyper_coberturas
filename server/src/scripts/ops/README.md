# Scripts de operación

Herramientas de intervención manual sobre coberturas vivas. Nacieron durante el
incidente del 2026-09-22/23 y estaban sólo dentro del contenedor, en `/app`;
**cuatro de los cinco los borró un despliegue** antes de que llegaran aquí.

Se ejecutan desde el contenedor de producción:

```bash
docker exec -w /app testbot-server-prod node src/scripts/ops/<script>.js <args>
```

## Qué hace cada uno

| script | mueve capital | para qué |
|---|---|---|
| `margin-probe.js` | **no** | estado del margen aislado: tamaño, liquidación, distancia, saldo libre |
| `margin-topup.js` | **sí** | depositar margen aislado cuando la recarga automática no puede actuar |
| `recreate-step1.js` | **sí** | solicitar la desactivación de una protección (cierra el hedge) |
| `recreate-step1b.js` | **sí** | desvincular la protección inactiva y recrearla leyendo la config del orquestador |
| `reanclar.js` | **sí** | forzar un rebalanceo para re-anclar `range_exit_v1` al delta actual |
| `wallet-purpose-report.js` | **no** | informe de cuentas mixtas: wallets usadas a la vez por coberturas y por bots |

Todos validan sus argumentos y **fallan sin tocar nada** si se invocan mal.

## Reglas

**Ninguno se ejecuta sin que el usuario lo pida.** Mueven capital real en
cuentas de Hyperliquid.

**Empezar siempre por `margin-probe.js`.** Es de sólo lectura y da los números
con los que decidir. Los umbrales de riesgo reales viven en
`settings.delta_neutral_risk_controls` (hoy: pausa 5%, recarga 7%), **no** en
los defaults del código, que son 7% y 10% y llevan a conclusiones equivocadas.

**`recreate-step1` y `recreate-step1b` van juntos y en ese orden**, esperando
entre medias a que el short llegue a cero. La desactivación de una protección
`delta_neutral` es asíncrona: marca `deactivating` y el lazo desarma la
posición en los ticks siguientes.

Recrear es la única vía de cambiar el apalancamiento: `updateConfig` se niega a
propagarlo en caliente a propósito —*"no se puede cambiar bajo una cobertura
viva y se informa como pendiente en vez de aplicarse a medias"*— así que editar
el orquestador sólo afecta a la **próxima** protección que se cree.

## Informe de cuentas mixtas (`wallet-purpose-report.js`)

Sólo lectura, seguro con la app en marcha: una transacción
`BEGIN TRANSACTION READ ONLY` con `statement_timeout` de 15 s y `lock_timeout`
de 2 s, una única consulta y `ROLLBACK`. No ejecuta migraciones, no importa
servicios ni clientes del exchange, no selecciona claves cifradas ni emails
(los usuarios salen por id). Código de salida 0 si genera el informe, 1 si falla.

```bash
docker exec -w /app testbot-server-prod node src/scripts/ops/wallet-purpose-report.js
```

Agrupa por `lower(btrim(address))` entre todos los usuarios. Uso de cobertura:
hedges que no estén `closed`/`cancelled` (incluye `error`, que se marca en el
informe como "puede no estar viva"), protecciones `active`, orquestadores no
`archived` (los `stopped` también se marcan) y creaciones de LP orquestado en
curso (`position_action_operations`, estados no terminales). Uso de bots: todos
los `bot_instances`; se pausarían los de estado `active`. Una referencia solo
cuenta si su usuario es el dueño de la cuenta; las de otro usuario salen aparte.

Si alguna referencia de cobertura no se puede asignar a una wallet (cuenta
inexistente o NULL, dirección inválida), el informe se declara **INCOMPLETO** y
lista, por usuario, sus wallets y bots activos como candidatos: no hay que
migrar hasta resolverlo. El informe sólo ve la base de datos de la app: no ve
posiciones u órdenes que existan únicamente en Hyperliquid, y pausar un bot no
cierra su posición abierta.

Las reglas viven en `src/services/wallet-purpose/usage.js` (`WALLET_USAGE_SQL`,
`classifyWalletUsage`, `summarizeWalletUsage`, `loadWalletUsage(client)`). El
migrador actual sólo ejecuta `.sql`: la migración de propósito de wallets será
un `NNN_nombre.js` con `up(client)` dentro de la misma transacción (tarea 10) y
llamará a `loadWalletUsage(client)` con ese cliente. Los grupos con
`address: null` (`group` = `unresolved`, `invalid_address`, `other_user`) no son
wallets y la migración debe tratarlos aparte y negarse a seguir si
`summarizeWalletUsage(...).complete` es false.

Test SQL opt-in contra Postgres real y todas las migraciones:
`WALLET_USAGE_TEST_DATABASE_URL=postgres://... node --test test/wallet-usage.sql.test.js`
(usa un esquema temporal y lo borra; apuntar sólo a una base desechable).
