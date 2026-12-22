# Laboratorio: prueba de cartera (varios activos, una cuenta cross)

Fecha: 2026-12-22. Estado: diseño decidido por el coordinador a partir de la petición de la persona dueña del proyecto ("pruebas multi activo: enciendo un bot que opera BTC, ETH, SP500 y ADA, cross, y que me diga cuál hubiera sido el desempeño combinado"; "dale prioridad a esa feat y despliega"). Las decisiones marcadas **(decisión propia)** no las tomó la persona; se le informan y puede corregirlas.

## Intención

Hoy una prueba del Laboratorio corre una estrategia sobre **un** activo, sin cuenta real: el apalancamiento y el modo de margen solo se anotan. La persona quiere saber qué habría pasado si la **misma** estrategia hubiera operado **varios activos a la vez sobre una sola cuenta cross**: resultado combinado, peor caída combinada y si el margen habría alcanzado.

## Objetivos

1. Lanzar desde la pestaña Pruebas una prueba de **cartera**: misma versión de estrategia, mismos parámetros, mismo timeframe y periodo, **de 2 a 12 activos** de Hyperliquid (incluye mercados `dex:ACTIVO` como los índices).
2. Ver el **desempeño combinado** de una cuenta compartida: resultado neto, peor caída, ganadas, operaciones, ganado por dólar perdido, media por operación, curva de la cuenta, y el aporte de cada activo.
3. Que el resultado respete lo que una cuenta cross permite: una entrada sin margen libre no se abre, y se avisa si la cuenta se habría liquidado.
4. Disponible también para aplicaciones externas por MCP.

## No objetivos

- Bot en vivo multi-activo. Los bots siguen siendo uno por activo. **(decisión propia)**
- Parámetros distintos por activo, pesos por activo, rebalanceo, o dimensionado por correlación.
- Barridos o walk-forward de carteras.
- Cambiar el simulador de un activo o sus resultados.

## Anti-objetivos

- Un número combinado que sea la simple suma de pruebas independientes presentado como si fuera una cuenta compartida.
- Saturar el servidor: una cartera no puede ocupar más recursos a la vez que una prueba normal (host compartido de 4 núcleos).
- Resultados que cambien si se recalculan.

## Enfoques considerados

- **A. Sumar pruebas independientes.** Una prueba por activo y sumar curvas. Barato, pero falso para "% de la cuenta por operación": cada activo compondría sobre su propio capital y nada limitaría el margen. Descartado.
- **B. Simulador multi-activo nuevo.** Una cuenta, varias posiciones, la estrategia evaluada vela a vela en todos los activos. Es lo más fiel, pero reescribe el simulador y el contrato de estrategias, que hoy asumen una posición y un activo. Demasiado grande y arriesgado para esta entrega.
- **C. Tramos por activo + repetición sobre una cuenta compartida (elegido, decisión propia).** Cada activo se simula con el motor actual y tamaño fijo (un "tramo"). Después un paso puro repite todas las operaciones en orden temporal sobre una sola cuenta: recalcula el tamaño de cada entrada con el patrimonio compartido de ese momento, escala su PnL, comisiones y funding en proporción, y comprueba el margen. Es fiel para el caso pedido porque el PnL de una operación es proporcional a su tamaño, reutiliza el motor, la cola y el caché de velas, y deja el resultado de cada activo visible por separado.

## Diseño

### Petición

- Nuevo tipo de experimento `portfolio`. `config` lleva `assets` (lista de 2 a 12, sin repetidos; la misma validación de nombre que `asset`) en lugar de `asset`; el resto de campos son los de una prueba normal (`timeframe`, `from`, `to`, `sizingMode`, `sizeUsd`, `pctEquity`, `leverage`, `marginMode`, SL/TP, comisión, deslizamiento).
- **Monto de la entrada** (cambio pedido por la persona dueña tras ver la maqueta, 2026-12-22), dos modos:
  - `pct_equity`: **porcentaje del valor realizado de la cuenta** = capital inicial + PnL realizado de lo ya cerrado (comisiones y funding incluidos; una salida parcial ya cobrada cuenta como realizada), **sin** el PnL no realizado de las posiciones abiertas. `sizeUsd` es el capital inicial de la cuenta compartida (igual que hoy).
  - `usd`: **valor fijo** por entrada en `sizeUsd`; el capital inicial de la cuenta es el campo nuevo `accountUsd` (obligatorio en cartera con modo `usd`).
  - El monto es el **nocional** de la posición; margen requerido = nocional / `leverage` (como en una prueba de un activo, donde el apalancamiento no multiplica el tamaño). El margen y la liquidación sí usan el patrimonio completo (con lo no realizado).
