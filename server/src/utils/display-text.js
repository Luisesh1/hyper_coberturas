const { cleanText } = require('./pg-text');

/**
 * Texto que se enseña a otra persona (nombres de aplicaciones, notas, motivos): sin
 * controles ni caracteres invisibles o de dirección, que permiten falsear lo que se
 * lee, y con dos acentos por letra como mucho: muchos juntos tapan lo que hay
 * alrededor. Conserva los saltos de línea si `lines`; si no, todo queda en una línea.
 */
function cleanDisplayText(value, { lines = false } = {}) {
  let text = cleanText(typeof value === 'string' ? value : '').replace(/\r\n?/g, '\n');
  text = lines ? text.replace(/[^\S\n]+/g, ' ') : text.replace(/\s+/g, ' ');
  return text
    .replace(lines ? /(?!\n)[\p{C}\p{Default_Ignorable_Code_Point}⠀]/gu : /[\p{C}\p{Default_Ignorable_Code_Point}⠀]/gu, '')
    .replace(/(\p{M}{2})\p{M}+/gu, '$1')
    .replace(/ +/g, ' ')
    .replace(/ *\n */g, '\n');
}

module.exports = { cleanDisplayText };
