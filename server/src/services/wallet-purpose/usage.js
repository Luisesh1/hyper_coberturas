/**
 * Uso de cada wallet de Hyperliquid: cobertura, bots o ambos.
 *
 * Modulo puro: una consulta SQL, una funcion que clasifica sus filas y dos
 * ayudas. No importa db, config ni nada que arranque servicios, para que lo
 * reutilicen el informe de solo lectura y la migracion que asigne un unico
 * proposito a cada wallet. Las dos deben aplicar exactamente las mismas reglas.
 *
 * Lo usan con su propio cliente (no abre ni cierra transaccion) el informe, la
 * migracion 053_wallet_purposes.js y wallet-purpose.service.js. La migracion
 * corre sobre el esquema 052: una columna posterior no puede usarse aqui sin
 * pasar por to_jsonb, como archived_at.
 *
 * IMPORTANTE: el grupo con address null NO es una wallet. Hay tres, todos con
 * address null y un campo `group` que los distingue ('unresolved',
 * 'invalid_address', 'other_user'). Mientras summary.complete sea false no se
 * puede afirmar que una wallet sea solo de bots: ver la migracion 053.
 *
 * Reglas (decididas en el diseno):
 *  - Uso de COBERTURA: hedges con estado distinto de closed y cancelled;
 *    protecciones (protected_uniswap_pools) active; orquestadores
 *    (lp_orchestrators) distintos de archived; y creaciones de LP orquestado en
 *    curso (position_action_operations, kind orchestrated_lp_create, estado no
 *    terminal), exista ya su orquestador o no.
 *  - Uso de BOTS: todos los bot_instances sin archivar. Los "activos" (los que
 *    operan) son status = 'active'.
 *  - Se agrupa por lower(btrim(address)) entre todos los usuarios.
 *  - Una referencia solo cuenta si el usuario que la hace es el dueno de la
 *    cuenta (la app resuelve las cuentas filtrando por usuario: otro usuario
 *    no puede operar ahi). Las que apuntan a una cuenta de otro usuario salen
 *    aparte y no afectan a la clasificacion.
 *
 * Como apunta cada tabla a la cuenta (migraciones 001, 008, 016, 017):
 *  - hedges.hyperliquid_account_id: NULLABLE (legacy), FK sin ON DELETE.
 *  - protected_uniswap_pools.hyperliquid_account_id: NOT NULL, ON DELETE CASCADE.
 *  - lp_orchestrators.hyperliquid_account_id: NULLABLE, ON DELETE SET NULL; la
 *    cuenta de la proteccion tambien va en protection_config_json.accountId.
 *  - bot_instances.hyperliquid_account_id: NOT NULL salvo en las sombras (070), que no cuentan.
 *  - creacion en curso: plan_json.protection.accountId.
 * Los dos JSON (protection_config_json y plan_json) se leen como TEXTO y se
 * interpretan en JS con try/catch: un cast a jsonb en SQL falla con textos
 * validos para IS JSON (\u0000, sustitutos sueltos) y tumbaria la consulta
 * entera. El accountId solo se acepta en la ruta exacta (nivel superior de la
 * config; protection.accountId del plan), como entero positivo dentro de int4;
 * cualquier otra cosa queda como referencia sin resolver. Un orquestador sin
 * proteccion (config NULL, null o enabled:false) no usa Hyperliquid y no genera
 * referencia; una config sin clave "enabled" cuenta como activa, igual que el
 * codigo (enabled !== false). Un plan standalone termina en el mint: nunca abre
 * cobertura (create-saga.js, commit).
 *
 * Nunca se seleccionan claves cifradas, tokens ni emails.
 */

// Estados terminales de una creacion orquestada, tal y como los define
// uniswap-operation.repository.js (claimNext: "status NOT IN (...)"). Un test
// comprueba que esta lista sigue siendo la misma que la del repositorio.
const TERMINAL_CREATE_STATUSES = Object.freeze(['done', 'compensated', 'failed', 'needs_reconcile']);
// Terminales que no cuentan como uso pero conviene avisar: compensated deja un
// LP vivo sin orquestador que se puede reabrir; needs_reconcile pide revision.
const NOTICE_CREATE_STATUSES = Object.freeze(['compensated', 'needs_reconcile']);

const sqlList = (list) => list.map((s) => `'${s}'`).join(', ');

