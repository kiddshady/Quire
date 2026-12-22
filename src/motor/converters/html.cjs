'use strict';
/**
 * Converter HTML genérico (.htm/.html que NO son quiz de Moodle).
 * En Shapeshifter esto directamente fallaba; acá cualquier HTML sale como
 * documento estructurado por headings.
 */

const path = require('path');
const cheerio = require('cheerio');
const { makeDocument, makeSection, makeTable } = require('../document.cjs');
const { decodeText } = require('../encoding.cjs');

/* Lo que corta el renglón. Lo demás (span, b, a…) es texto corrido. */
const BLOQUES = new Set(['address', 'article', 'aside', 'blockquote', 'body', 'center', 'dd', 'details', 'dialog', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'header', 'hr', 'legend', 'li', 'main', 'ol', 'p', 'pre', 'section', 'summary', 'ul']);
const SELECTOR = [...BLOQUES, 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table'].join(',');

const collapse = (t) => (t || '').replace(/\s+/g, ' ').trim();

module.exports = {
  name: 'html',
  extensions: ['.htm', '.html'],
  description: 'HTML genérico → documento estructurado por encabezados',

  async extract(data, filename) {
    const $ = cheerio.load(decodeText(data));
    $('script, style, noscript, nav, iframe, template, svg, select, textarea, button').remove();

    let title = collapse($('title').first().text()) || collapse($('h1').first().text());
    if (!title) title = path.basename(filename, path.extname(filename));

    const rootSection = makeSection({ title: '', level: 1 });
    const sections = [];
    let current = rootSection;

    /* Se recorre el árbol y cada texto sale UNA vez. Antes se buscaban p, li,
       pre y compañía por todo el documento: lo escrito en un div, un h5 o un dl
       no salía nunca, y un <li><p>…</p></li> salía dos veces. */
    let renglon = '';
    let vineta = '';
    const cortar = () => {
      const text = collapse(renglon);
      renglon = '';
      if (!text) return;
      current.paragraphs.push(vineta + text);
      vineta = '';
    };
    const tabla = ($el) => {
      const headers = [];
      const rows = [];
      // Las filas de una tabla anidada ya van en el texto de su celda.
      const filas = $el.find('tr').filter((_, tr) => $(tr).closest('table').is($el));
      filas.each((i, tr) => {
        const $celdas = $(tr).children('th, td');
        const celdas = $celdas.map((_, c) => collapse($(c).text())).get();
        if (!celdas.length) return;
        if (i === 0 && !$celdas.filter('td').length) headers.push(...celdas);
        else rows.push(celdas);
      });
      if (headers.length || rows.length) current.tables.push(makeTable({ headers, rows }));
    };
    const recorrer = (nodo) => {
      for (const el of nodo.childNodes || []) {
        if (el.type === 'text') { renglon += el.data; continue; }
        if (el.type !== 'tag') continue;
        const $el = $(el);
        const tag = el.tagName.toLowerCase();
        if (/^h[1-6]$/.test(tag)) {
          cortar();
          const title = collapse($el.text());
          if (!title) continue;
          current = makeSection({ title, level: Number(tag[1]) });
          sections.push(current);
        } else if (tag === 'table') {
          cortar();
          tabla($el);
        } else if (tag === 'br') {
          renglon += ' ';
        } else if (BLOQUES.has(tag)) {
          cortar();
          if (tag === 'li') vineta = '• ';
          recorrer(el);
          cortar();
          if (tag === 'li') vineta = '';
        } else if ($el.find(SELECTOR).length) {
          recorrer(el);   // un <a> o un <span> que envuelve bloques
        } else {
          renglon += $el.text();
        }
      }
    };
    recorrer($('body').get(0) || $.root().get(0));
    cortar();

    const finalSections = [];
    if (rootSection.paragraphs.length || rootSection.tables.length) finalSections.push(rootSection);
    finalSections.push(...sections.filter((s) => s.title || s.paragraphs.length || s.tables.length));

    // Una página sin texto no es una conversión que salió bien.
    if (!finalSections.length) throw new Error('No tiene texto para convertir.');

    return makeDocument({
      title,
      sections: finalSections,
      metadata: { source: filename, engine: 'html (cheerio)' },
    });
  },
};
