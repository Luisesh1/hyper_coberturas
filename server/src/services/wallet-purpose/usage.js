/**
 * Uso de cada wallet de Hyperliquid: cobertura, bots o ambos.
 *
 * Modulo puro: solo una consulta SQL y una funcion que clasifica sus filas.
 * No importa db, config ni nada que arranque servicios, para que lo puedan
 * reutilizar tanto el informe de solo lectura como la migracion que asigne un
 * unico proposito a cada wallet. Las dos deben aplicar exactamente las mismas
 * reglas, por eso viven aqui.
 *
 * Reglas (decididas en el diseno):
 *  - Cuenta como uso de COBERTURA: hedges con estado distinto de closed y
 *    cancelled; protecciones (protected_uniswap_pools) active; orquestadores
 *    (lp_orchestrators) distintos de archived.
 *  - Cuenta como uso de BOTS: todos los bot_instances, sea cual sea su estado.
 *    Los "activos" (los que de verdad operan) son status = 'active'; draft,
 *    paused, stopped y error no operan.
 *  - Se agrupa por lower(address) entre todos los usuarios.
 *
 * Como apunta cada tabla a la cuenta (migraciones 001 y 008):
 *  - hedges.hyperliquid_account_id: NULLABLE (coberturas legacy), sin ON DELETE.
 *  - protected_uniswap_pools.hyperliquid_account_id: NOT NULL, ON DELETE CASCADE.
 *  - lp_orchestrators.hyperliquid_account_id: NULLABLE, ON DELETE SET NULL. La
 *    cuenta con la que opera la proteccion tambien va en protection_config_json
 *    ("accountId"); se lee con una regex para no depender de que el JSON sea
 *    valido ni traer la configuracion entera.
 *  - bot_instances.hyperliquid_account_id: NOT NULL, ON DELETE CASCADE.
 * Toda referencia que no llegue a una cuenta existente se devuelve igualmente,
 * con address NULL: no puede desaparecer del informe.
 *
 * Nunca se seleccionan claves cifradas, tokens ni emails.
 */

const WALLET_USAGE_SQL = `
WITH orch AS (
  SELECT o.id, o.user_id, o.name, o.inferred_asset, o.status,
         o.hyperliquid_account_id AS col_id,
         NULLIF(substring(o.protection_config_json from '"accountId"\\s*:\\s*"?([0-9]{1,9})'), '')::int AS cfg_id
    FROM lp_orchestrators o
   WHERE o.status <> 'archived'
),
refs AS (
  SELECT 'hedge'::text AS kind, h.id AS ref_id, h.user_id AS ref_user_id,
         h.hyperliquid_account_id AS account_ref,
         h.label AS ref_name, h.asset, h.status AS ref_status
    FROM hedges h
   WHERE h.status NOT IN ('closed', 'cancelled')
  UNION ALL
  SELECT 'protection', p.id, p.user_id, p.hyperliquid_account_id,
         p.token0_symbol || '/' || p.token1_symbol, p.inferred_asset, p.status
    FROM protected_uniswap_pools p
   WHERE p.status = 'active'
  UNION ALL
  SELECT 'orchestrator', o.id, o.user_id, o.col_id, o.name, o.inferred_asset, o.status
    FROM orch o
   WHERE o.col_id IS NOT NULL OR o.cfg_id IS NULL
  UNION ALL
  SELECT 'orchestrator', o.id, o.user_id, o.cfg_id, o.name, o.inferred_asset, o.status
    FROM orch o
   WHERE o.cfg_id IS NOT NULL AND o.cfg_id IS DISTINCT FROM o.col_id
  UNION ALL
  SELECT 'bot', b.id, b.user_id, b.hyperliquid_account_id, s.name, b.asset, b.status
    FROM bot_instances b
    LEFT JOIN strategies s ON s.id = b.strategy_id
)
SELECT a.id AS account_id, a.user_id AS account_user_id, a.alias,
       lower(a.address) AS address, a.id AS account_ref,
       r.kind, r.ref_id, r.ref_user_id, r.ref_name, r.asset, r.ref_status
  FROM hyperliquid_accounts a
  LEFT JOIN refs r ON r.account_ref = a.id
UNION ALL
SELECT NULL, NULL, NULL, NULL, r.account_ref,
       r.kind, r.ref_id, r.ref_user_id, r.ref_name, r.asset, r.ref_status
  FROM refs r
 WHERE NOT EXISTS (SELECT 1 FROM hyperliquid_accounts a WHERE a.id = r.account_ref)
 ORDER BY 4 NULLS LAST, 6, 7
`;

function emptyGroup(address) {
  return {
    address,
    purpose: null,
    mixed: false,
    hedges: 0,
    protections: 0,
    orchestrators: 0,
    bots: 0,
    activeBots: 0,
    unresolved: address === null,
    userIds: [],
    accounts: [],
    botsToPause: [],
    items: [],
  };
}

function pushUnique(list, value) {
  if (value !== null && value !== undefined && !list.includes(value)) list.push(value);
}

/**
 * @param {Array<object>} rows filas de WALLET_USAGE_SQL
 * @returns {Array<{address: string|null, purpose: 'hedge'|'bots'|null, mixed: boolean,
 *   hedges: number, protections: number, orchestrators: number, bots: number,
 *   activeBots: number, unresolved: boolean, userIds: number[],
 *   accounts: Array<{id:number,userId:number,alias:string}>,
 *   botsToPause: Array<{id:number,name:string,asset:string,userId:number}>,
 *   items: object[]}>}
 *   Una entrada por wallet (lower(address)); las referencias sin cuenta
 *   resoluble van juntas en una entrada con address null y unresolved true.
 */
function classifyWalletUsage(rows) {
  const groups = new Map();
  for (const r of rows || []) {
    const address = r.address ? String(r.address).toLowerCase() : null;
    if (!groups.has(address)) groups.set(address, emptyGroup(address));
    const g = groups.get(address);

    if (address !== null && r.account_id != null
        && !g.accounts.some((a) => a.id === r.account_id)) {
      g.accounts.push({ id: r.account_id, userId: r.account_user_id, alias: r.alias });
      pushUnique(g.userIds, r.account_user_id);
    }
    if (!r.kind) continue;

    pushUnique(g.userIds, r.ref_user_id);
    const item = {
      kind: r.kind, id: r.ref_id, userId: r.ref_user_id, name: r.ref_name,
      asset: r.asset, status: r.ref_status, accountRef: r.account_ref ?? null,
    };
    g.items.push(item);
    if (r.kind === 'hedge') g.hedges += 1;
    else if (r.kind === 'protection') g.protections += 1;
    else if (r.kind === 'orchestrator') g.orchestrators += 1;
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
    const hedgeUse = g.hedges + g.protections + g.orchestrators > 0;
    const botUse = g.bots > 0;
    g.purpose = hedgeUse ? 'hedge' : botUse ? 'bots' : null;
    g.mixed = hedgeUse && botUse;
    // Solo las mixtas pausarian bots; en el resto la lista no aplica.
    // Las referencias sin cuenta no son una wallet: nunca se pausa nada por ellas.
    if (g.unresolved) { g.mixed = false; g.purpose = null; }
    if (!g.mixed) g.botsToPause = [];
    g.userIds.sort((x, y) => x - y);
    out.push(g);
  }
  return out;
}

module.exports = { WALLET_USAGE_SQL, classifyWalletUsage };
