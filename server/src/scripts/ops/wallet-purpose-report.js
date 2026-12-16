/**
 * Informe de SOLO LECTURA: wallets de Hyperliquid usadas a la vez por
 * coberturas y por bots ("cuentas mixtas").
 *
 *   node src/scripts/ops/wallet-purpose-report.js
 *
 * No modifica nada: abre una transaccion READ ONLY con timeouts, lanza una
 * unica consulta y la revierte. No importa db/index.js (que carga logger,
 * config y migrador) ni ningun servicio: solo `pg` y el modulo puro de reglas.
 * No selecciona claves cifradas, tokens ni emails; los usuarios salen por id.
 *
 * Codigo de salida: 0 si el informe se genero; 1 si fallo (el motivo va a stderr).
 */
require('dotenv').config();

const { Client } = require('pg');
const { WALLET_USAGE_SQL, classifyWalletUsage } = require('../../services/wallet-purpose/usage');

const STATEMENT_TIMEOUT_MS = 15_000;

function shortAddress(address) {
  if (!address) return '(sin direccion)';
  const a = String(address);
  return a.length <= 14 ? a : `${a.slice(0, 6)}…${a.slice(-4)}`;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

function describeUse(w) {
  return [
    `coberturas abiertas o pendientes: ${w.hedges}`,
    `protecciones activas: ${w.protections}`,
    `orquestadores no archivados: ${w.orchestrators}`,
    `bots: ${w.bots} (${w.activeBots} activos)`,
  ].join('; ');
}

function formatReport(wallets) {
  const lines = [];
  const resolved = wallets.filter((w) => !w.unresolved);
  const unresolved = wallets.find((w) => w.unresolved);
  const mixed = resolved.filter((w) => w.mixed);
  const hedgeOnly = resolved.filter((w) => w.purpose === 'hedge' && !w.mixed);
  const botsOnly = resolved.filter((w) => w.purpose === 'bots');
  const unused = resolved.filter((w) => w.purpose === null);

  lines.push('INFORME DE CUENTAS MIXTAS (solo lectura; no se ha cambiado nada)');
  lines.push('Una cuenta es mixta si la usan a la vez coberturas (o su protección u orquestador) y bots.');
  lines.push('Se agrupa por dirección de wallet, sumando todos los usuarios.');
  lines.push('');

  if (mixed.length === 0) {
    lines.push('No hay cuentas mixtas: ningún bot se pausaría.');
  } else {
    lines.push(`CUENTAS MIXTAS (${mixed.length})`);
    for (const w of mixed) {
      lines.push('');
      lines.push(`- Wallet ${shortAddress(w.address)}  usuarios: ${w.userIds.join(', ')}`);
      lines.push(`  Alias: ${w.accounts.map((a) => `"${a.alias}" (cuenta #${a.id}, usuario ${a.userId})`).join(', ')}`);
      lines.push(`  Uso: ${describeUse(w)}`);
      if (w.botsToPause.length === 0) {
        lines.push('  Bots que se pausarían: ninguno (todos sus bots ya están parados).');
      } else {
        lines.push('  Bots que se pausarían (están activos y operan en esta wallet):');
        for (const b of w.botsToPause) {
          lines.push(`    * bot #${b.id} "${b.name ?? '?'}" activo ${b.asset ?? '?'} en ${shortAddress(w.address)} (usuario ${b.userId})`);
        }
      }
    }
  }

  lines.push('');
  lines.push(`Solo coberturas: ${hedgeOnly.length}. Solo bots: ${botsOnly.length}. Sin uso: ${unused.length}.`);
  for (const w of botsOnly) {
    lines.push(`  bots ${shortAddress(w.address)} (usuarios ${w.userIds.join(', ')}): ${describeUse(w)}`);
  }

  if (unresolved) {
    lines.push('');
    lines.push(`REFERENCIAS SIN CUENTA RESOLUBLE (${unresolved.items.length}): usan una cuenta que no existe o no tienen ninguna.`);
    lines.push('Revisar a mano: no se puede saber de qué wallet son.');
    for (const it of unresolved.items) {
      const ref = it.accountRef == null ? 'sin cuenta' : `cuenta #${it.accountRef} inexistente`;
      lines.push(`  - ${it.kind} #${it.id} "${it.name ?? '?'}" ${it.asset ?? ''} estado ${it.status} (usuario ${it.userId}): ${ref}`);
    }
  }

  const pauses = mixed.reduce((n, w) => n + w.botsToPause.length, 0);
  lines.push('');
  lines.push(
    `RESUMEN: ${plural(resolved.length, 'wallet', 'wallets')}; ${plural(mixed.length, 'cuenta mixta', 'cuentas mixtas')}; `
    + `${plural(pauses, 'bot se pausaría', 'bots se pausarían')}; `
    + `${plural(unresolved ? unresolved.items.length : 0, 'referencia sin resolver', 'referencias sin resolver')}.`
  );
  return `${lines.join('\n')}\n`;
}

function buildClientConfig(env = process.env) {
  return {
    ...(env.DATABASE_URL
      ? { connectionString: env.DATABASE_URL }
      : {
          host: env.PGHOST || 'localhost',
          port: Number(env.PGPORT || 5432),
          user: env.PGUSER,
          password: env.PGPASSWORD,
          database: env.PGDATABASE,
        }),
    connectionTimeoutMillis: 5_000,
    application_name: 'wallet-purpose-report',
    ...(env.NODE_ENV === 'production' && env.DB_SSL !== 'false'
      && { ssl: { rejectUnauthorized: env.DB_SSL_REJECT_UNAUTHORIZED !== 'false' } }),
  };
}

async function fetchUsageRows(client) {
  await client.query('BEGIN TRANSACTION READ ONLY');
  try {
    await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    await client.query('SET LOCAL lock_timeout = 2000');
    await client.query('SET LOCAL idle_in_transaction_session_timeout = 30000');
    const { rows } = await client.query(WALLET_USAGE_SQL);
    return rows;
  } finally {
    await client.query('ROLLBACK').catch(() => {});
  }
}

async function main() {
  const client = new Client(buildClientConfig());
  try {
    await client.connect();
    const rows = await fetchUsageRows(client);
    process.stdout.write(formatReport(classifyWalletUsage(rows)));
  } finally {
    await client.end().catch(() => {});
  }
}

if (require.main === module) {
  main().then(
    () => { process.exitCode = 0; },
    (err) => {
      console.error(`ERROR: no se pudo generar el informe (no se ha modificado nada): ${err.message}`);
      process.exitCode = 1;
    }
  );
}

module.exports = { formatReport, shortAddress, buildClientConfig };
