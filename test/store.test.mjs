/* ═══════════════════════════════════════════════════════════════════════════
   Escritura atómica bajo concurrencia.

   Existe porque en una app real dos guardados del mismo archivo se solaparon y
   el segundo murió con ENOENT: el `.tmp` tenía nombre fijo y el primero en
   renombrar se lo llevaba. La escritura perdida no dio ningún error visible —
   solo un registro que quedó congelado a mitad. Un test secuencial nunca lo
   habría encontrado, por eso acá se dispara todo a la vez.
   ═══════════════════════════════════════════════════════════════════════════ */

import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);

let pass = 0; let fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`  FALLA ${n} ${x}`); } };

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'onyx-store-'));
process.env.QUIRE_DATA = DIR;
const store = require('../src/store.cjs');

console.log('\n1. Escrituras simultáneas del mismo archivo');
const file = path.join(DIR, 'concurrente.json');

// 40 escrituras a la vez: el escenario que rompía antes.
const resultados = await Promise.allSettled(
  Array.from({ length: 40 }, (_, i) => store.writeJSON(file, { n: i })),
);
const fallidas = resultados.filter((r) => r.status === 'rejected');
ok('ninguna escritura falla', fallidas.length === 0,
  fallidas.slice(0, 2).map((f) => f.reason?.message).join(' · '));

ok('el archivo final es JSON válido y completo', (() => {
  try { return typeof JSON.parse(fs.readFileSync(file, 'utf8')).n === 'number'; } catch { return false; }
})());

ok('gana la última en encolarse', JSON.parse(fs.readFileSync(file, 'utf8')).n === 39);

const sobrantes = fs.readdirSync(DIR).filter((f) => f.includes('.tmp'));
ok('no quedan temporales tirados', sobrantes.length === 0, sobrantes.join(', '));

console.log('\n2. Bloqueo transitorio del destino (lo que pasa en Windows)');
const lockFile = path.join(DIR, 'bloqueado.json');
await store.writeJSON(lockFile, { v: 0 });
// Mantener el archivo abierto un rato simula el EPERM del rename en Windows.
const fh = fs.openSync(lockFile, 'r+');
const escritura = store.writeJSON(lockFile, { v: 99 });
setTimeout(() => fs.closeSync(fh), 120);
let sobrevivio = true;
try { await escritura; } catch (err) { sobrevivio = false; console.log('    →', err.message); }
ok('la escritura sobrevive al bloqueo', sobrevivio);
ok('y el valor nuevo quedó', JSON.parse(fs.readFileSync(lockFile, 'utf8')).v === 99);