const WALLET_USAGE_SQL = `
WITH refs AS (
  SELECT 'hedge'::text AS kind, h.id::int AS ref_id, h.user_id::int AS ref_user_id,
         h.hyperliquid_account_id::int AS account_ref,
         h.label AS ref_name, h.asset, h.status AS ref_status
    FROM hedges h
   WHERE h.status NOT IN ('closed', 'cancelled')
  UNION ALL
  SELECT 'protection', p.id::int, p.user_id::int, p.hyperliquid_account_id::int,
         p.token0_symbol || '/' || p.token1_symbol, p.inferred_asset, p.status
    FROM protected_uniswap_pools p
   WHERE p.status = 'active'
  UNION ALL
  SELECT 'bot', b.id::int, b.user_id::int, b.hyperliquid_account_id::int, s.name, b.asset, b.status
    FROM bot_instances b
    LEFT JOIN strategies s ON s.id = b.strategy_id
   -- Via to_jsonb: el informe tambien corre antes de la migracion 052, sin esa columna.
   -- Sin cuenta (las sombras, migracion 070) no usan ninguna wallet.
   WHERE to_jsonb(b) ->> 'archived_at' IS NULL AND b.hyperliquid_account_id IS NOT NULL
)
SELECT a.id::int AS account_id, a.user_id::int AS account_user_id, a.alias,
       lower(btrim(a.address)) AS address, a.id::int AS account_ref,
       r.kind, r.ref_id, r.ref_user_id, r.ref_name, r.asset, r.ref_status,
       'ok'::text AS link, NULL::text AS json_text
  FROM hyperliquid_accounts a
  LEFT JOIN refs r ON r.account_ref = a.id AND r.ref_user_id = a.user_id
UNION ALL
SELECT a2.id::int, a2.user_id::int, NULL, lower(btrim(a2.address)), r.account_ref,
       r.kind, r.ref_id, r.ref_user_id, r.ref_name, r.asset, r.ref_status,
       CASE WHEN a2.id IS NULL OR r.ref_user_id IS NULL THEN 'missing' ELSE 'other_user' END,
       NULL
  FROM refs r
  LEFT JOIN hyperliquid_accounts a2 ON a2.id = r.account_ref
 WHERE NOT EXISTS (
   SELECT 1 FROM hyperliquid_accounts a
    WHERE a.id = r.account_ref AND a.user_id = r.ref_user_id)
UNION ALL
-- Orquestadores no archivados: la configuracion de proteccion se devuelve como
-- TEXTO y se interpreta en JS (ver rawRowToRefs). Un cast a jsonb en SQL falla
-- con textos que IS JSON acepta (\\u0000, sustitutos sueltos) y tumbaria todo.
SELECT NULL::int, NULL::int, NULL, NULL, o.hyperliquid_account_id::int,
       'orchestrator_raw', o.id::int, o.user_id::int, o.name, o.inferred_asset, o.status,
       'raw', o.protection_config_json
  FROM lp_orchestrators o
 WHERE o.status <> 'archived'
UNION ALL
-- Creaciones de LP orquestado. Las de estado no terminal cuentan siempre,
-- tambien si ya existe su orquestador: puede apuntar a otra cuenta o estar
-- archivado, y la creacion aun puede abrir la cobertura en la de su plan. Las
-- de aviso (compensated / needs_reconcile), solo sin orquestador. Las demas ni
-- se leen. El plan se devuelve como texto y JS solo conserva lo necesario.
SELECT NULL::int, NULL::int, NULL, NULL, NULL::int,
       'creation_raw', c.id::int, c.user_id::int, NULL, NULL, c.status,
       'raw', c.plan_json
  FROM position_action_operations c
 WHERE c.kind = 'orchestrated_lp_create'
   AND (c.status NOT IN (${sqlList(TERMINAL_CREATE_STATUSES)})
        OR (c.status IN (${sqlList(NOTICE_CREATE_STATUSES)})
            AND NOT EXISTS (SELECT 1 FROM lp_orchestrators lo WHERE lo.creation_operation_id = c.id)))
 ORDER BY 4 NULLS LAST, 6, 7
`;


function parseJson(text) {
  if (text == null) return { ok: true, value: null };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: null };
  }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Entero positivo exacto dentro del rango de int4, o null.
function validAccountId(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 2147483647 ? v : null;
}

/**
 * Convierte una fila "en bruto" (orquestador o creacion con su JSON como texto)
 * en 0..n filas normales. Solo se conserva lo necesario del JSON.
 * Una referencia con cuenta es { account: <id> }; sin cuenta valida, { account: null }.
 */