- **Límites** (opcionales, enteros ≥ 1): `maxOpenTrades`, máximo de posiciones abiertas a la vez en toda la cuenta; `maxRiskTrades` (≤ `maxOpenTrades` si van los dos), máximo de posiciones **en riesgo**. Una posición está en riesgo mientras su stop actual no ha pasado su precio de entrada: largo con SL < entrada, corto con SL > entrada, o sin SL. Con el SL en la entrada o más allá (largo SL ≥ entrada; corto SL ≤ entrada) deja de contar y libera un hueco desde ese momento. Un stop fijo de la configuración (`stopLossPct`) nunca pasa la entrada: esas operaciones siguen en riesgo hasta cerrarse. Una entrada que superaría un límite se rechaza (no se encola ni se abre después). El historial del stop sale de las operaciones del tramo (`stop: [{ from, to, price }]`, ya guardado).
- Una posición por activo a la vez, como en el motor: el límite de abiertas cuenta posiciones de activos distintos.
- `marginMode` en cartera solo admite `cross`. **(decisión propia)**
- Límite de velas: la suma de las velas de todos los tramos cuenta contra el límite existente por experimento; si se excede, error claro que dice cuántos activos o qué periodo caben.

### Ejecución

- Se planifica **un run por activo** ("tramo"), como hace un barrido: comparten cola, turno y un solo hueco del ejecutor; nunca corren dos tramos de la misma cartera a la vez.
- Cada tramo corre con tamaño fijo de referencia (modo `usd`), para que sus operaciones no dependan del patrimonio. Sus resultados individuales se guardan como cualquier run y se pueden abrir.
- Cuando todos los tramos terminan, se calcula y **persiste** el resultado combinado. El cálculo es una función pura `combinePortfolio(tramos, config, metadatosDeActivos)`; volver a ejecutarla con las mismas entradas da el mismo resultado byte a byte. Si el servidor se reinicia entre el último tramo y el combinado, al reanudar se calcula (idempotente). Si un tramo falla, la cartera queda fallida con el motivo y el activo.
- Si la estrategia usa su propio patrimonio o tamaño para decidir (no es invariante a escala), el combinado se marca con un aviso visible "esta estrategia decide según su tamaño; el combinado es aproximado". Detectarlo de forma conservadora: comparar el tramo con un segundo tamaño de referencia solo si es barato; si no, documentar la limitación en el aviso general. El implementador elige y lo dice en el informe.

### Repetición sobre la cuenta compartida (reglas)

1. Línea de tiempo: unión ordenada de las marcas de vela de todos los tramos, en el **periodo común** (intersección de lo que cada activo realmente cubre). Si un activo cubre menos que lo pedido, el combinado usa el periodo común y lo dice ("ADA solo tiene datos desde …"). Si un activo no tiene datos en el periodo, error con su nombre. **(decisión propia)**
2. Patrimonio = capital inicial + PnL realizado + PnL no realizado de las posiciones abiertas (escalado), en cada marca.
3. Entrada: tamaño = `pctEquity` × valor realizado de la cuenta (modo `pct_equity`) o `sizeUsd` (modo `usd`). Margen requerido = nocional / `leverage`. Comprobaciones, en este orden: máximo de abiertas, máximo en riesgo (la nueva se evalúa con su SL inicial), y margen: si margen requerido > margen libre (patrimonio − margen en uso), **se rechaza**. Una rechazada no existe en el combinado y se cuenta por motivo: margen, límite de operaciones abiertas o límite de operaciones en riesgo. No se reduce el tamaño. **(decisión propia, salvo los límites)**
4. En cada marca: primero los cambios de stop y los cierres de esa marca (liberan huecos), después las entradas, en orden estable y documentado (por orden de `assets` en la petición).
5. Cada operación aceptada escala PnL, comisiones y funding por (tamaño combinado / tamaño de referencia del tramo).
6. Liquidación: en cada marca, si patrimonio ≤ margen de mantenimiento total (por posición: nocional / (2 × apalancamiento máximo del activo), con el apalancamiento máximo del universo de Hyperliquid), la cuenta se da por **liquidada**: todas las posiciones se cierran con el patrimonio en 0, no hay más entradas, y el resultado lo dice con la fecha. Es una aproximación con cierres de vela y así se rotula. **(decisión propia)**
7. Dinero: aritmética determinista; redondeo solo al presentar.

### Resultado combinado

