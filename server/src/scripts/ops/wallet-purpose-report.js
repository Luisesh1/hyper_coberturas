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
const { loadWalletUsage, summarizeWalletUsage } = require('../../services/wallet-purpose/usage');

const STATEMENT_TIMEOUT_MS = 15_000;

function shortAddress(address) {
  if (!address) return '(sin direccion)';
  const a = String(address);
  return a.length <= 14 ? a : `${a.slice(0, 6)}…${a.slice(-4)}`;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

const KIND_LABEL = {
  hedge: 'cobertura',
  protection: 'protección',
  orchestrator: 'orquestador',
  creation: 'creación de LP en curso',
  bot: 'bot',
};

// Marcas de elementos que pueden no estar vivos. No cambian la clasificacion.
function liveMark(it) {
  if (it.kind === 'hedge' && it.status === 'error') return '  [en error: puede no estar viva]';
  if (it.kind === 'orchestrator' && it.status === 'stopped') return '  [parado: puede no estar vivo]';
  return '';
}

function describeItem(it) {
  const name = it.name ? ` "${it.name}"` : '';
  return `${KIND_LABEL[it.kind] || it.kind} #${it.id}${name}, activo ${it.asset ?? '?'}, estado ${it.status} (usuario ${it.userId ?? '?'})${liveMark(it)}`;
}

function describeUse(w) {
  const creations = w.creations ? `; creaciones de LP en curso: ${w.creations}` : '';
  return [
    `coberturas no cerradas: ${w.hedges}`,
    `protecciones activas: ${w.protections}`,
    `orquestadores no archivados: ${w.orchestrators}`,
  ].join('; ') + `${creations}; bots: ${w.bots} (${w.activeBots} activos)`;
}

function formatReport(wallets) {
  const lines = [];
  const summary = summarizeWalletUsage(wallets);
  const resolved = wallets.filter((w) => w.group === 'wallet');
  const invalid = wallets.find((w) => w.group === 'invalid_address');
  const mixed = summary.mixed;
  const hedgeOnly = resolved.filter((w) => w.purpose === 'hedge' && !w.mixed);
  const botsOnly = resolved.filter((w) => w.purpose === 'bots');
  const unused = resolved.filter((w) => w.purpose === null);
  const pending = summary.unresolvedHedgeRefs.length;

  lines.push('INFORME DE CUENTAS MIXTAS (solo lectura; no se ha cambiado nada)');
  lines.push('Una cuenta es mixta si la usan a la vez coberturas (o su protección, orquestador o creación de LP en curso) y bots.');
  lines.push('Se agrupa por dirección de wallet, sumando todos los usuarios. Solo cuenta lo que cada usuario puede operar con sus propias cuentas.');
  lines.push('');
  if (pending > 0) {
    lines.push(`*** RESULTADO INCOMPLETO: ${plural(pending, 'referencia de cobertura no se pudo asignar', 'referencias de cobertura no se pudieron asignar')} a una wallet. ***`);
    lines.push('*** Aunque abajo no salgan cuentas mixtas, podría haberlas: no hay que migrar hasta resolver esto. ***');
    lines.push('');
  }

  if (mixed.length === 0) {
    lines.push(pending > 0
      ? 'Cuentas mixtas encontradas: ninguna (pero el resultado es incompleto, ver arriba).'
      : 'No hay cuentas mixtas: ningún bot se pausaría.');
  } else {
    lines.push(`CUENTAS MIXTAS (${mixed.length})`);
    for (const w of mixed) {
      lines.push('');
      lines.push(`- Wallet ${shortAddress(w.address)}  usuarios: ${w.userIds.join(', ')}`);
      lines.push(`  Alias: ${w.accounts.map((a) => `"${a.alias}" (cuenta #${a.id}, usuario ${a.userId})`).join(', ')}`);
      lines.push(`  Uso: ${describeUse(w)}`);
      lines.push('  Lo que la hace mixta:');
      for (const it of w.items.filter((i) => i.kind !== 'bot')) lines.push(`    - ${describeItem(it)}`);
      for (const it of w.items.filter((i) => i.kind === 'bot')) lines.push(`    - ${describeItem(it)}`);
      if (w.botsToPause.length === 0) {
        lines.push('  Bots que se pausarían: ninguno (ninguno está activo; esto NO significa que no tengan posición abierta).');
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
    lines.push(`  bots ${shortAddress(w.address)} (usuarios: ${w.userIds.join(', ')}): ${describeUse(w)}`);
  }

  if (pending > 0) {
    lines.push('');
    lines.push(`REFERENCIAS DE COBERTURA SIN WALLET RESOLUBLE (${pending}): la cuenta no existe, no está indicada o su dirección no es válida.`);
    for (const it of summary.unresolvedHedgeRefs) {
      const why = it.reason === 'invalid_address' ? 'cuenta con dirección inválida'
        : it.accountRef == null ? 'sin cuenta'
          : it.userId == null ? `apunta a la cuenta #${it.accountRef}, pero no tiene usuario propio: no se sabe de quién es`
            : `cuenta #${it.accountRef} inexistente`;
      lines.push(`  - ${describeItem(it)}: ${why}`);
    }
    lines.push('  Candidatos a revisar (wallets y bots activos del mismo usuario; podrían ser la cuenta real):');
    for (const c of summary.candidates) {
      lines.push(`    usuario ${c.userId ?? 'desconocido'}: wallets ${c.wallets.map(shortAddress).join(', ') || 'ninguna'}`);
      for (const b of c.activeBots) {
        lines.push(`      bot activo #${b.id} "${b.name ?? '?'}" ${b.asset ?? '?'} en ${shortAddress(b.address)}`);
      }
    }
  }

  if (invalid && invalid.accounts.length > 0) {
    lines.push('');
    lines.push(`CUENTAS CON DIRECCIÓN INVÁLIDA (${invalid.accounts.length}): vacía o mal formada; no se pueden agrupar.`);
    for (const a of invalid.accounts) lines.push(`  - cuenta #${a.id} "${a.alias}" (usuario ${a.userId})`);
    if (invalid.items.length > 0) {
      lines.push('  Lo que usa esas cuentas (no se puede saber con qué otras cuentas comparten wallet):');
      for (const it of invalid.items) lines.push(`    - ${describeItem(it)}`);
    }
  }

  const crossUser = summary.otherUserRefs;
  if (crossUser.length > 0) {
    lines.push('');
    lines.push(`REFERENCIAS A LA CUENTA DE OTRO USUARIO (${crossUser.length}): no pueden operar ahí y no se tienen en cuenta.`);
    for (const it of crossUser) {
      lines.push(`  - ${describeItem(it)}: apunta a la cuenta #${it.accountRef}, que es del usuario ${it.ownerUserId}`);
    }
  }

  if (summary.notices.length > 0) {
    lines.push('');
    lines.push(`AVISOS (${summary.notices.length}): no cuentan como uso, pero conviene mirarlos.`);
    for (const it of summary.notices) {
      if (it.kind === 'config_notice') {
        lines.push(`  - orquestador #${it.id} "${it.name ?? '?'}" (usuario ${it.userId}): su configuración de protección está rota o sin cuenta válida; se cuenta con la cuenta de su columna #${it.accountRef}`);
        continue;
      }
      const what = it.status === 'compensated'
        ? 'compensada: puede haber un LP vivo sin orquestador que se reintente'
        : 'pendiente de conciliación manual';
      lines.push(`  - operación #${it.id} (usuario ${it.userId}), cuenta ${it.accountRef ?? 'sin indicar'}: ${what}`);
    }
  }

  lines.push('');
  lines.push('LÍMITES DE ESTE INFORME');
  lines.push('  - Solo ve la base de datos de la app. Posiciones u órdenes que existan únicamente en Hyperliquid no se ven aquí.');
  lines.push('  - Pausar un bot no cierra su posición abierta: nadie la gestiona después. "Ninguno activo" tampoco quiere decir que no haya posición.');

  const pauses = mixed.reduce((n, w) => n + w.botsToPause.length, 0);
  lines.push('');
  lines.push(
    `RESUMEN${pending > 0 ? ' (INCOMPLETO)' : ''}: ${plural(resolved.length, 'wallet', 'wallets')}; ${plural(mixed.length, 'cuenta mixta', 'cuentas mixtas')}; `
    + `${plural(pauses, 'bot se pausaría', 'bots se pausarían')}; `
    + `${plural(pending, 'referencia de cobertura sin resolver', 'referencias de cobertura sin resolver')}`
    + `${pending > 0 ? ' (no migrar hasta revisarlas)' : ''}.`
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
    return await loadWalletUsage(client);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
  }
}

async function main() {
  const client = new Client(buildClientConfig());
  // Sin este handler, una conexion perdida a media consulta es un evento
  // 'error' sin escuchar y tumba el proceso con un volcado en vez del mensaje.
  client.on('error', () => {});
  try {
    await client.connect();
    process.stdout.write(formatReport(await fetchUsageRows(client)));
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

module.exports = { formatReport, shortAddress, buildClientConfig, fetchUsageRows };
