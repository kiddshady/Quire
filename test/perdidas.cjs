'use strict';

/* ═══════════════════════════════════════════════════════════════════════════
   Lo que no se puede perder callado.

   Levanta la app de verdad (main.cjs), como cerrar.cjs, y rompe el disco a
   propósito: en el lugar del archivo de tinta pone una CARPETA con ese nombre,
   que Windows no deja ni escribir, ni leer como archivo, ni borrar.

   1. Cerrar la pestaña con tinta que no se pudo guardar pregunta antes.
   2. «Borrar toda la tinta» que falla no borra lo que se ve.
   3. Cerrar la app también pregunta, y cancelar deja la ventana viva.
   4. Un PDF anotado que se movió de carpeta ofrece traer sus anotaciones.
   5. Exportar: un rango mal escrito se dice, y cerrar en el medio pregunta.
   6. Un archivo ya convertido se puede volver a convertir.
   7. Después de mover el Grosor, los atajos del lector siguen andando.
   ═══════════════════════════════════════════════════════════════════════════ */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const RAIZ = path.join(__dirname, '..');
const COBAYO = path.join(RAIZ, 'renderer', 'vendor', 'cobayo.pdf');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'quire-perdidas-'));
process.env.QUIRE_DATA = path.join(TMP, 'datos');
fs.mkdirSync(process.env.QUIRE_DATA, { recursive: true });
if (!process.argv.includes('--dev')) process.argv.push('--dev');
process.env.QUIRE_FUERA = '1';

const { hasta, esperar } = require('./_comun.cjs');
const { app, BrowserWindow, ipcMain } = require('electron');
require(path.join(RAIZ, 'main.cjs'));

let pass = 0; let fail = 0; let dejarSalir = false;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`  FALLA ${n} ${x}`); } };
app.on('before-quit', (e) => { if (!dejarSalir) e.preventDefault(); });
const abandono = setTimeout(() => { console.log('  FALLA no terminó en 80 s'); fail++; terminar(); }, 80000);

function terminar() {
  clearTimeout(abandono);
  console.log(`\n═══ ${pass} ok · ${fail} fallas ═══`);
  dejarSalir = true;
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ya no está */ }
  app.exit(fail ? 1 : 0);
}

