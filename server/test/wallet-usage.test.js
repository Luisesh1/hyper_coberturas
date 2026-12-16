const test = require('node:test');
const assert = require('node:assert/strict');

const { WALLET_USAGE_SQL, classifyWalletUsage } = require('../src/services/wallet-purpose/usage');
const { formatReport, shortAddress } = require('../src/scripts/ops/wallet-purpose-report');

const A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1111';
const B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2222';

function row(over) {
  return {
    account_id: 1, account_user_id: 1, alias: 'cta', address: A,
    kind: null, ref_id: null, ref_user_id: null, ref_name: null, asset: null, ref_status: null,
    ...over,
  };
}
const find = (out, address) => out.find((w) => w.address === address);

test('solo cobertura: purpose hedge, no mixta', () => {
  const out = classifyWalletUsage([
    row({ kind: 'hedge', ref_id: 10, ref_user_id: 1, ref_status: 'open' }),
    row({ kind: 'protection', ref_id: 11, ref_user_id: 1, ref_status: 'active' }),
    row({ kind: 'orchestrator', ref_id: 12, ref_user_id: 1, ref_status: 'active' }),
  ]);
  const w = find(out, A);
  assert.equal(w.purpose, 'hedge');
  assert.equal(w.mixed, false);
  assert.deepEqual([w.hedges, w.protections, w.orchestrators, w.bots, w.activeBots], [1, 1, 1, 0, 0]);
});

test('solo bots: purpose bots; activeBots solo cuenta los que operan', () => {
  const out = classifyWalletUsage([
    row({ kind: 'bot', ref_id: 1, ref_status: 'active', ref_name: 'RSI', asset: 'ETH' }),
    row({ kind: 'bot', ref_id: 2, ref_status: 'paused', ref_name: 'RSI', asset: 'BTC' }),
    row({ kind: 'bot', ref_id: 3, ref_status: 'stopped', ref_name: 'RSI', asset: 'SOL' }),
  ]);
  const w = find(out, A);
  assert.equal(w.purpose, 'bots');
  assert.equal(w.mixed, false);
  assert.equal(w.bots, 3);
  assert.equal(w.activeBots, 1);
  assert.deepEqual(w.botsToPause, []);
});

test('mixta: purpose hedge, mixed true y lista los bots activos a pausar', () => {
  const out = classifyWalletUsage([
    row({ kind: 'hedge', ref_id: 10, ref_user_id: 1, ref_status: 'entry_pending' }),
    row({ kind: 'bot', ref_id: 7, ref_user_id: 1, ref_status: 'active', ref_name: 'MACD', asset: 'ETH' }),
    row({ kind: 'bot', ref_id: 8, ref_user_id: 1, ref_status: 'paused', ref_name: 'MACD', asset: 'BTC' }),
  ]);
  const w = find(out, A);
  assert.equal(w.purpose, 'hedge');
  assert.equal(w.mixed, true);
  assert.equal(w.botsToPause.length, 1);
  assert.deepEqual(
    { id: w.botsToPause[0].id, name: w.botsToPause[0].name, asset: w.botsToPause[0].asset, userId: w.botsToPause[0].userId },
    { id: 7, name: 'MACD', asset: 'ETH', userId: 1 }
  );
});

test('sin uso: purpose null y recuentos a cero', () => {
  const out = classifyWalletUsage([row({})]);
  const w = find(out, A);
  assert.equal(w.purpose, null);
  assert.equal(w.mixed, false);
  assert.deepEqual([w.hedges, w.protections, w.orchestrators, w.bots, w.activeBots], [0, 0, 0, 0, 0]);
});

test('dos usuarios con la misma wallet en distinta capitalizacion se agrupan', () => {
  const out = classifyWalletUsage([
    row({ account_id: 1, account_user_id: 1, address: A.toLowerCase(), kind: 'hedge', ref_id: 1, ref_user_id: 1, ref_status: 'open' }),
    row({ account_id: 2, account_user_id: 2, address: A.toUpperCase().replace('0X', '0x'), kind: 'bot', ref_id: 5, ref_user_id: 2, ref_status: 'active', ref_name: 'X', asset: 'ETH' }),
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].address, A.toLowerCase());
  assert.equal(out[0].mixed, true);
  assert.deepEqual(out[0].userIds, [1, 2]);
  assert.equal(out[0].accounts.length, 2);
});

test('wallets distintas no se mezclan', () => {
  const out = classifyWalletUsage([
    row({ kind: 'hedge', ref_id: 1, ref_status: 'open' }),
    row({ account_id: 2, address: B, kind: 'bot', ref_id: 2, ref_status: 'active', ref_name: 'X', asset: 'ETH' }),
  ]);
  assert.equal(out.length, 2);
  assert.equal(find(out, A).purpose, 'hedge');
  assert.equal(find(out, B).purpose, 'bots');
  assert.ok(out.every((w) => !w.mixed));
});

test('referencias sin cuenta resoluble aparecen como no resueltas y no se pierden', () => {
  const out = classifyWalletUsage([
    row({ account_id: null, account_user_id: null, alias: null, address: null, account_ref: null,
      kind: 'hedge', ref_id: 99, ref_user_id: 3, ref_status: 'open' }),
    row({ account_id: 77, account_user_id: null, alias: null, address: null, account_ref: 77,
      kind: 'orchestrator', ref_id: 98, ref_user_id: 3, ref_status: 'active' }),
  ]);
  const un = out.filter((w) => w.unresolved);
  assert.equal(un.length, 1);
  assert.equal(un[0].address, null);
  assert.equal(un[0].hedges, 1);
  assert.equal(un[0].orchestrators, 1);
  assert.equal(un[0].mixed, false);
  assert.equal(un[0].items.length, 2);
});

test('SQL: solo lectura de lo necesario, sin secretos ni emails', () => {
  assert.match(WALLET_USAGE_SQL, /closed/);
  assert.match(WALLET_USAGE_SQL, /cancelled/);
  assert.match(WALLET_USAGE_SQL, /archived/);
  assert.doesNotMatch(WALLET_USAGE_SQL, /private_key|encrypted|email|password|token_hash|secret/i);
  assert.doesNotMatch(WALLET_USAGE_SQL, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)\b/i);
  assert.doesNotMatch(WALLET_USAGE_SQL, /\$\d/);
});

test('informe: texto en castellano con resumen, tambien sin mixtas', () => {
  const sin = formatReport(classifyWalletUsage([
    row({ kind: 'hedge', ref_id: 1, ref_status: 'open' }),
  ]));
  assert.match(sin, /No hay cuentas mixtas/);
  assert.match(sin.trim().split('\n').pop(), /^RESUMEN:/);

  const con = formatReport(classifyWalletUsage([
    row({ kind: 'hedge', ref_id: 1, ref_user_id: 1, ref_status: 'open' }),
    row({ kind: 'bot', ref_id: 7, ref_user_id: 1, ref_status: 'active', ref_name: 'MACD', asset: 'ETH' }),
  ]));
  assert.match(con, /MACD/);
  assert.match(con, /ETH/);
  assert.match(con, new RegExp(shortAddress(A).replace('…', '.')));
  assert.doesNotMatch(con, new RegExp(A));
  assert.match(con.trim().split('\n').pop(), /^RESUMEN:.*1 cuenta/);
});
