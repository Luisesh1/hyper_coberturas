const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const db = require('../../db');
const strategiesRepository = require('../../repositories/strategies.repository');
const versionsRepository = require('../../repositories/strategy-versions.repository');
const indicatorsRepository = require('../../repositories/strategy-indicators.repository');
const strategiesService = require('../strategies.service');
const strategyEngine = require('../strategy-engine.service');
const agentActivity = require('../../repositories/agent-activity.repository');
const { collectIndicators, findUsedSlugs, selectIndicators } = require('./collect-indicators');
const { describeSource } = require('./strategy-definition');
const { createDiffBudget, diffKeys, diffLines } = require('./version-diff');
const { ValidationError, NotFoundError } = require('../../errors/app-error');

const CONTENT_KEYS = ['scriptSource', 'params', 'indicators', 'contract'];
const MAX_CONTENT_BYTES = 1024 * 1024; // como el cuerpo de una petición
const MAX_INDICATORS = 100;
const MAX_PARAMS_DEPTH = 32;
const MAX_NOTE_LENGTH = 500;
const SLUG = /^[a-z0-9_-]{1,120}$/; // los que produce indicators.service.js

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** JSON con las claves ordenadas en todos los niveles. Las listas conservan su orden. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (!isObject(value)) return JSON.stringify(value) ?? 'null';
  const fields = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${fields.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

const bySlug = (a, b) => (a.slug < b.slug ? -1 : 1);

/** sha256 del contenido. Ni el orden de las claves ni el de los indicadores cuenta. */
function hashContent(content) {
  const indicators = [...(content.indicators || [])].sort(bySlug);
  return createHash('sha256').update(canonicalJson({ ...content, indicators })).digest('hex');
}

/** Postgres rechaza \0 y cambiaría medio emoji por otro carácter: no se guardaría lo validado. */
function assertText(text, label) {
  if (text.includes('\0') || !text.isWellFormed()) throw new ValidationError(`${label} contiene caracteres no válidos`);
}

/** Parámetros tal y como los recibirá el script: los del motor también pasan por JSON. */
function normalizeParams(params, label) {
  if (!isObject(params)) throw new ValidationError(`${label} debe ser un objeto JSON`);
  (function check(value, depth) {
    if (typeof value === 'string') assertText(value, label);
    if (value === null || typeof value !== 'object') return;
    if (depth > MAX_PARAMS_DEPTH) throw new ValidationError(`${label} tiene más de ${MAX_PARAMS_DEPTH} niveles anidados`);
    for (const key of Object.keys(value)) {
      assertText(key, label);
      check(value[key], depth + 1);
    }
  }(params, 1));
  return JSON.parse(JSON.stringify(params));
}

async function listIndicators(userId) {
  return (await indicatorsRepository.listByUser(userId)).map(strategiesService.mapIndicatorRow);
}

/**
 * Lo que ejecutaría hoy un bot con esta estrategia y esos parámetros: el mismo
 * reparto que bot.service.js (los de la estrategia y, encima, los propios).
 */
async function buildContent(userId, strategy, paramOverrides = {}) {
  return (await analyzeDraft(userId, strategy, paramOverrides)).content;
}

/** `used`: los slugs que usa el código, o null si no está claro. Se analiza una vez por guardado. */
async function analyzeDraft(userId, strategy, paramOverrides) {
  const params = {
    ...normalizeParams(strategy.defaultParams ?? {}, 'defaultParams'),
    ...normalizeParams(paramOverrides ?? {}, 'paramOverrides'),
  };
  const used = await findUsedSlugs(strategy.scriptSource);
  const indicators = selectIndicators(used, await listIndicators(userId));
  const { contract } = await describeSource(strategy.scriptSource, indicators);
  return { used, content: { scriptSource: strategy.scriptSource, params, indicators, contract } };
}

function normalizeScript(value, label) {
  // Sin espacios alrededor, como al guardar una estrategia o un indicador.
  const script = typeof value === 'string' ? value.trim() : '';
  if (!script) throw new ValidationError(`${label} es requerido`);
  assertText(script, label);
  return script;
}

function normalizeIndicators(list) {
  if (!Array.isArray(list) || list.length > MAX_INDICATORS) {
    throw new ValidationError(`content.indicators debe ser una lista de ${MAX_INDICATORS} indicadores como máximo`);
  }
  const indicators = list.map((item) => {
    if (!isObject(item) || Object.keys(item).some((key) => !['slug', 'scriptSource'].includes(key))) {
      throw new ValidationError('Cada indicador de content debe tener solo slug y scriptSource');
    }
    if (typeof item.slug !== 'string' || !SLUG.test(item.slug)) throw new ValidationError('content tiene un indicador con un slug no válido');
    return { slug: item.slug, scriptSource: normalizeScript(item.scriptSource, `El código del indicador ${item.slug}`) };
  }).sort(bySlug);
  const repeated = indicators.find((item, i) => item.slug === indicators[i + 1]?.slug);
  if (repeated) throw new ValidationError(`content repite el indicador ${repeated.slug}`);
  return indicators;
}

/**
 * Contenido que envía quien llama. Sin `indicators`, se copian los suyos que use
 * el código. Con ellos no hace falta analizarlo aún: `used` queda sin definir.
 */
async function analyzeInput(userId, content, paramOverrides) {
  if (!isObject(content)) throw new ValidationError('content debe ser un objeto JSON');
  const unknown = Object.keys(content).find((key) => !CONTENT_KEYS.includes(key));
  if (unknown !== undefined) throw new ValidationError(`content tiene un campo desconocido: ${unknown.slice(0, 50)}`);

  const scriptSource = normalizeScript(content.scriptSource, 'content.scriptSource');
  const params = {
    ...normalizeParams(content.params ?? {}, 'content.params'),
    ...normalizeParams(paramOverrides ?? {}, 'paramOverrides'),
  };
  let used;
  let indicators;
  if (content.indicators == null) {
    used = await findUsedSlugs(scriptSource);
    indicators = selectIndicators(used, await listIndicators(userId));
  } else {
    indicators = normalizeIndicators(content.indicators);
  }
  const { contract } = await describeSource(scriptSource, indicators);
  if (content.contract != null && content.contract !== contract) {
    throw new ValidationError(`El código es del contrato ${contract}, no del que dice content.contract`);
  }
  const normalized = { scriptSource, params, indicators, contract };
  if (Buffer.byteLength(JSON.stringify(normalized)) > MAX_CONTENT_BYTES) {
    throw new ValidationError('El contenido de la versión supera el máximo de 1 MB');
  }
  return { used, content: normalized };
}

function normalizeNote(note) {
  if (note == null) return null;
  if (typeof note !== 'string' || note.length > MAX_NOTE_LENGTH) {
    throw new ValidationError(`changeNote debe ser un texto de ${MAX_NOTE_LENGTH} caracteres como máximo`);
  }
  assertText(note, 'changeNote');
  return note.trim() || null;
}

async function resolveParent(userId, strategyId, parentVersionId) {
  if (parentVersionId == null) return null;
  const id = strategiesService.parseId(parentVersionId);
  const parent = id && await versionsRepository.getById(userId, id);
  // Mismo mensaje si es de otro usuario: no se revela que existe.
  if (parent?.strategyId !== strategyId) throw new ValidationError('parentVersionId no es una versión de esta estrategia');
  return id;
}

/** Una versión no se puede corregir: se rechaza si le falta un indicador que el código usa o podría usar. */
async function assertIndicators(userId, content, used) {
  const available = new Set(content.indicators.map(({ slug }) => slug));
  const missingFrom = (slugs) => slugs.filter((slug) => !available.has(slug)).join(', ').slice(0, 300);
  if (used) {
    const missing = missingFrom(used);
    if (missing) throw new ValidationError(`El código usa indicadores que no existen: ${missing}`);
    return;
  }
  const missing = missingFrom((await listIndicators(userId)).map(({ slug }) => slug));
  if (missing) {
    throw new ValidationError(`No se puede saber qué indicadores usa el código: content.indicators debe incluirlos todos. Faltan: ${missing}`);
  }
}

/** Lo ejecuta en el proceso aislado, con los parámetros e indicadores que quedarán fijados. */
async function validateContent(userId, strategy, content) {
  const draft = { ...strategy, scriptSource: content.scriptSource, defaultParams: content.params };
  const { context, contract, customIndicators } = await strategiesService.buildValidationContext(userId, draft, { indicators: content.indicators });
  await strategyEngine.validateStrategy({ source: content.scriptSource, context, contract, customIndicators });
}

/**
 * Congela un contenido. Si la estrategia ya tiene una versión igual, devuelve
 * esa, sin volver a validarla ni cambiar su nota ni su padre. Un contenido nuevo
 * se valida siempre, también el borrador: sus indicadores pueden haber cambiado
 * desde que se guardó. `grantId`: la guarda un agente.
 */
async function saveVersion(userId, strategyId, options) {
  const { content: input, paramOverrides, parentVersionId: parentInput, changeNote: noteInput, grantId } = options || {};
  const strategy = await strategiesService.getStrategy(userId, strategyId);
  const changeNote = normalizeNote(noteInput);
  const parentVersionId = await resolveParent(userId, strategy.id, parentInput);
  const { content, used } = input == null
    ? await analyzeDraft(userId, strategy, paramOverrides)
    : await analyzeInput(userId, input, paramOverrides);
  const contentHash = hashContent(content);

  const existing = await versionsRepository.findByHash(db, strategy.id, contentHash);
  if (existing) return existing;
  const usedIndicators = used === undefined ? await findUsedSlugs(content.scriptSource) : used;
  await assertIndicators(userId, content, usedIndicators);
  await validateContent(userId, strategy, content);
  const author = input == null ? { draft: true } : {};
  return freeze(userId, strategy, { ...content, contentHash, usedIndicators, parentVersionId, changeNote, grantId }, author);
}

/**
 * `version.grantId`: la guarda un agente, que debe seguir conectado. Sin él, el código
 * lo pudo escribir una aplicación: el borrador de una estrategia que creó (`author.draft`)
 * o la versión de la que se deriva (`author.versionId`). Entonces la versión es de esa
 * aplicación, siga o no conectada, para que nadie la lleve a una cuenta como propia.
 */
function freeze(userId, strategy, version, author = {}) {
  return db.transaction(async (client) => {
    if (version.grantId) await agentActivity.lockLiveGrant(client, version.grantId);
    // Desde aquí la estrategia está bloqueada: otro guardado o un archivado esperan.
    const number = await versionsRepository.nextNumber(client, strategy.id);
    const usable = await strategiesRepository.assertUsable(client, userId, strategy.id);
    const saved = await versionsRepository.findByHash(client, strategy.id, version.contentHash);
    if (saved) return saved;
    let grantId = version.grantId ?? null;
    if (!grantId && author.draft) grantId = usable.created_by_grant_id ?? null;
    if (!grantId && author.versionId) grantId = await versionsRepository.getAuthorGrant(client, strategy.id, author.versionId);
    return versionsRepository.create(client, {
      ...version, grantId, strategyId: strategy.id, number, createdByUserId: userId,
    });
  });
}

/** El mismo código e indicadores de una versión con otros parámetros, sin mirar el borrador. */
async function deriveVersion(userId, versionId, params) {
  const base = await getVersion(userId, versionId);
  const strategy = await strategiesService.getStrategy(userId, base.strategyId);
  const content = {
    scriptSource: base.scriptSource, params: normalizeParams(params, 'params'), indicators: base.indicators, contract: base.contract,
  };
  const contentHash = hashContent(content);
  const existing = await versionsRepository.findByHash(db, strategy.id, contentHash);
  if (existing) return existing;
  await validateContent(userId, strategy, content);
  const usedIndicators = await versionsRepository.getUsedIndicators(base.id);
  return freeze(userId, strategy, { ...content, contentHash, usedIndicators, parentVersionId: base.id, changeNote: null }, { versionId: base.id });
}

async function getVersion(userId, versionId) {
  const id = strategiesService.parseId(versionId);
  const version = id && await versionsRepository.getById(userId, id);
  if (!version) throw new NotFoundError('Versión no encontrada');
  return version;
}

/** Resumen de cada versión, sin su contenido (getVersion). También las de una estrategia archivada. */
async function listVersions(userId, strategyId) {
  const id = strategiesService.parseId(strategyId);
  if (!id || !await strategiesRepository.getById(userId, id)) throw new NotFoundError('Estrategia no encontrada');
  return versionsRepository.listByStrategy(userId, id);
}

/** Qué cambia de la versión `aId` a la `bId`. Cada lista va vacía si esa parte es igual. */
async function diffVersions(userId, aId, bId) {
  const [a, b] = await Promise.all([getVersion(userId, aId), getVersion(userId, bId)]);
  const budget = createDiffBudget();
  const params = (version) => new Map(Object.entries(version.params));
  const scripts = (version) => new Map(version.indicators.map((item) => [item.slug, item.scriptSource]));
  return {
    source: diffLines(a.scriptSource, b.scriptSource, budget),
    params: diffKeys(params(a), params(b), isDeepStrictEqual),
    indicators: diffKeys(scripts(a), scripts(b), (x, y) => x === y)
      .map(({ key, type, before, after }) => ({ slug: key, type, source: diffLines(before, after, budget) })),
  };
}

module.exports = {
  buildContent,
  canonicalJson,
  collectIndicators,
  deriveVersion,
  diffVersions,
  getVersion,
  hashContent,
  listVersions,
  normalizeParams,
  saveVersion,
};