function rawRowToRefs(r) {
  const base = {
    ref_id: r.ref_id, ref_user_id: r.ref_user_id, ref_name: r.ref_name,
    asset: r.asset, ref_status: r.ref_status,
  };
  const out = [];
  if (r.kind === 'orchestrator_raw') {
    const col = r.account_ref ?? null;
    const parsed = parseJson(r.json_text);
    let state = 'none'; // sin proteccion
    let cfgId = null;
    if (!parsed.ok) state = 'broken';
    else if (parsed.value === null) state = 'none';
    else if (!isObject(parsed.value)) state = 'broken';
    else if (parsed.value.enabled === false) state = 'none';
    else { state = 'enabled'; cfgId = validAccountId(parsed.value.accountId); }

    if (col != null) out.push({ ...base, kind: 'orchestrator', account: col });
    if (cfgId != null && cfgId !== col) out.push({ ...base, kind: 'orchestrator', account: cfgId });
    if (col == null && cfgId == null && (state === 'broken' || state === 'enabled')) {
      out.push({ ...base, kind: 'orchestrator', account: null }); // sin resolver
    }
    if (col != null && (state === 'broken' || (state === 'enabled' && cfgId == null))) {
      out.push({ ...base, kind: 'config_notice', account: col });
    }
    return out;
  }
  // creation_raw
  const notice = r.ref_status === 'compensated' || r.ref_status === 'needs_reconcile';
  const parsed = parseJson(r.json_text);
  if (!parsed.ok || !isObject(parsed.value)) {
    out.push({ ...base, kind: notice ? 'creation_notice' : 'creation', account: null });
    return out;
  }
  const plan = parsed.value;
  if (plan.mode === 'standalone') return out; // termina en el mint: sin cobertura
  const prot = isObject(plan.protection) ? plan.protection : {};
  if (prot.enabled === false) return out;
  out.push({ ...base, kind: notice ? 'creation_notice' : 'creation', account: validAccountId(prot.accountId) });
  return out;
}

/** Resuelve las filas en bruto contra las cuentas, aplicando la comprobacion de propietario. */
function expandRawRows(rows) {
  const accounts = new Map();
  for (const r of rows) {
    if (r.account_id != null && (r.link === 'ok' || !r.link) && !accounts.has(r.account_id)) {
      accounts.set(r.account_id, r);
    }
  }
  const out = [];
  for (const r of rows) {
    if (r.link !== 'raw') { out.push(r); continue; }
    for (const ref of rawRowToRefs(r)) {
      const acc = ref.account == null ? null : accounts.get(ref.account);
      const common = {
        kind: ref.kind, ref_id: ref.ref_id, ref_user_id: ref.ref_user_id, ref_name: ref.ref_name,
        asset: ref.asset, ref_status: ref.ref_status, account_ref: ref.account,
      };
      if (!acc || ref.ref_user_id == null) {
        out.push({ ...common, account_id: null, account_user_id: null, alias: null, address: null, link: 'missing' });
      } else if (acc.account_user_id !== ref.ref_user_id) {
        out.push({ ...common, account_id: acc.account_id, account_user_id: acc.account_user_id,
          alias: null, address: acc.address, link: 'other_user' });
      } else {
        out.push({ ...common, account_id: acc.account_id, account_user_id: acc.account_user_id,
          alias: acc.alias, address: acc.address, link: 'ok' });
      }
    }
  }
  return out;
}

const HEDGE_KINDS = ['hedge', 'protection', 'orchestrator', 'creation'];
const VALID_ADDRESS = /^0x[0-9a-f]{40}$/;

function emptyGroup(group, address) {
  return {
    group, // 'wallet' | 'unresolved' | 'invalid_address' | 'other_user'
    address,
    purpose: null,
    mixed: false,
    hedges: 0,
    protections: 0,
    orchestrators: 0,
    creations: 0,
    bots: 0,
    activeBots: 0,
    unresolved: group === 'unresolved' || group === 'invalid_address',
    userIds: [],
    accounts: [],
    botsToPause: [],
    items: [],
    notices: [],
  };
}

function pushUnique(list, value) {
  if (value !== null && value !== undefined && !list.includes(value)) list.push(value);
}

/**
 * @param {Array<object>} rows filas de WALLET_USAGE_SQL
 * @returns {Array<object>} Una entrada por wallet (group 'wallet', address en
 *   minusculas) con: purpose 'hedge'|'bots'|null, mixed, hedges, protections,
 *   orchestrators, creations, bots, activeBots, userIds, accounts, botsToPause,
 *   items, notices. Ademas, sin address: group 'unresolved' (referencias sin
 *   cuenta o con cuenta inexistente), 'invalid_address' (cuentas con direccion
 *   vacia o malformada) y 'other_user' (referencias a la cuenta de otro
 *   usuario; no afectan a nada).
 */
