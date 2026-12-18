/**
 * Si un texto, o los textos de un objeto, tienen algo que parece una clave: no se
 * guarda en el navegador. Es una ayuda, no una garantía: no lo reconoce todo.
 */
const NAMES = [
  '(?:private|secret|api|access|auth|signing|encryption|wallet|client)[\\s_-]?(?:key|token|secret)',
  'secret', 'mnemonic', 'seed[\\s_-]?(?:phrase|words?)?', 'passw(?:or)?d', 'pass[\\s_-]?(?:phrase|code)', 'pwd', 'token', 'jwt', 'authorization', 'credentials?',
  'clave', 'contrasena', 'llave', 'frase[\\s_-]?(?:semilla|secreta)', 'semilla', 'secreto', 'credencial(?:es)?',
].join('|');
const GAP = '\\s{0,40}';
const QUOTE = '\\\\?["\'`]';
// nombre, cierre de una cadena o de un corchete, «=» o «:», quizá «algo ||», y un texto que no esté vacío.
const NAMED = new RegExp(`(${NAMES})(?:_?\\d+)?(?:${QUOTE})?${GAP}\\]?${GAP}[:=]${GAP}(?:[\\w.]{1,60}${GAP}(?:\\|\\||\\?\\?)${GAP})?\\(?${GAP}${QUOTE}([^"'\`\\\\]+)`, 'gi');
const SHAPES = [
  /(?:^|[^0-9a-z])(?:0x)?[0-9a-f]{64}(?![0-9a-z])/i,
  /\bbearer\s+[\w.~+/=-]{6,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY/,
];
// «token = 'BTC'» es una moneda.
const isTicker = (name, value) => /^token$/i.test(name) && /^k?[A-Z0-9]{1,10}(?:[/-][A-Z]{3,5})?$/.test(value);

const PHRASE_LENGTHS = new Set([12, 15, 18, 21, 24]);
// Palabras de 3 a 8 letras que salen en comentarios y listas, y en ninguna frase de recuperación en inglés.
const ORDINARY = new Set('the and for are not its from los las del con por para que una uno sin sma ema rsi macd atr vwap adx low cuando cada'.split(' '));
function hasSeedPhrase(text) {
  return text.replace(/["'`]\s*,\s*["'`]/g, ' ').split(/[^a-zA-Z\s]+/).some((piece) => {
    const words = piece.trim().split(/\s+/);
    return PHRASE_LENGTHS.has(words.length) && words.every((word) => /^[a-z]{3,8}$/.test(word) && !ORDINARY.has(word));
  });
}

function textLooksSecret(raw) {
  const text = raw.normalize('NFD').replace(/\p{M}/gu, '');
  return SHAPES.some((shape) => shape.test(text))
    || [...text.matchAll(NAMED)].some(([, name, value]) => value.trim() && !isTicker(name, value))
    || hasSeedPhrase(text);
}

export function looksSecret(value) {
  if (typeof value === 'string') return textLooksSecret(value);
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return textLooksSecret(value.map((item) => `"${item}"`).join(','));
  return Object.entries(value).some(([key, item]) => looksSecret(item) || (typeof item === 'string' && !Array.isArray(value) && textLooksSecret(`"${key}": "${item.slice(0, 200)}"`)));
}
