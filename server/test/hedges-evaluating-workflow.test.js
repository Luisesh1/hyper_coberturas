/**
 * Paso "Coberturas evaluadas hace poco" de options-diagnostics.yml: se ejecuta su
 * texto real, con ssh y docker sustituidos por la shell y el node locales, contra
 * un Postgres desechable (TEST_DATABASE_URL) con todas las migraciones.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const skip = !DATABASE_URL && 'TEST_DATABASE_URL no definido';
const WORKFLOW = fs.readFileSync(path.resolve(__dirname, '../../.github/workflows/options-diagnostics.yml'), 'utf8');
const MIN = 60_000;

function stepText() {
  const lines = WORKFLOW.split('\n');
  const start = lines.findIndex((l) => l.includes('- name: Coberturas evaluadas hace poco'));
  assert.ok(start >= 0, 'falta el paso');
  const run = lines.findIndex((l, i) => i > start && /^\s+run: \|\s*$/.test(l));
  const indent = lines[run + 1].match(/^\s*/)[0].length;
  const body = [];
  for (let i = run + 1; i < lines.length; i += 1) {
    if (lines[i].trim() !== '' && lines[i].match(/^\s*/)[0].length < indent) break;
    body.push(lines[i].slice(indent));
  }
  return body.join('\n');
}