function classifyWalletUsage(rows) {
  const groups = new Map();
  const groupFor = (key, group, address) => {
    if (!groups.has(key)) groups.set(key, emptyGroup(group, address));
    return groups.get(key);
  };

  for (const r of expandRawRows(rows || [])) {
    const addr = r.address == null ? null : String(r.address).trim().toLowerCase();
    let link = r.link;
    if (!link) link = addr === null ? 'missing' : 'ok';

    let g;
    if (link === 'missing') g = groupFor('#unresolved', 'unresolved', null);
    else if (link === 'other_user') g = groupFor('#other_user', 'other_user', null);
    else if (addr !== null && VALID_ADDRESS.test(addr)) g = groupFor(addr, 'wallet', addr);
    else g = groupFor('#invalid', 'invalid_address', null);

    if (link === 'ok' && r.account_id != null && !g.accounts.some((a) => a.id === r.account_id)) {
      g.accounts.push({ id: r.account_id, userId: r.account_user_id, alias: r.alias, address: addr });
      pushUnique(g.userIds, r.account_user_id);
    }
    if (!r.kind) continue;

    const item = {
      kind: r.kind, id: r.ref_id, userId: r.ref_user_id, name: r.ref_name,
      asset: r.asset, status: r.ref_status, accountRef: r.account_ref ?? null,
      ownerUserId: link === 'other_user' ? r.account_user_id : null,
      address: addr,
    };
    if (r.kind === 'creation_notice' || r.kind === 'config_notice') { g.notices.push(item); continue; }

    pushUnique(g.userIds, r.ref_user_id);
    g.items.push(item);
    if (link === 'other_user') continue; // se lista, pero no cuenta como uso

    if (r.kind === 'hedge') g.hedges += 1;
    else if (r.kind === 'protection') g.protections += 1;
    else if (r.kind === 'orchestrator') g.orchestrators += 1;
    else if (r.kind === 'creation') g.creations += 1;
    else if (r.kind === 'bot') {
      g.bots += 1;
      if (r.ref_status === 'active') {
        g.activeBots += 1;
        g.botsToPause.push({ id: r.ref_id, name: r.ref_name, asset: r.asset, userId: r.ref_user_id });
      }
    }
  }

  const out = [];
  for (const g of groups.values()) {
    g.userIds.sort((x, y) => x - y);
    if (g.group === 'wallet') {
      const hedgeUse = g.hedges + g.protections + g.orchestrators + g.creations > 0;
      const botUse = g.bots > 0;
      g.purpose = hedgeUse ? 'hedge' : botUse ? 'bots' : null;
      g.mixed = hedgeUse && botUse;
    }
    // Solo las mixtas pausarian bots; lo que no es una wallet nunca pausa nada.
    if (!g.mixed) g.botsToPause = [];
    out.push(g);
  }
  return out;
}

/**
 * Resumen de completitud para el informe y la migracion.
 * `complete` es false si alguna referencia de cobertura (hedge, proteccion,
 * orquestador o creacion en curso) no se pudo asignar a una wallet valida: el
 * resultado "no hay mixtas" no es fiable. Para cada usuario afectado se dan sus
 * wallets y bots activos como candidatos a revisar.
 */
function summarizeWalletUsage(wallets) {
  const wallet = wallets.filter((w) => w.group === 'wallet');
  const unresolvedHedgeRefs = [];
  for (const w of wallets) {
    if (!w.unresolved) continue;
    for (const it of w.items) {
      if (HEDGE_KINDS.includes(it.kind)) {
        unresolvedHedgeRefs.push({ ...it, reason: w.group === 'invalid_address' ? 'invalid_address' : 'unresolved' });
      }
    }
  }
  const candidates = [];
  for (const userId of [...new Set(unresolvedHedgeRefs.map((r) => r.userId))]) {
    const own = userId == null ? [] : wallet.filter((w) => w.accounts.some((a) => a.userId === userId));
    candidates.push({
      userId,
      wallets: own.map((w) => w.address),
      activeBots: own.flatMap((w) => w.items
        .filter((i) => i.kind === 'bot' && i.status === 'active' && i.userId === userId)
        .map((i) => ({ id: i.id, name: i.name, asset: i.asset, address: w.address }))),
    });
  }
  return {
    complete: unresolvedHedgeRefs.length === 0,
    mixed: wallet.filter((w) => w.mixed),
    unresolvedHedgeRefs,
    candidates,
    otherUserRefs: wallets.filter((w) => w.group === 'other_user').flatMap((w) => w.items),
    notices: wallets.flatMap((w) => w.notices),
  };
}

/** Ejecuta la consulta con un cliente pg (ya dentro de una transaccion o no). */
async function loadWalletUsage(client) {
  const { rows } = await client.query(WALLET_USAGE_SQL);
  return classifyWalletUsage(rows);
}

module.exports = {
  WALLET_USAGE_SQL,
  TERMINAL_CREATE_STATUSES,
  classifyWalletUsage,
  summarizeWalletUsage,
  loadWalletUsage,
};
