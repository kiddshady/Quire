'use strict';
/**
 * Limpieza heurística de texto extraído (port de cleaners/text.py de Shapeshifter).
 * Opera sobre los párrafos del Document, in place sobre una copia superficial.
 */

const LINE_END_OK = /[.!?:;)\]"'»…]$/;
const STARTS_LOWER = /^[a-záéíóúüñ0-9(]/;

/** "pa-\nlabra" → "palabra" */
function dehyphenate(text) {
  return text.replace(/([a-záéíóúüñA-ZÁÉÍÓÚÜÑ])-\s*\n\s*([a-záéíóúüñ])/g, '$1$2');
}

/** Une líneas que evidentemente continúan la oración anterior. */
function joinLines(text) {
  const lines = text.split('\n');
  const out = [];
  for (const line of lines) {
    const cur = line.trimEnd();
    if (out.length) {
      const prev = out[out.length - 1];
      if (prev && cur && !LINE_END_OK.test(prev.trimEnd()) && STARTS_LOWER.test(cur.trimStart())) {
        out[out.length - 1] = prev.trimEnd() + ' ' + cur.trimStart();
        continue;
      }
    }
    out.push(cur);
  }
  return out.join('\n');
}

/** Colapsa espacios horizontales múltiples y >2 saltos seguidos. */
function normalizeSpaces(text) {
  return text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n');
}

/** Quita indentación al inicio de cada línea. */
function dedent(text) {
  return text.split('\n').map((l) => l.trimStart()).join('\n');
}

/**
 * Detecta y elimina líneas repetidas entre páginas (headers/footers de PDF).
 * Una línea que aparece IGUAL en ≥3 páginas y en ≥30% del total se considera
 * mobiliario de página, no contenido. Si lo que cambia son los números
 * («Página 3 de 40», «12»), tiene que ser el número de página de verdad: el
 * que avanza de a uno con las hojas. Con igualar todos los números alcanzaba
 * para que las filas de una tabla de valores («12 34», «56 78») parecieran la
 * misma línea repetida, y se borraban enteras.
 *
 * El tope de largo existe para no confundir un párrafo con un footer, pero
 * tiene que dar lugar a los avisos de copyright completos: el del Goodman &
 * Gilman ("©2023 McGraw Hill. All Rights Reserved. Terms of Use • Privacy
 * Policy • Notice • Accessibility") mide 96 chars y con el tope viejo de 70 se
 * colaba en las 2983 páginas. Ninguna línea de contenido real se repite en un
 * tercio del libro, así que el filtro de frecuencia ya alcanza.
 * @param {string[][]} pages  líneas por página
 */
const MAX_FURNITURE_LEN = 200;

function removeRepeatedLines(pages) {
  /* Las claves de una línea: ella misma, y una por cada número que tenga, con
     lo que ese número le lleva a la hoja («#1+4|Página # de #»). Un número de
     página da la misma clave en todas; un dato de una tabla, no. */
  const claves = (line, i) => {
    const l = line.trim();
    if (!l || l.length > MAX_FURNITURE_LEN) return [];
    const numeros = l.match(/\d+/g) || [];
    const forma = l.replace(/\d+/g, '#');
    const out = numeros.map((n, k) => `#${k}+${Number(n) - i}|${forma}`);
    // Solo números iguales en varias hojas («0 0») son datos, no un pie.
    if (!numeros.length || /\p{L}/u.test(l)) out.push(`=${l}`);
    return out;
  };
  const counts = new Map();
  pages.forEach((page, i) => {
    for (const k of new Set(page.flatMap((l) => claves(l, i)))) counts.set(k, (counts.get(k) || 0) + 1);
  });
  const minPages = Math.max(3, Math.ceil(pages.length * 0.3));
  const furniture = new Set([...counts].filter(([, c]) => c >= minPages).map(([k]) => k));
  if (!furniture.size) return pages;
  return pages.map((page, i) => page.filter((l) => !claves(l, i).some((k) => furniture.has(k))));
}

/**
 * Aplica las opciones de limpieza a cada párrafo del Document.
 * @param {object} doc
 * @param {{dehyphenate?:boolean, joinLines?:boolean, normalizeSpaces?:boolean, dedent?:boolean}} opts
 */
function cleanDocument(doc, opts = {}) {
  const fns = [];
  if (opts.dehyphenate !== false) fns.push(dehyphenate);
  if (opts.dedent) fns.push(dedent);
  if (opts.joinLines !== false) fns.push(joinLines);
  if (opts.normalizeSpaces !== false) fns.push(normalizeSpaces);
  if (!fns.length) return doc;

  const cleanPara = (p) => fns.reduce((acc, fn) => fn(acc), p).trim();
  const walk = (section) => {
    section.paragraphs = section.paragraphs.map(cleanPara).filter(Boolean);
    section.subsections.forEach(walk);
  };
  doc.sections.forEach(walk);
  return doc;
}

module.exports = { dehyphenate, joinLines, normalizeSpaces, dedent, removeRepeatedLines, cleanDocument };