console.log('\n2b. Bloqueo de lectura: tomado no es lo mismo que vacío');
{
  const fsp = fs.promises;
  const leer = fsp.readFile;
  const tomado = (veces) => { let n = 0; fsp.readFile = (...a) => (n++ < veces
    ? Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' })) : leer.apply(fsp, a)); };
  tomado(2);
  ok('si se suelta, la lectura sale bien', (await store.readJSON(lockFile, null).catch((e) => e.code))?.v === 99);
  tomado(99);
  ok('si no se suelta, tira: no contesta que no hay nada', await store.readJSON(lockFile, null).then(() => false, (e) => e.code === 'EBUSY'));
  fsp.readFile = leer;
}

console.log('\n3. Un JSON corrupto no borra los datos');
const roto = path.join(DIR, 'roto.json');
fs.writeFileSync(roto, '{ esto no es json');
const leido = await store.readJSON(roto, { fallback: true });
ok('devuelve el fallback', leido?.fallback === true);
ok('y aparta el archivo ilegible en vez de perderlo',
  fs.readdirSync(DIR).some((f) => f.startsWith('roto.json.corrupto-')),
  fs.readdirSync(DIR).join(', '));

console.log('\n4. Ajustes');
const base = await store.loadSettings();
ok('el primer arranque escribe los defaults', base.schema === store.SCHEMA && fs.existsSync(store.SETTINGS_FILE));
const parche = await store.saveSettings({ papelDefecto: 'A5' });
ok('guardar un parche no pisa el resto', parche.papelDefecto === 'A5' && parche.duplexAsistido === store.DEFAULT_SETTINGS.duplexAsistido);
// Una clave nueva del código tiene que aparecer en un archivo viejo.
await store.writeJSON(store.SETTINGS_FILE, { schema: store.SCHEMA, papelDefecto: 'A5' });
const completado = await store.loadSettings();
ok('las claves nuevas se completan solas', 'duplexAsistido' in completado && completado.papelDefecto === 'A5');

/* main-09: dos parches con claves distintas, disparados a la vez. Antes los
   dos leían el mismo archivo viejo y el segundo pisaba al primero: pasaba con
   dos switches seguidos, o al elegir impresora justo cuando la sesión se
   anotaba sola. */
const [primero, segundo] = await Promise.all([
  store.saveSettings({ impresora: 'HP LaserJet' }),
  store.saveSettings({ mostrarNoImprimible: false }),
]);
const juntos = JSON.parse(fs.readFileSync(store.SETTINGS_FILE, 'utf8'));
ok('dos guardados a la vez no se pisan',
  juntos.impresora === 'HP LaserJet' && juntos.mostrarNoImprimible === false, JSON.stringify(juntos));
ok('y el segundo devuelve los dos cambios (el renderer se queda con eso)',
  segundo.impresora === 'HP LaserJet' && segundo.mostrarNoImprimible === false && primero.impresora === 'HP LaserJet');
const muchos = await Promise.all(Array.from({ length: 12 }, (_, i) => store.saveSettings({ [`prueba${i}`]: i })));
const final = JSON.parse(fs.readFileSync(store.SETTINGS_FILE, 'utf8'));
ok('doce a la vez quedan los doce', muchos.length === 12 && Array.from({ length: 12 }, (_, i) => final[`prueba${i}`] === i).every(Boolean),
  Object.keys(final).filter((k) => k.startsWith('prueba')).join(','));
ok('un parche que falla no traba a los que siguen', await (async () => {
  const roto = await store.saveSettings({ ciclo: (() => { const o = {}; o.o = o; return o; })() }).then(() => false, () => true);
  const despues = await store.saveSettings({ papelDefecto: 'A4' });
  return roto && despues.papelDefecto === 'A4';
})());

console.log('\n5. Colección');
const col = store.collection('tinta');
const id = await col.nextId('n');
ok('el primer id es n-0001', id === 'n-0001', id);
await Promise.all([
  col.save({ id, name: 'uno' }),
  col.save({ id: 'n-0002', name: 'dos' }),
  col.save({ id: 'n-0003', name: 'tres' }),
]);
const lista = await col.list();
ok('lista los tres', lista.length === 3, String(lista.length));
ok('se pueden releer', (await col.get('n-0002'))?.name === 'dos');
ok('el id siguiente sigue la cuenta', (await col.nextId('n')) === 'n-0004');
await col.remove('n-0002');
ok('borrar saca de la lista', (await col.list()).length === 2);

console.log('\n6. Un id no puede escapar de la carpeta de datos');
for (const malo of ['../fuera', 'a/b', '..\\..\\x', '', 'con espacio', '.oculto']) {
  let tiro = false;
  try { store.assertId(malo); } catch { tiro = true; }
  ok(`rechaza ${JSON.stringify(malo)}`, tiro);
}

console.log('\n11. Borrar: lo que no se pudo borrar se dice');
{
  const fsp = fs.promises; const real = fsp.unlink;
  const col = store.collection('borrables');
  await col.save({ id: 'uno' });
  let veces = 0;
  fsp.unlink = async (p) => { if (veces++ < 2) throw Object.assign(new Error('tomado'), { code: 'EBUSY' }); return real(p); };
  await col.remove('uno');
  ok('tomado un instante: reintenta y lo borra', (await col.get('uno')) === null && veces === 3, String(veces));
  await col.save({ id: 'dos' });
  fsp.unlink = async () => { throw Object.assign(new Error('tomado'), { code: 'EPERM' }); };
  ok('si no se suelta, el error sube y el ítem sigue', await col.remove('dos').then(() => false, (e) => e.code === 'EPERM') && (await col.get('dos'))?.id === 'dos');
  fsp.unlink = real;
  ok('borrar lo que no existe no es un error', await col.remove('nunca-estuvo').then(() => true, () => false));
  const g = col.save({ id: 'tres' }); const b = col.remove('tres'); await Promise.all([g, b]);
  ok('un guardado que venía de antes no revive lo borrado', (await col.get('tres')) === null);
}

fs.rmSync(DIR, { recursive: true, force: true });
console.log(`\n═══ ${pass} ok · ${fail} fallas ═══`);
process.exit(fail ? 1 : 0);
