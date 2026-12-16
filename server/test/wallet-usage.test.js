const test = require('node:test');
const assert = require('node:assert/strict');

const fs = require('node:fs');
const path = require('node:path');
const {
  WALLET_USAGE_SQL, TERMINAL_CREATE_STATUSES, classifyWalletUsage, summarizeWalletUsage,
} = require('../src/services/wallet-purpose/usage');
const { formatReport, shortAddress } = require('../src/scripts/ops/wallet-purpose-report');

const A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1111';
const B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2222';

function row(over) {
  return {
    account_id: 1, account_user_id: 1, alias: 'cta', address: A, account_ref: 1, link: 'ok',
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
      kind: 'hedge', ref_id: 99, ref_user_id: 3, ref_status: 'open', link: 'missing' }),
    row({ account_id: 77, account_user_id: null, alias: null, address: null, account_ref: 77,
      kind: 'orchestrator', ref_id: 98, ref_user_id: 3, ref_status: 'active', link: 'missing' }),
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
  assert.doesNotMatch(sin, /\(0\)/);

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

const missingHedge = (over = {}) => row({
  account_id: null, account_user_id: null, alias: null, address: null, account_ref: null, link: 'missing',
  kind: 'hedge', ref_id: 50, ref_user_id: 1, ref_status: 'open', asset: 'ETH', ...over,
});

test('una referencia a la cuenta de otro usuario no cambia la clasificacion y se lista aparte', () => {
  const out = classifyWalletUsage([
    row({ kind: 'bot', ref_id: 1, ref_user_id: 1, ref_status: 'active', ref_name: 'RSI', asset: 'ETH' }),
    row({ account_id: 1, account_user_id: 1, alias: null, kind: 'orchestrator', ref_id: 9, ref_user_id: 2,
      ref_status: 'active', link: 'other_user' }),
  ]);
  const w = find(out, A);
  assert.equal(w.mixed, false);
  assert.equal(w.purpose, 'bots');
  assert.equal(w.orchestrators, 0);
  assert.deepEqual(w.botsToPause, []);
  const sum = summarizeWalletUsage(out);
  assert.equal(sum.otherUserRefs.length, 1);
  assert.equal(sum.complete, true);
  const text = formatReport(out);
  assert.match(text, /OTRO USUARIO/);
  assert.match(text, /No hay cuentas mixtas/);
});