(async () => {
  await app.whenReady();
  const win = await hasta(() => BrowserWindow.getAllWindows()[0], 10000, 'la ventana no apareció');
  if (win.webContents.isLoading()) await new Promise((r) => win.webContents.once('did-finish-load', r));
  await esperar(1800);

  const js = (c) => win.webContents.executeJavaScript(c, true);
  const titulo = () => js(`document.querySelector('.ox-modal__anim:not([data-state="closing"]) .ox-modal__title')?.textContent || ''`);
  const boton = (n) => js(`[...document.querySelectorAll('.ox-modal__foot button')].find((b) => b.textContent.trim() === ${JSON.stringify(n)}).click(); 0`);
  const cartel = async (t) => { await hasta(async () => (await titulo()) === t, 4000, `no apareció «${t}» (hay «${await titulo()}»)`); };
  const sinCartel = () => hasta(async () => !(await titulo()), 3000, 'el cartel no se fue');
  const pestanas = () => js(`import('./js/estado.js').then((e) => e.S.pestanas.length)`);

  const antes = path.join(TMP, 'descargas'); const despues = path.join(TMP, 'materia');
  fs.mkdirSync(antes); fs.mkdirSync(despues);
  const pdf = path.join(antes, 'apunte.pdf');
  fs.copyFileSync(COBAYO, pdf);

  const abrir = (ruta) => js(`(async () => {
    window.__est = await import('./js/estado.js');
    await window.__est.abrir(await window.onyx.docs.leer(${JSON.stringify(ruta)}));
    return window.__est.S.tinta.id;
  })()`);
  const trazo = () => js(`window.__est.S.tinta.agregar(1, { herramienta: 'pluma', color: '#111111', ancho: 2, opacidad: 1, puntos: [[40, 40, .5], [120, 90, .5]] }); 0`);
  const cuenta = () => js('window.__est.S.tinta?.cuenta ?? -1');

  console.log('\n1. Cerrar la pestaña');
  const id = await abrir(pdf);
  const archivo = path.join(process.env.QUIRE_DATA, 'tinta', `${id}.json`);
  fs.mkdirSync(archivo, { recursive: true });
  await trazo();
  js(`window.__est.cerrarPestana(window.__est.S.pestana.id); 0`);
  await cartel('La tinta no se pudo guardar');
  ok('pregunta antes de tirar lo anotado', true);
  await boton('Cancelar');
  await sinCartel();
  ok('cancelar la deja abierta con sus trazos', await pestanas() === 1 && await cuenta() === 1, `${await pestanas()} · ${await cuenta()}`);

  console.log('\n2. Borrar toda la tinta');
  const tiro = await js(`window.__est.S.tinta.borrarTodo().then(() => false, () => true)`);
  ok('si el disco no la borra, avisa y no toca lo que se ve', tiro && await cuenta() === 1, `${tiro} · ${await cuenta()}`);

  console.log('\n3. Cerrar la app');
  win.close();
  await cartel('La tinta no se pudo guardar');
  await esperar(3300);
  ok('espera la respuesta más allá de los 3 s del reloj', !win.isDestroyed() && await titulo() === 'La tinta no se pudo guardar');
  await boton('Cancelar');
  await sinCartel();
  ok('cancelar deja la ventana viva', !win.isDestroyed() && await cuenta() === 1);

  console.log('\n4. El PDF se mudó de carpeta');
  fs.rmdirSync(archivo);
  await js(`window.__est.cerrarPestana(window.__est.S.pestana.id)`);
  ok('con el disco sano cierra sin preguntar y guarda', await pestanas() === 0 && fs.statSync(archivo).isFile());
  const copia = path.join(despues, 'copia.pdf');
  fs.copyFileSync(pdf, copia);
  await abrir(copia);
  await esperar(500);
  ok('una copia no hereda la tinta del original', !(await js(`document.body.textContent.includes('ya tenía anotaciones')`)));
  await js(`window.__est.cerrarPestana(window.__est.S.pestana.id)`);
  const mudado = path.join(despues, 'apunte.pdf');
  fs.renameSync(pdf, mudado);
  const id2 = await abrir(mudado);
  await hasta(() => js(`document.body.textContent.includes('ya tenía anotaciones')`), 3000, 'no ofreció traer la tinta');
  ok('se abre limpio y ofrece traerla', await cuenta() === 0);
  await js(`[...document.querySelectorAll('.ox-toast button')].find((b) => b.textContent.trim() === 'Traerlas').click(); 0`);
  await hasta(async () => await cuenta() === 1, 3000, 'no llegó la tinta');
  await hasta(() => !fs.existsSync(archivo), 3000, 'quedó la copia vieja');
  ok('llega, queda guardada en su lugar nuevo y no queda duplicada', fs.existsSync(path.join(process.env.QUIRE_DATA, 'tinta', `${id2}.json`)));

  console.log('\n5. Exportar');
  const salida = path.join(TMP, 'salida'); fs.mkdirSync(salida);
  ipcMain.removeHandler('docs:elegir-carpeta');
  ipcMain.handle('docs:elegir-carpeta', async () => ({ ok: true, data: salida }));
  await js(`import('./js/router.js').then((m) => { m.default.go('herramientas'); }); 0`);
  await esperar(600);
  await js(`document.querySelector('[data-value="exportar"], [data-seccion="exportar"]').click(); 0`);
  await hasta(() => js(`!!document.getElementById('qr-exp-rango')`), 3000, 'no abrió Exportar');
  const rango = async (v) => {
    await js(`(() => { const i = document.getElementById('qr-exp-rango'); i.value = ${JSON.stringify(v)}; for (const t of ['input', 'change']) i.dispatchEvent(new Event(t, { bubbles: true })); })()`);
    await esperar(400);
    return js(`({ apagado: document.getElementById('qr-exp-hacer').disabled, aviso: document.getElementById('qr-exp-hint').textContent })`);
  };
  const mal = await rango('1-1 2-2');
  ok('«1-1 2-2», sin la coma, no exporta y lo dice', mal.apagado && /no es un rango/.test(mal.aviso), JSON.stringify(mal));
  const bien = await rango('1, 1-');
  ok('un rango bien escrito sigue andando', !bien.apagado && !/no es un rango/.test(bien.aviso), JSON.stringify(bien));
  // Una escritura lenta, para poder cerrar en el medio.
  let soltar; const traba = new Promise((r) => { soltar = r; });
  ipcMain.removeHandler('docs:escribir');
  ipcMain.handle('docs:escribir', async (_e, c, n) => { await traba; return { ok: true, data: path.join(c, n) }; });
  await js(`document.getElementById('qr-exp-hacer').click(); 0`);
  await esperar(900);
  js(`window.__est.cerrarPestana(window.__est.S.pestana.id); 0`);
  await cartel('¿Cerrar sin terminar?');
  ok('cerrar la pestaña mientras exporta pregunta', true);
  await boton('Cancelar');
  await sinCartel();
  soltar();
  await esperar(900);
  ok('y cancelar deja que termine', await pestanas() === 1);

  console.log('\n6. Convertir de nuevo');
  const txt = path.join(TMP, 'nota.txt');
  fs.writeFileSync(txt, 'una nota de prueba');
  await js(`(async () => { window.__conv = await import('./js/views/convertir.js'); await window.__conv.encolar([${JSON.stringify(txt)}]); (await import('./js/router.js')).default.go('convertir'); })()`);
  await esperar(700);
  // Sin abrir el PDF al terminar: cambiaría de vista en medio de la prueba.
  await js(`(() => { const b = document.querySelector('[data-ajuste="abrirAlTerminar"]'); if (b.classList.contains('is-on')) b.click(); })()`);
  await js(`document.getElementById('cv-convertir').click(); 0`);
  await hasta(() => js(`!!document.querySelector('#cv-lista [data-repone]')`), 8000, 'no terminó de convertir');
  ok('convertido, el botón se apaga', await js(`document.getElementById('cv-convertir').disabled`));
  await js(`document.querySelector('#cv-lista [data-repone]').click(); 0`);
  await esperar(400);
  ok('«Convertir de nuevo» lo devuelve a la cola', !(await js(`document.getElementById('cv-convertir').disabled`)));
  await js(`document.getElementById('cv-convertir').click(); 0`);
  await hasta(() => js(`!!document.querySelector('#cv-lista [data-repone]')`), 8000, 'no terminó la segunda');
  ok('soltarlo otra vez también', await js(`window.__conv.encolar([${JSON.stringify(txt)}])`) === 1 && await js('window.__conv.pendientes()') === 1);

  // Un lote de dos: el primero termina y se devuelve a la cola mientras corre el segundo.
  const txt2 = path.join(TMP, 'nota-2.txt');
  fs.writeFileSync(txt2, 'otra nota');
  await js(`window.__conv.encolar([${JSON.stringify(txt2)}]).then(() => 0)`);
  await esperar(400);
  let soltarLote; const lote = new Promise((r) => { soltarLote = r; });
  const listo = { ok: true, outputs: [], error: null, meta: null };
  ipcMain.removeHandler('conv:convertir');
  ipcMain.handle('conv:convertir', async (e) => {
    e.sender.send('conv:progreso', { type: 'file-done', index: 0, ...listo });
    await lote;
    return { ok: true, data: { results: [listo, listo], outDirs: [TMP] } };
  });
  await js(`document.getElementById('cv-convertir').click(); 0`);
  await hasta(() => js(`!!document.querySelector('#cv-lista [data-repone]')`), 4000, 'no terminó el primero del lote');
  await js(`document.querySelector('#cv-lista [data-repone]').click(); 0`);
  await esperar(200);
  soltarLote();
  await esperar(600);
  ok('devuelto a la cola en medio de un lote, ahí se queda', await js('window.__conv.pendientes()') === 1, String(await js('window.__conv.pendientes()')));

  console.log('\n7. Los atajos después de mover el Grosor');
  await js(`import('./js/router.js').then((m) => m.default.go('lector')); 0`);
  await esperar(900);
  await js(`document.getElementById('qr-tinta-toggle').click(); 0`);
  await esperar(500);
  const deshizo = await js(`(async () => {
    const s = document.getElementById('qr-tinta-ancho');
    s.focus();
    window.__est.S.tinta.agregar(1, { herramienta: 'pluma', color: '#111111', ancho: 2, opacidad: 1, puntos: [[60, 60, .5], [90, 90, .5]] });
    const antes = window.__est.S.tinta.cuenta;
    s.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 300));
    return { antes, despues: window.__est.S.tinta.cuenta };
  })()`);
  ok('Ctrl+Z deshace con el foco en el control', deshizo.despues === deshizo.antes - 1, JSON.stringify(deshizo));

  const cerrada = new Promise((r) => win.once('closed', r));
  win.close();
  await cerrada;
  ok('y al final la app cierra', true);
  terminar();
})().catch((err) => { console.log(`  FALLA excepción: ${err?.stack || err}`); fail++; terminar(); });