/** Como GitHub: `bash -e`. Asincrono para no bloquear el pool de la prueba. */
async function runStep({ env = {}, ssh = 'for last; do :; done; exec bash -c "$last"' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hedges-'));
  const write = (name, body) => fs.writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  write('ssh', ssh);
  write('docker', `case "$*" in
  "compose -f docker-compose.prod.yml exec -T server node -") exec "${process.execPath}" -;;
esac
exit 9`);
  try {
    return await new Promise((resolve) => {
      const child = spawn('bash', ['-e', '-c', stepText()], {
        env: {
          PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, SERVER_USER: 'u', SERVER_HOST: 'h',
          DEPLOY_PATH: path.resolve(__dirname, '..'), DATABASE_URL: 'postgres://nadie:secreto@127.0.0.1:1/nada', ...env,
        },
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });
      child.on('close', (code) => resolve({ code, out }));
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const FIXTURES = `
INSERT INTO users(id,username,password_hash,name,created_at,updated_at) VALUES (1,'u1','x','U1',1,1);
INSERT INTO hyperliquid_accounts(id,user_id,alias,address,private_key_encrypted,created_at,updated_at)
  VALUES (1,1,'a1','0x1111111111111111111111111111111111111111','S',1,1);`;

async function setup(t) {
  const { createSchema } = require('./helpers/pg-schema');
  const pool = await createSchema(t, DATABASE_URL);
  await pool.query(FIXTURES);
  const { rows } = await pool.query('SELECT current_schema() AS s');
  const env = { DATABASE_URL, PGOPTIONS: `-c search_path=${rows[0].s}` };
  const now = Date.now();
  let nextId = 0;
  return {
    pool,
    async expect(status) {
      const r = await runStep({ env });
      const ok = status === 'pass' || status === 'none';
      assert.equal(r.code, ok ? 0 : 1, r.out);
      assert.equal(r.out.split('\n')[0], `hedges_evaluating=${status}`);
      if (ok) assert.equal(r.out, `hedges_evaluating=${status}\n`);
      else assert.match(r.out, /\n::error::[^\d]*DEPLOYMENT\.md[^\d]*\d+\.\d+\.\d+[^\d]*$/);
    },
    /** Minutos desde que se creo y desde su ultima decision. `updated_at` siempre es de ahora mismo. */
    async protection({ status = 'active', mode = 'delta_neutral', createdAgo = 10_000, decidedAgo = null }) {
      nextId += 1;
      await pool.query(`INSERT INTO protected_uniswap_pools
        (id,user_id,hyperliquid_account_id,network,version,wallet_address,position_identifier,token0_symbol,token1_symbol,
         range_lower_price,range_upper_price,inferred_asset,hedge_size,hedge_notional_usd,configured_hedge_notional_usd,
         leverage,margin_mode,protection_mode,status,pool_snapshot_json,created_at,updated_at)
        VALUES ($1::int,1,1,'n','v3','0x',$1::int::text,'A','B',1,2,'ETH',1,1,1,1,'isolated',$2,$3,'{}',$4,$5)`,
      [nextId, mode, status, now - createdAgo * MIN, now]);
      if (decidedAgo !== null) {
        await pool.query('INSERT INTO protection_decision_log (protected_pool_id, decision, created_at) VALUES ($1,$2,$3),($1,$2,$4)',
          [nextId, 'hold', now - decidedAgo * MIN, now - (decidedAgo + 5000) * MIN]);
      }
      return nextId;
    },
    async orchestrator({ status = 'active', phase = 'lp_active', position = '1', createdAgo = 10_000, evaluatedAgo = null, eligibleIn = null, openedAgo = null }) {
      nextId += 1;
      await pool.query(`INSERT INTO lp_orchestrators
        (id,user_id,hyperliquid_account_id,name,network,version,wallet_address,token0_address,token1_address,token0_symbol,token1_symbol,
         inferred_asset,status,phase,active_position_identifier,initial_total_usd,strategy_config_json,accounting_json,
         last_evaluation_at,next_eligible_attempt_at,created_at,updated_at)
        VALUES ($1,1,1,'o','n','v3','0x','0x','0x','A','B','ETH',$2,$3,$4,1,'{}','{}',$5,$6,$7,$8)`,
      [nextId, status, phase, position, evaluatedAgo === null ? null : now - evaluatedAgo * MIN,
        eligibleIn === null ? null : now + eligibleIn * MIN, now - createdAgo * MIN, now]);
      if (openedAgo !== null) {
        await pool.query(`WITH s AS (INSERT INTO lp_orchestrator_segments (orchestrator_id,seq,opened_at,created_at,updated_at)
            VALUES ($1,1,$2,$2,$2) RETURNING id)
          UPDATE lp_orchestrators SET active_segment_id = (SELECT id FROM s) WHERE id = $1`, [nextId, now - openedAgo * MIN]);
      }
      return nextId;
    },
    clear: () => pool.query('DELETE FROM lp_orchestrators; DELETE FROM protected_uniswap_pools'),
  };
}

test('sin protecciones ni orquestadores que evaluar: none, sin fallar', { skip }, async (t) => {
  const s = await setup(t);
  await s.expect('none');
  // Nada de esto lo evalua el bucle: inactiva, estatica, parado, sin LP.
  await s.protection({ status: 'inactive', decidedAgo: 900 });
  await s.protection({ mode: 'static' });
  await s.orchestrator({ status: 'stopped', evaluatedAgo: 900 });
  await s.orchestrator({ phase: 'idle', position: null, evaluatedAgo: 900 });
  await s.expect('none');
});

test('protecciones: evaluada hace poco pasa; sin evaluar mas de 30 min falla aunque updated_at sea reciente', { skip }, async (t) => {
  const s = await setup(t);
  await s.protection({ decidedAgo: 25 });
  await s.protection({ createdAgo: 5 }); // recien creada, aun sin decisiones
  await s.expect('pass');
  await s.protection({ decidedAgo: 35 });
  await s.expect('stale'); // basta una
  await s.clear();
  await s.protection({}); // activa hace dias y nunca evaluada
  await s.expect('stale');
});

test('orquestadores: los 60 min cubren cierre, espera tras fallo y LP recien enlazado', { skip }, async (t) => {
  const s = await setup(t);
  await s.orchestrator({ evaluatedAgo: 55 });
  await s.orchestrator({ phase: 'failed', evaluatedAgo: 90, eligibleIn: 10 }); // espera de 1 h en curso
  await s.orchestrator({ phase: 'failed', evaluatedAgo: 75, eligibleIn: -5 });  // recien vencida
  await s.orchestrator({ evaluatedAgo: 900, openedAgo: 5 });                   // LP nuevo tras dias sin LP
  await s.orchestrator({ createdAgo: 5 });
  await s.protection({ decidedAgo: 1 });
  await s.expect('pass');
  await s.orchestrator({ evaluatedAgo: 65 });
  await s.expect('stale');
});

test('es de solo lectura: la sesion rechaza escrituras y no llama a nada externo', () => {
  const text = stepText();
  assert.match(text, /BEGIN TRANSACTION READ ONLY/);
  assert.match(text, /statement_timeout = '5s'/);
  assert.doesNotMatch(text, /\b(INSERT|UPDATE|DELETE|fetch|http|axios|require\((?!'pg'\)))/);
});

test('si la base, la consulta, el contenedor o ssh fallan: unavailable, en rojo y sin detalles', { skip }, async (t) => {
  const { createSchema } = require('./helpers/pg-schema');
  const pool = await createSchema(t, DATABASE_URL, { migrate: false });
  const { rows } = await pool.query('SELECT current_schema() AS s');
  const cases = {
    'base caida': {},
    'sin tablas': { env: { DATABASE_URL, PGOPTIONS: `-c search_path=${rows[0].s}` } },
    'contenedor parado': { ssh: 'cat >/dev/null; echo "service 10.1.2.3 is not running" >&2; exit 1' },
    'ssh mudo': { ssh: 'cat >/dev/null; exit 0' },
    'salida rara': { ssh: "cat >/dev/null; echo 'hedges_evaluating=pass id 7'" },
    'pass pero con error': { ssh: "cat >/dev/null; echo 'hedges_evaluating=pass'; exit 255" },
    'sin configuracion': { env: { DEPLOY_PATH: '' } },
  };
  for (const [name, options] of Object.entries(cases)) {
    const r = await runStep(options);
    assert.equal(r.code, 1, `${name}: ${r.out}`);
    assert.match(r.out, /^hedges_evaluating=unavailable\n::error::/, name);
    assert.doesNotMatch(r.out, /secreto|nadie|10\.1|127\.0|id 7/, name);
  }
});

test('el paso corre aunque la auditoria de opciones falle, con host SSH verificado', () => {
  const step = WORKFLOW.slice(WORKFLOW.indexOf('- name: Coberturas evaluadas hace poco'));
  assert.match(step.slice(0, step.indexOf('run: |')), /if: \$\{\{ !cancelled\(\) \}\}/);
  assert.match(stepText(), /StrictHostKeyChecking=yes/);
});