test('hedge sin cuenta resoluble: resultado incompleto con candidatos del mismo usuario', () => {
  const out = classifyWalletUsage([
    row({ kind: 'bot', ref_id: 1, ref_user_id: 1, ref_status: 'active', ref_name: 'RSI', asset: 'ETH' }),
    row({ account_id: 2, account_user_id: 2, address: B, kind: 'bot', ref_id: 2, ref_user_id: 2, ref_status: 'active', ref_name: 'Otro', asset: 'BTC' }),
    missingHedge(),
  ]);
  const sum = summarizeWalletUsage(out);
  assert.equal(sum.complete, false);
  assert.equal(sum.unresolvedHedgeRefs.length, 1);
  assert.equal(sum.candidates.length, 1);
  assert.equal(sum.candidates[0].userId, 1);
  assert.deepEqual(sum.candidates[0].wallets, [A]);
  assert.deepEqual(sum.candidates[0].activeBots.map((b) => b.id), [1]);
  const text = formatReport(out);
  assert.match(text, /RESULTADO INCOMPLETO/);
  assert.doesNotMatch(text, /No hay cuentas mixtas: ningún bot se pausaría\./);
  assert.match(text, /bot activo #1/);
  assert.doesNotMatch(text, /bot activo #2/);
  assert.match(text.trim().split('\n').pop(), /^RESUMEN \(INCOMPLETO\):/);
});

test('direccion vacia o malformada va a su propio grupo, no a cuenta inexistente', () => {
  const out = classifyWalletUsage([
    row({ account_id: 3, address: '', alias: 'rota', kind: 'hedge', ref_id: 4, ref_user_id: 1, ref_status: 'open', asset: 'ETH' }),
    row({ account_id: 4, address: '0x1234', alias: 'corta' }),
  ]);
  const inv = out.find((w) => w.group === 'invalid_address');
  assert.equal(inv.accounts.length, 2);
  assert.equal(inv.hedges, 1);
  assert.equal(inv.mixed, false);
  assert.equal(out.some((w) => w.group === 'unresolved'), false);
  const sum = summarizeWalletUsage(out);
  assert.equal(sum.complete, false);
  assert.equal(sum.unresolvedHedgeRefs[0].reason, 'invalid_address');
  const text = formatReport(out);
  assert.match(text, /DIRECCIÓN INVÁLIDA/);
  assert.doesNotMatch(text, /inexistente/);
});

test('creacion de LP en curso cuenta como cobertura; compensada solo avisa', () => {
  const out = classifyWalletUsage([
    row({ kind: 'creation', ref_id: 5, ref_user_id: 1, ref_status: 'committing', ref_name: 'wizard' }),
    row({ kind: 'creation_notice', ref_id: 6, ref_user_id: 1, ref_status: 'compensated' }),
    row({ kind: 'bot', ref_id: 1, ref_user_id: 1, ref_status: 'active', ref_name: 'RSI', asset: 'ETH' }),
  ]);
  const w = find(out, A);
  assert.equal(w.creations, 1);
  assert.equal(w.purpose, 'hedge');
  assert.equal(w.mixed, true);
  assert.equal(w.notices.length, 1);
  const solo = find(classifyWalletUsage([
    row({ kind: 'creation_notice', ref_id: 6, ref_user_id: 1, ref_status: 'compensated' }),
    row({ kind: 'bot', ref_id: 1, ref_user_id: 1, ref_status: 'active', ref_name: 'RSI', asset: 'ETH' }),
  ]), A);
  assert.equal(solo.mixed, false);
  assert.match(formatReport(classifyWalletUsage([
    row({ kind: 'creation_notice', ref_id: 6, ref_user_id: 1, ref_status: 'compensated' }),
  ])), /AVISOS/);
});

test('informe: lista cada elemento que hace mixta la wallet y marca los que pueden no estar vivos', () => {
  const text = formatReport(classifyWalletUsage([
    row({ kind: 'hedge', ref_id: 10, ref_user_id: 1, ref_status: 'error', asset: 'ETH' }),
    row({ kind: 'orchestrator', ref_id: 12, ref_user_id: 1, ref_status: 'stopped', ref_name: 'orq', asset: 'BTC' }),
    row({ kind: 'bot', ref_id: 7, ref_user_id: 1, ref_status: 'active', ref_name: 'MACD', asset: 'ETH' }),
  ]));
  assert.match(text, /coberturas no cerradas: 1/);
  assert.match(text, /cobertura #10.*ETH.*estado error.*puede no estar viva/);
  assert.match(text, /orquestador #12.*BTC.*estado stopped.*puede no estar vivo/);
  assert.match(text, /nadie la gestiona/);
  assert.match(text, /solo en Hyperliquid|únicamente en Hyperliquid/);
});

test('los estados terminales de creacion son los del repositorio', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/repositories/uniswap-operation.repository.js'), 'utf8');
  const m = src.match(/status NOT IN \(([^)]*)\)\s*\n\s*AND \(claim_lease_until/);
  assert.ok(m, 'no se encontro la lista terminal en el repositorio');
  const repo = m[1].split(',').map((x) => x.trim().replace(/'/g, '')).sort();
  assert.deepEqual([...TERMINAL_CREATE_STATUSES].sort(), repo);
  for (const st of TERMINAL_CREATE_STATUSES) assert.ok(WALLET_USAGE_SQL.includes(`'${st}'`));
});

test('el script escucha los errores del cliente para salir limpio', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/scripts/ops/wallet-purpose-report.js'), 'utf8');
  assert.match(src, /client\.on\('error'/);
});

// --- Ronda 2: filas con JSON en bruto (se interpretan en JS) ---
const rawOrch = (cfg, over = {}) => row({
  account_id: null, account_user_id: null, alias: null, address: null, account_ref: null,
  kind: 'orchestrator_raw', ref_id: 30, ref_user_id: 1, ref_name: 'orq', asset: 'ETH', ref_status: 'active',
  link: 'raw', json_text: cfg, ...over,
});
const rawCreate = (plan, over = {}) => row({
  account_id: null, account_user_id: null, alias: null, address: null, account_ref: null,
  kind: 'creation_raw', ref_id: 40, ref_user_id: 1, ref_name: null, asset: null, ref_status: 'committing',
  link: 'raw', json_text: plan, ...over,
});

test('orquestador sin proteccion (config NULL, null o enabled:false) no es una referencia sin resolver', () => {
  for (const cfg of [null, 'null', '{"enabled":false}']) {
    const out = classifyWalletUsage([row({}), rawOrch(cfg)]);
    const sum = summarizeWalletUsage(out);
    assert.equal(sum.complete, true, `cfg=${cfg}`);
    assert.equal(out.some((w) => w.group === 'unresolved'), false);
    assert.equal(find(out, A).orchestrators, 0);
  }
});

test('orquestador con proteccion activa sin cuenta valida sigue sin resolver (sin clave enabled = activa)', () => {
  for (const cfg of ['{"enabled":true}', '{}', 'not json {{', '[]', '{"accountId":"1"}', '{"accountId":1.5}',
    '{"accountId":0}', '{"accountId":99999999999}', '{"protection":{"accountId":1}}']) {
    const sum = summarizeWalletUsage(classifyWalletUsage([row({}), rawOrch(cfg)]));
    assert.equal(sum.complete, false, `cfg=${cfg}`);
    assert.equal(sum.unresolvedHedgeRefs[0].kind, 'orchestrator');
  }
});

test('orquestador con cuenta en la config se resuelve; la comprobacion de propietario sigue', () => {
  const ok = classifyWalletUsage([row({}), rawOrch('{"enabled":true,"accountId":1}')]);
  assert.equal(find(ok, A).orchestrators, 1);
  const otro = classifyWalletUsage([row({}), rawOrch('{"accountId":1}', { ref_user_id: 2 })]);
  assert.equal(find(otro, A).orchestrators, 0);
  assert.equal(summarizeWalletUsage(otro).otherUserRefs.length, 1);
});

test('config rota junto a una cuenta valida en la columna: cuenta la columna y avisa', () => {
  const out = classifyWalletUsage([row({}), rawOrch('not json {{', { account_ref: 1 })]);
  assert.equal(find(out, A).orchestrators, 1);
  const sum = summarizeWalletUsage(out);
  assert.equal(sum.complete, true);
  assert.equal(sum.notices.length, 1);
  assert.equal(sum.notices[0].kind, 'config_notice');
  assert.match(formatReport(out), /AVISOS/);
});

test('plan de creacion: JSON con \\u0000 o sustituto suelto se lee en JS; roto = sin resolver', () => {
  const plan = (name) => `{"name":"${name}","protection":{"enabled":true,"accountId":1}}`;
  for (const name of ['a\\u0000b', '\\ud83d']) {
    const out = classifyWalletUsage([row({}), rawCreate(plan(name))]);
    assert.equal(find(out, A).creations, 1, name);
  }
  const roto = summarizeWalletUsage(classifyWalletUsage([row({}), rawCreate('not json')]));
  assert.equal(roto.complete, false);
  assert.equal(roto.unresolvedHedgeRefs[0].kind, 'creation');
});

test('plan standalone o sin proteccion no abre cobertura; compensada solo avisa', () => {
  const standalone = classifyWalletUsage([row({}), rawCreate('{"mode":"standalone","protection":{"accountId":1}}')]);
  assert.equal(find(standalone, A).creations, 0);
  assert.equal(summarizeWalletUsage(standalone).complete, true);
  const sinProt = classifyWalletUsage([row({}), rawCreate('{"protection":{"enabled":false}}')]);
  assert.equal(summarizeWalletUsage(sinProt).complete, true);
  const comp = classifyWalletUsage([row({}), rawCreate('{"protection":{"accountId":1}}', { ref_status: 'compensated' })]);
  assert.equal(find(comp, A).creations, 0);
  assert.equal(summarizeWalletUsage(comp).notices.length, 1);
  const compRota = classifyWalletUsage([row({}), rawCreate('not json', { ref_status: 'compensated' })]);
  assert.equal(summarizeWalletUsage(compRota).complete, true);
});

test('referencia con user_id NULL en cuenta existente es sin resolver, no de otro usuario', () => {
  const out = classifyWalletUsage([
    row({}),
    row({ kind: 'hedge', ref_id: 8, ref_user_id: null, ref_status: 'open', link: 'missing' }),
  ]);
  const sum = summarizeWalletUsage(out);
  assert.equal(sum.complete, false);
  assert.equal(sum.otherUserRefs.length, 0);
  const raw = classifyWalletUsage([row({}), rawOrch('{"accountId":1}', { ref_user_id: null })]);
  assert.equal(summarizeWalletUsage(raw).complete, false);
  assert.equal(summarizeWalletUsage(raw).otherUserRefs.length, 0);
});

test('cuenta con direccion invalida: el informe lista tambien sus bots', () => {
  const text = formatReport(classifyWalletUsage([
    row({ account_id: 3, address: '', alias: 'rota', kind: 'bot', ref_id: 77, ref_user_id: 1, ref_status: 'active', ref_name: 'EMA', asset: 'SOL' }),
  ]));
  assert.match(text, /DIRECCIÓN INVÁLIDA/);
  assert.match(text, /bot #77 "EMA"/);
});