- Métricas con las mismas definiciones que una prueba normal (resultado neto, peor caída, ganadas, operaciones, ganado por dólar perdido, media por operación, patrimonio final), calculadas sobre la cuenta compartida.
- Propias de la cartera: pico de uso de margen (% del patrimonio), entradas rechazadas por motivo (margen, límite de abiertas, límite en riesgo), pico de posiciones abiertas a la vez y pico de posiciones en riesgo a la vez, liquidación (sí/no y fecha), periodo común y cobertura por activo, máximo de posiciones simultáneas.
- Por activo: operaciones, ganadas, resultado neto aportado, y enlace a su tramo.
- Curva de la cuenta (valor de la cuenta, no solo PnL) y lista de operaciones combinada con su activo.
- Gráficas (pedido de la persona dueña, 2026-12-22): «Desempeño: valor de la cuenta», con una línea por activo con lo que lleva aportado (realizado + lo abierto), y «Caídas desde el máximo» (cuánto está la cuenta por debajo de su máximo anterior en cada marca), con la más honda y su fecha.
- «Extremos y rachas», calculados por la repetición sobre la cuenta y guardados con el combinado: mayor ganancia y mayor pérdida (importe, activo y fecha de cierre), ganancia media y pérdida media (las mismas definiciones que una prueba suelta), mejor y peor racha (ganadas o perdidas seguidas, por orden de cierre; gana con resultado ≥ 0, como en las métricas), mejor y peor día (UTC: lo que cambió el valor de la cuenta desde el cierre del día anterior), recuperación más larga (tiempo por debajo de un máximo anterior; «sin recuperar» si no volvió), tiempo medio abierta, comisiones y funding (ya dentro del neto, aparte como totales). Sin operaciones, solo ganadas o solo perdidas, una sola o con liquidación: cada cifra tiene valor o el motivo por el que no se puede calcular.
- Comparación honesta: junto al combinado, la suma simple de los tramos independientes, rotulada como tal, para ver la diferencia.

### Interfaz (pestaña Pruebas)

- "Nueva prueba" ofrece "Un activo" (por defecto, sin cambios) y "Varios activos (cartera)": selector múltiple de 2 a 12 activos con buscador, incluidos los mercados `dex:`. Sección «Monto de la entrada» con «% del valor realizado» | «Valor fijo (USD)» y su campo; «Apalancamiento»; sección «Límites» con «Máximo de operaciones abiertas» y «Máximo de operaciones en riesgo» y la ayuda «Una operación deja de contar como de riesgo cuando su stop pasa el precio de entrada». Igual en el teléfono. La ayuda dice que hay una posición por activo a la vez.
- En la lista: "Cartera N · v1" con los activos y el resultado combinado; estado y progreso "2 de 4 activos".
- Detalle: franja de métricas combinadas, avisos (periodo común, rechazos por margen, liquidación, aproximación), curva de la cuenta, tabla por activo (cada fila abre su tramo), y operaciones.
- Móvil diseñado explícitamente: selector de activos usable con el pulgar, tabla por activo como tarjetas, sin desbordes a 390 y 320 px.
- Textos en español, mismo tono que el Lab; rotular siempre "cálculo con precios pasados; aproxima el margen con cierres de vela".

### MCP

- La herramienta de experimentos acepta el modo cartera (`assets`, `accountUsd`, `maxOpenTrades`, `maxRiskTrades`), con los mismos límites; `get_experiment` devuelve el combinado.

### Arreglo incluido (fallo visto en la captura de la persona)

En el detalle de una prueba recién terminada, la franja de métricas lee solo el resumen de la lista: si el refresco tras el evento "terminada" falla, queda "No está en el resultado" en todas las métricas con la prueba "Terminada". La franja debe usar las métricas del detalle cuando el resumen no las trae, y el refresco fallido debe reintentarse. Va en su propio commit con su prueba.

## Restricciones

- Recursos: un solo hueco del ejecutor por cartera; el presupuesto de memoria de cada tramo se declara como hoy; el combinado es un paso en el servidor acotado en memoria (operaciones y curvas ya limitadas por el límite de velas).
- Sin cambios en los resultados de pruebas de un activo, barridos ni bots.
- Migraciones solo aditivas; el servidor migra al arrancar.
- Privacidad y permisos como cualquier experimento (siempre privados; límites por usuario; una cartera cuenta como un experimento).

## Lo que queda a quien construye

- Dónde persistir el combinado (columna nueva en `experiments` o fila propia), siguiendo el patrón más cercano del código.
- La forma exacta del selector de activos y de la tabla por activo.
- Cómo detectar estrategias no invariantes a escala.
