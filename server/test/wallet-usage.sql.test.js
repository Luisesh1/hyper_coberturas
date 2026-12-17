/**
 * Integración contra Postgres real: solo corre con
 * WALLET_USAGE_TEST_DATABASE_URL apuntando a una base desechable. Aplica TODAS
 * las migraciones en un esquema temporal, inserta fixtures de cada caso y
 * ejecuta WALLET_USAGE_SQL tal cual; borra el esquema al terminar.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const DATABASE_URL = process.env.WALLET_USAGE_TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'WALLET_USAGE_TEST_DATABASE_URL no definido';

const H = (c) => `0x${c.repeat(40)}`;
const W = '0xAbCdEf0000000000000000000000000000001111';

const FIXTURES = `
INSERT INTO users(id,username,password_hash,name,created_at,updated_at)
  VALUES (1,'u1','x','U1',1,1),(2,'u2','x','U2',1,1),(3,'u3','x','U3',1,1);
INSERT INTO strategies(id,user_id,name,script_source,created_at,updated_at)
  VALUES (1,1,'RSI',  's',1,1),(2,2,'MACD','s',1,1),(3,3,'EMA','s',1,1);
INSERT INTO hyperliquid_accounts(id,user_id,alias,address,private_key_encrypted,created_at,updated_at) VALUES
 (1,1,'a1','${W}','SECRET1',1,1),
 (2,2,'a2','${W.toLowerCase()}','SECRET2',1,1),
 (3,3,'a3','  ${W.toUpperCase().replace('0X', '0x')}  ','SECRET3',1,1),
 (4,1,'solo-bots','${H('4')}','SECRET4',1,1),
 (5,1,'sin-uso','${H('5')}','SECRET5',1,1),
 (6,1,'creando','${H('6')}','SECRET6',1,1),
 (7,1,'cfg-ok','${H('7')}','SECRET7',1,1),
 (8,2,'rota','','SECRET8',1,1),
 (10,1,'libre','${H('b')}','SECRET10',1,1),
 (9,1,'solo-hedge','${H('9')}','SECRET9',1,1);
-- una wallet en tres cuentas: hedge en la 1, bot activo en la 3
INSERT INTO hedges(id,user_id,hyperliquid_account_id,asset,entry_price,exit_price,size,status,created_at) VALUES
 (1,1,1,'ETH',1,1,1,'open',1),
 (2,1,5,'ETH',1,1,1,'closed',1),
 (3,1,5,'ETH',1,1,1,'cancelled',1),
 (4,1,NULL,'SOL',1,1,1,'open',1),
 (5,2,8,'BTC',1,1,1,'open',1),
 (6,1,9,'ETH',1,1,1,'error',1),
 (7,NULL,5,'ETH',1,1,1,'open',1);
INSERT INTO bot_instances(id,user_id,strategy_id,hyperliquid_account_id,asset,status,created_at,updated_at) VALUES
 (11,3,3,3,'ETH','active',1,1),
 (12,3,3,3,'BTC','paused',1,1),
 (13,1,1,4,'ETH','active',1,1),
 (14,1,1,6,'ETH','active',1,1),
 (15,2,2,8,'SOL','active',1,1);
-- orquestadores: columna, config valida, y configs que NO deben resolverse
INSERT INTO lp_orchestrators(id,user_id,hyperliquid_account_id,name,network,version,wallet_address,token0_address,token1_address,token0_symbol,token1_symbol,inferred_asset,status,initial_total_usd,strategy_config_json,protection_config_json,accounting_json,created_at,updated_at) VALUES
 (1,2,4,'cruzado-col','n','v3','0x','0x','0x','A','B','ETH','active',1,'{}',NULL,'{}',1,1),
 (2,2,NULL,'cruzado-cfg','n','v3','0x','0x','0x','A','B','ETH','active',1,'{}','{"accountId":4}','{}',1,1),
 (3,1,NULL,'cfg-ok','n','v3','0x','0x','0x','A','B','ETH','stopped',1,'{}','{"accountId":7}','{}',1,1),
 (4,1,NULL,'json-roto','n','v3','0x','0x','0x','A','B','ETH','active',1,'{}','not json {{','{}',1,1),
 (5,1,NULL,'id-texto','n','v3','0x','0x','0x','A','B','ETH','active',1,'{}','{"accountId":"7"}','{}',1,1),
 (6,1,NULL,'id-decimal','n','v3','0x','0x','0x','A','B','ETH','active',1,'{}','{"accountId":7.5}','{}',1,1),
 (7,1,NULL,'id-anidado','n','v3','0x','0x','0x','A','B','ETH','active',1,'{}','{"protection":{"accountId":7}}','{}',1,1),
 (8,1,NULL,'id-enorme','n','v3','0x','0x','0x','A','B','ETH','active',1,'{}','{"accountId":99999999999}','{}',1,1),
 (9,1,NULL,'id-cero','n','v3','0x','0x','0x','A','B','ETH','active',1,'{}','{"accountId":0}','{}',1,1),
 (11,1,NULL,'sin-prot-false','n','v3','0x','0x','0x','A','B','ETH','active',1,'{}','{"enabled":false}','{}',1,1),
 (12,1,NULL,'sin-prot-null','n','v3','0x','0x','0x','A','B','ETH','active',1,'{}',NULL,'{}',1,1),
 (13,1,NULL,'sin-prot-jsonnull','n','v3','0x','0x','0x','A','B','ETH','active',1,'{}','null','{}',1,1),
 (14,1,7,'col-y-cfg-rota','n','v3','0x','0x','0x','A','B','ETH','active',1,'{}','not json {{','{}',1,1),
 (15,1,NULL,'enabled-sin-id','n','v3','0x','0x','0x','A','B','ETH','active',1,'{}','{"enabled":true}','{}',1,1),
 (16,1,NULL,'sin-clave-enabled','n','v3','0x','0x','0x','A','B','ETH','active',1,'{}','{}','{}',1,1),
 (10,1,5,'archivado','n','v3','0x','0x','0x','A','B','ETH','archived',1,'{}',NULL,'{}',1,1);
INSERT INTO position_action_operations(id,user_id,operation_key,kind,action,network,version,wallet_address,tx_hashes_json,status,step,plan_json,created_at,updated_at) VALUES
 (101,1,'k101','orchestrated_lp_create','a','n','v3','0x','[]','committing','s','{"name":"wiz","protection":{"enabled":true,"accountId":6}}',1,1),
 (102,1,'k102','orchestrated_lp_create','a','n','v3','0x','[]','compensated','s','{"name":"comp","protection":{"accountId":9}}',1,1),
 (103,1,'k103','orchestrated_lp_create','a','n','v3','0x','[]','awaiting_signature','s','not json',1,1),
 (104,1,'k104','orchestrated_lp_create','a','n','v3','0x','[]','done','s','{"protection":{"accountId":9}}',1,1),
 (105,1,'k105','orchestrated_lp_create','a','n','v3','0x','[]','failed','s','{"protection":{"accountId":9}}',1,1),
 (106,2,'k106','orchestrated_lp_create','a','n','v3','0x','[]','queued','s','{"protection":{"enabled":true,"accountId":4}}',1,1),
 (107,1,'k107','orchestrated_lp_create','a','n','v3','0x','[]','committing','s','{"protection":{"enabled":false,"accountId":5}}',1,1),
 (109,1,'k109','orchestrated_lp_create','a','n','v3','0x','[]','done','s','{"name":"a\\u0000b","protection":{"accountId":9}}',1,1),
 (110,1,'k110','orchestrated_lp_create','a','n','v3','0x','[]','committing','s','{"name":"\\ud83d","protection":{"enabled":true,"accountId":7}}',1,1),
 (111,1,'k111','orchestrated_lp_create','a','n','v3','0x','[]','compensated','s','{"name":"\\u0000","protection":{"accountId":9}}',1,1),
 (112,1,'k112','orchestrated_lp_create','a','n','v3','0x','[]','committing','s','{"mode":"standalone","protection":{"accountId":4}}',1,1),
 (113,1,'k113','orchestrated_lp_create','a','n','v3','0x','[]','committing','s','{"name":"\\u0000","protection":{"enabled":true,"accountId":6}}',1,1),
 (108,1,'k108','orchestrated_lp_create','a','n','v3','0x','[]','committing','s','{"protection":{"enabled":true,"accountId":5}}',1,1);
-- En curso con orquestador: el de la 108 está archivado y el de la 113 apunta a otra cuenta (la 7).
UPDATE lp_orchestrators SET creation_operation_id = 108 WHERE id = 10;
UPDATE lp_orchestrators SET creation_operation_id = 113 WHERE id = 3;
`;

test('WALLET_USAGE_SQL contra Postgres real y migraciones reales', { skip }, async (t) => {
  const { Client } = require('pg');
  const { loadWalletUsage, summarizeWalletUsage } = require('../src/services/wallet-purpose/usage');
  const schema = `wallet_usage_test_${process.pid}_${Date.now()}`;
  const client = new Client({ connectionString: DATABASE_URL, options: `-c search_path=${schema}` });
  await client.connect();
  t.after(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  });
  await client.query(`CREATE SCHEMA ${schema}`);
  const dir = path.join(__dirname, '../src/db/migrations');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    await client.query(fs.readFileSync(path.join(dir, f), 'utf8'));
  }
  await client.query(FIXTURES);

  // Dentro de una transaccion de solo lectura, como en el informe y la migracion.
  await client.query('BEGIN TRANSACTION READ ONLY');
  let wallets;
  try {
    wallets = await loadWalletUsage(client);
    await assert.rejects(client.query('DELETE FROM bot_instances'), /read-only/);
  } finally {
    await client.query('ROLLBACK');
  }
  const by = (a) => wallets.find((w) => w.address === a);
  const sum = summarizeWalletUsage(wallets);

  // Una wallet en tres cuentas (distintos usuarios, mayusculas, espacios): un grupo, mixta.
  const w = by(W.toLowerCase());
  assert.deepEqual(w.accounts.map((a) => a.id).sort(), [1, 2, 3]);
  assert.deepEqual(w.userIds, [1, 2, 3]);
  assert.equal(w.mixed, true);
  assert.equal(w.purpose, 'hedge');
  assert.deepEqual(w.botsToPause.map((b) => [b.id, b.name]), [[11, 'EMA']]);
  assert.equal(w.bots, 2);

  // Bots-only con referencias de OTRO usuario (columna, config y creacion): no es mixta.
  const b4 = by(H('4'));
  assert.equal(b4.purpose, 'bots');
  assert.equal(b4.mixed, false);
  assert.equal(b4.orchestrators, 0);
  assert.equal(b4.creations, 0);
  assert.deepEqual(b4.botsToPause, []);
  const cross = wallets.find((x) => x.group === 'other_user');
  assert.deepEqual(cross.items.map((i) => `${i.kind}:${i.id}`).sort(), ['creation:106', 'orchestrator:1', 'orchestrator:2']);

  // Hedges cerrados/cancelados y orquestador archivado no cuentan; su creacion aun en curso (108), si.
  const reopening = by(H('5'));
  assert.deepEqual([reopening.hedges, reopening.orchestrators, reopening.creations, reopening.purpose], [0, 0, 1, 'hedge']);
  assert.equal(by(H('b')).purpose, null);

  // Creacion en curso suma como cobertura -> mixta con el bot activo 14.
  const creating = by(H('6'));
  assert.equal(creating.creations, 2); // planes 101 y 113 (este con \u0000)
  assert.equal(creating.mixed, true);
  assert.deepEqual(creating.botsToPause.map((b) => b.id), [14]);

  // Config valida resuelve; el orquestador parado cuenta (se marca en el informe, no aqui).
  const cfg = by(H('7'));
  assert.equal(cfg.orchestrators, 2); // orq 3 por config y orq 14 por columna (su config rota solo avisa)
  assert.equal(cfg.creations, 1); // plan 110 con sustituto suelto en el nombre
  assert.equal(cfg.purpose, 'hedge');

  // Hedge en error cuenta como cobertura; compensada solo es aviso.
  const hedgeOnly = by(H('9'));
  assert.equal(hedgeOnly.hedges, 1);
  assert.equal(hedgeOnly.creations, 0);
  assert.deepEqual(sum.notices.map((n) => `${n.kind}:${n.id}`).sort(), ['config_notice:14', 'creation_notice:102', 'creation_notice:111']);

  // Sin resolver: hedges NULL, orquestadores con proteccion activa sin cuenta valida, plan roto.
  // Los orquestadores 11, 12 y 13 (sin proteccion) y el plan standalone 112 no aparecen en ninguna parte.
  const un = wallets.find((x) => x.group === 'unresolved');
  assert.deepEqual(
    un.items.map((i) => `${i.kind}:${i.id}`).sort(),
    ['creation:103', 'hedge:4', 'hedge:7', 'orchestrator:4', 'orchestrator:5', 'orchestrator:6', 'orchestrator:7', 'orchestrator:8', 'orchestrator:9', 'orchestrator:15', 'orchestrator:16'].sort(),
  );
  // Direccion vacia: grupo propio, su hedge no se pierde.
  const inv = wallets.find((x) => x.group === 'invalid_address');
  assert.deepEqual(inv.accounts.map((a) => a.id), [8]);
  assert.equal(inv.hedges, 1);
  assert.equal(inv.bots, 1);

  assert.equal(sum.complete, false);
  assert.equal(sum.unresolvedHedgeRefs.length, 12);
  // Candidatos del usuario 1: sus wallets y sus bots activos.
  const c1 = sum.candidates.find((c) => c.userId === 1);
  assert.equal(sum.otherUserRefs.some((r) => r.id === 7), false); // user_id NULL no es de otro usuario
  assert.deepEqual(c1.activeBots.map((b) => b.id).sort((a, b) => a - b), [13, 14]);
  // Nada de claves en las filas devueltas.
  assert.doesNotMatch(JSON.stringify(wallets), /SECRET/);
});
