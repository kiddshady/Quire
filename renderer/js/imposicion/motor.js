/* ═══════════════════════════════════════════════════════════════════════════
   QUIRE — motor de imposición
   Toma el plan ya resuelto por plan.js y escribe el PDF que va a salir por la
   impresora. Este archivo no decide NADA de geometría: si algo cae en el lugar
   equivocado, el error está en plan.js y ahí hay tests que lo agarran.

   El PDF que sale de acá es el único artefacto: el preview lo rasteriza con
   pdf.js y la impresora lo recibe tal cual. No hay dos caminos que puedan
   divergir.

   ── La trampa de la rotación ───────────────────────────────────────────────
   pdf-lib embebe el contenido del MediaBox y NO aplica el /Rotate de la
   página; pdf.js sí lo aplica. Una página escaneada con /Rotate 90 mide
   842×595 según pdf.js y 595×842 según pdf-lib, y si no se compensa sale
   acostada. Por eso acá se lee la rotación intrínseca y se suma a la que pidió
   el plan.

   Y `drawPage` rota alrededor del punto (x,y), no del centro: para que el
   resultado caiga en el rectángulo pedido hay que corregir el ancla según el
   ángulo. Está en anclar().
   ═══════════════════════════════════════════════════════════════════════════ */

import { PDFDocument, degrees, rgb } from '../../vendor/pdf-lib/pdf-lib.mjs';
import { calcularHojas, mm } from './plan.js';
import {
  aPNG, dpiDeclarado, giroDeOrientacion, medidaDePagina, orientacionExif, SE_EMBEBEN_CRUDOS,
} from '../imagenes.js';

/**
 * Dónde poner el ancla y qué medidas pasarle a drawPage para que el contenido
 * termine ocupando exactamente {x, y, ancho, alto} después de rotar θ.
 *
 * `ancho`/`alto` son las medidas YA rotadas (lo que se ve). `width`/`height`
 * son las de antes de rotar, que es lo que espera pdf-lib.
 */
function anclar({ x, y, ancho, alto }, theta) {
  switch (((theta % 360) + 360) % 360) {
    case 90:  return { x: x + ancho, y, width: alto, height: ancho };
    case 180: return { x: x + ancho, y: y + alto, width: ancho, height: alto };
    case 270: return { x, y: y + alto, width: alto, height: ancho };
    default:  return { x, y, width: ancho, height: alto };
  }
}

/* Gris medio para lo que es marca de taller y no contenido: bordes del N-up y
   marcas de corte. Suficiente para verse, discreto para no competir. */
const TINTA_MARCA = rgb(0.62, 0.62, 0.62);

/** Las cuatro esquinas de la ventana, en ángulo, para saber dónde cortar. */
function marcasDeCorte(hoja, largo = mm(6)) {
  const v = hoja.ventana;
  if (!v) return [];
  const lineas = [];
  const esquinas = [
    [v.x, v.y, 1, 1],                       // inferior izquierda
    [v.x + v.ancho, v.y, -1, 1],            // inferior derecha
    [v.x, v.y + v.alto, 1, -1],             // superior izquierda
    [v.x + v.ancho, v.y + v.alto, -1, -1],  // superior derecha
  ];
  for (const [cx, cy, dx, dy] of esquinas) {
    lineas.push({ start: { x: cx, y: cy }, end: { x: cx + dx * largo, y: cy } });
    lineas.push({ start: { x: cx, y: cy }, end: { x: cx, y: cy + dy * largo } });
  }
  return lineas;
}

/* ── Un PDF cifrado no pasa por acá ──────────────────────────────────────────
   pdf-lib no descifra. Con ignoreEncryption carga igual, pero copia los
   streams tal como están en el archivo, cifrados, a un documento que ya no
   dice cómo descifrarlos: lo que sale es una hoja en blanco o un PDF roto.
   Medido en octubre de 2026 (paquete 4A): un PDF con una línea de texto,
   cifrado con pypdf, copiado con copyPages, daba «Hola palabra secreta» en
   el original y "" en la copia. Pasa con la contraseña de apertura
   (Documento.conClave, que pdf.js pidió al abrir) y TAMBIÉN con la de
   propietario sola, la de las restricciones de imprimir o copiar: esa pdf.js
   la abre sin preguntar y nadie se entera hasta ver el papel vacío. El
   comentario de cargarOrigen decía que un PDF «de solo lectura» igual se
   podía imponer; con pdf-lib eso nunca anduvo.

   Lo decidió Fran: avisar y bloquear, no rasterizar. Las vistas miran
   conClave antes y apagan el botón con el porqué; esto es la red de abajo,
   para lo que ellas no pueden saber (un PDF de solo lectura, un archivo
   cifrado que entró a Combinar desde el disco): el trabajo falla con un
   mensaje que dice qué pasa, en vez de terminar en papel en blanco.
   pdf-lib lo sabe sin descifrar nada: isEncrypted es tener /Encrypt en el
   trailer, y lo conserva al volver a guardar (el aplanado de la tinta de un
   cifrado sale cifrado). */

/** El código de los errores de un PDF cifrado, para que la vista los distinga. */
export const CLAVE = 'quire-clave';

/* La frase del aviso, la misma en todas las vistas, en dos mitades para los
   carteles que la parten en título y texto: «Este PDF tiene contraseña» y
   «Quire lo puede leer, pero todavía no imprimirlo.». */
export const tituloClave = (nombre = '') => `${nombre ? `«${nombre}»` : 'Este PDF'} tiene contraseña`;
export const queFaltaClave = (accion) => `Quire lo puede leer, pero todavía no ${accion}.`;
export const textoClave = (accion, nombre = '') => `${tituloClave(nombre)}: ${queFaltaClave(accion)}`;

function exigirSinCifrar(doc, accion, nombre) {
  if (!doc.isEncrypted) return doc;
  const err = new Error(textoClave(accion, nombre));
  err.code = CLAVE;
  throw err;
}

/* El original parseado, por identidad de sus bytes (imprimir-13). Cada toque
   de una opción del preview volvía a hacer PDFDocument.load del documento
   entero, y en un PDF grande eso era casi todo el tiempo de la imposición.
   Se puede reusar porque embedPages no toca el origen: copia cada página al
   documento de salida (PDFObjectCopier) antes de embeberla. La clave son los
   bytes mismos: los del Documento, o la copia con la tinta aplanada, que
   imprimir.js cachea por versión.

   UNA sola entrada, y la vista de Imprimir la vacía al irse
   (limpiarCacheOrigen). Era un WeakMap por bytes, pero los bytes del
   Documento viven lo que la pestaña: cada documento que pasaba una vez por
   Imprimir se quedaba con su árbol de pdf-lib hasta cerrarla, y el parser
   copia el contenido de cada stream, así que un escaneo de 150 MB sumaba otros
   150 MB que no se soltaban. Justo lo que imprimir-27 y tinta-27 venían a
   cerrar (lo encontró la revisión del paquete 2C). Así se reusa entre toques
   de opciones y se suelta al salir. Una carga que falla no se queda. */
let origen = null;   // { bytes, promesa }

function cargarOrigen(bytes) {
  const clave = bytes && typeof bytes === 'object' ? bytes : null;
  if (clave && origen?.bytes === clave) return origen.promesa;
  const promesa = PDFDocument.load(
    bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
    /* ignoreEncryption para que un cifrado no tire el error en inglés de
       pdf-lib: se lo frena acá abajo con el nuestro (ver exigirSinCifrar). */
    { ignoreEncryption: true, updateMetadata: false }
  ).then((doc) => exigirSinCifrar(doc, 'imprimirlo'));
  if (clave) {
    const entrada = { bytes: clave, promesa };
    origen = entrada;
    promesa.catch(() => { if (origen === entrada) origen = null; });
  }
  return promesa;
}

/** Suelta el original parseado. La llama la vista de Imprimir al irse. */
export function limpiarCacheOrigen() {
  origen = null;
}

/**
 * Impone un PDF según el plan.
 *
 * @param {Uint8Array|ArrayBuffer} bytes  el PDF original, intacto
 * @param {object} plan
 * @param {Array} geometrias  las de pdf.js, con /Rotate ya aplicado
 * @param {{onProgreso?:(hecho:number,total:number)=>void, limiteHojas?:number, desde?:number}} opciones
 *   `limiteHojas` y `desde` (base 0) recortan una ventana de hojas para el
 *   preview; sin `limiteHojas` se impone todo.
 * @returns {Promise<{bytes:Uint8Array, calculo:object, generadas:number, desde:number, parcial:boolean}>}
 */
export async function imponer(bytes, plan, geometrias, { onProgreso, limiteHojas = 0, desde = 0 } = {}) {
  const calculo = calcularHojas(plan, geometrias);
  if (!calculo.hojas.length) throw new Error('El plan no deja ninguna página para imprimir');

  /* El preview pide solo una VENTANA de hojas: imponer 400 hojas en cada
     tecleo del campo de escala haría que la app se arrastre. El CÁLCULO sigue
     siendo completo —el resumen dice cuántas hojas van a salir de verdad— y
     las que se generan salen del mismo camino que las de la impresión. Lo que
     se ve sigue siendo lo que sale; solo se ve una parte.

     Era siempre el principio (las primeras 24) y la flecha se apagaba en la
     24: lo de más allá no se podía revisar antes de imprimir (imprimir-13).
     Con `desde`, la ventana va donde está mirando el preview. */
  const inicio = limiteHojas > 0 ? Math.max(0, Math.min(Math.floor(desde) || 0, calculo.hojas.length - 1)) : 0;
  const hojasAGenerar = limiteHojas > 0 ? calculo.hojas.slice(inicio, inicio + limiteHojas) : calculo.hojas;

  const origen = await cargarOrigen(bytes);
  const salida = await PDFDocument.create();

  /* Cada página del original se embebe UNA sola vez aunque aparezca en varias
     hojas (un póster la usa en todas sus baldosas). Sin esto, un póster 4×4
     mete dieciséis copias del mismo contenido en el archivo. */
  const usadas = [...new Set(hojasAGenerar.flatMap((h) => h.colocaciones.map((c) => c.pagina)))].sort((a, b) => a - b);
  const paginasOrigen = usadas.map((n) => origen.getPage(n - 1));
  const embebidas = await salida.embedPages(paginasOrigen, paginasOrigen.map(cajaVisible));

  const porNumero = new Map(usadas.map((n, i) => [n, embebidas[i]]));
  const rotacionIntrinseca = new Map(
    usadas.map((n, i) => [n, ((paginasOrigen[i].getRotation().angle % 360) + 360) % 360])
  );

  const { papel } = calculo;

  for (const [i, hoja] of hojasAGenerar.entries()) {
    const pagina = salida.addPage([papel.ancho, papel.alto]);

    for (const c of hoja.colocaciones) {
      const emb = porNumero.get(c.pagina);
      if (!emb) continue;

      const theta = (c.rotacion || 0) + (rotacionIntrinseca.get(c.pagina) || 0);
      pagina.drawPage(emb, anclar(c, theta));

      // El borde del N-up va alrededor de la página, no de la celda: marca
      // dónde termina el contenido, que es lo que uno quiere ver al recortar.
      if (c.borde) {
        pagina.drawRectangle({
          x: c.x, y: c.y, width: c.ancho, height: c.alto,
          borderColor: TINTA_MARCA, borderWidth: 0.5, opacity: 0,
        });
      }
    }

    if (hoja.marcas) {
      for (const l of marcasDeCorte(hoja)) {
        pagina.drawLine({ ...l, thickness: 0.4, color: TINTA_MARCA });
      }
    }

    onProgreso?.(i + 1, hojasAGenerar.length);
  }

  salida.setProducer('Quire');
  salida.setCreator('Quire');
  salida.setTitle(tituloDe(plan, calculo));
  salida.setCreationDate(new Date());

  return {
    bytes: await salida.save({ useObjectStreams: true }),
    calculo,
    generadas: hojasAGenerar.length,
    desde: inicio,
    parcial: hojasAGenerar.length < calculo.hojas.length,
  };
}

/**
 * El pedazo de la página que se ve: el CropBox recortado al MediaBox, igual que
 * lo mide pdf.js. pdf-lib embebe el MediaBox entero si no se le dice nada, y un
 * PDF de editorial o recortado en Acrobat salía aplastado, con los márgenes y
 * las marcas que nadie veía en el lector.
 */
function cajaVisible(pagina) {
  const m = pagina.getMediaBox();
  const c = pagina.getCropBox();
  const caja = {
    left: Math.max(m.x, c.x),
    bottom: Math.max(m.y, c.y),
    right: Math.min(m.x + m.width, c.x + c.width),
    top: Math.min(m.y + m.height, c.y + c.height),
  };
  // Un recorte que no pisa la hoja no recorta nada.
  if (caja.right <= caja.left || caja.top <= caja.bottom) return { left: m.x, bottom: m.y, right: m.x + m.width, top: m.y + m.height };
  return caja;
}

function tituloDe(plan, calculo) {
  const modo = {
    simple: 'Impresión', nup: 'Múltiple', poster: 'Póster', folleto: 'Folleto',
  }[plan.modo] || 'Impresión';
  return `${modo} · ${plan.papel.nombre} · ${calculo.hojas.length} hojas`;
}

/**
 * Parte un trabajo en las dos pasadas del dúplex manual.
 *
 * La P1102w no tiene unidad dúplex: imprime un lado, se recarga el fajo a mano,
 * y se imprime el otro. Manejarlo nosotros —en vez de dejárselo al driver—
 * permite mostrar cómo va el papel y, sobre todo, ordenar bien la segunda
 * pasada.
 *
 * El orden es lo que más se equivoca, y no depende de cómo se recarga sino de
 * dos hechos mecánicos que se combinan:
 *
 *   · la bandeja de salida apila BOCA ABAJO, así que la última hoja impresa
 *     queda ARRIBA de todo;
 *   · la bandeja de entrada toma de ARRIBA.
 *
 * O sea que la primera hoja de la segunda pasada es la ÚLTIMA de la primera. Si
 * los dorsos salieran en el mismo orden que los frentes, cada uno caería en la
 * hoja equivocada. Por eso el reverso va invertido.
 *
 * Ojo: esto es independiente del movimiento del fajo (ver diagramaVuelta en
 * views/imprimir.js). Girar la pila media vuelta en el plano no cambia qué hoja
 * está arriba; darla vuelta SÍ lo cambiaría, y por eso el instructivo insiste
 * con que no se da vuelta.
 *
 * ── Con un número IMPAR de caras ────────────────────────────────────────────
 * La última hoja de los frentes no tiene dorso, y es justo la que queda
 * arriba del fajo: la primera que entra en la segunda pasada. Sin nada que la
 * ocupe, se llevaba el dorso de la anterior y todo el fajo salía corrido una
 * hoja (partirDuplex(5) daba dorsos [3, 1]: la hoja de la cara 4 recibía la 3,
 * la de la 2 la 1, y la primera quedaba sin dorso). Por eso los dorsos
 * arrancan con un `null`, que extraerCaras convierte en una página en blanco:
 * esa hoja pasa por la impresora sin que se le imprima nada (imprimir-02).
 *
 * Solo con el reverso invertido. Si la bandeja apilara boca arriba, la primera
 * en volver a entrar sería la de la cara 0, y el hueco caería al final: ahí no
 * hace falta ocuparlo, la última hoja simplemente no vuelve a entrar.
 *
 * @returns {{frentes:number[], dorsos:Array<number|null>, hojasDePapel:number}}
 *   índices (base 0) dentro del PDF impuesto; `null` es una página en blanco.
 */
export function partirDuplex(totalCaras, { invertirReverso = true } = {}) {
  const frentes = [];
  const dorsos = [];
  for (let i = 0; i < totalCaras; i++) (i % 2 === 0 ? frentes : dorsos).push(i);
  if (invertirReverso) {
    dorsos.reverse();
    if (totalCaras % 2 === 1) dorsos.unshift(null);
  }
  return { frentes, dorsos, hojasDePapel: frentes.length };
}

/**
 * Extrae un subconjunto de páginas de un PDF ya impuesto, conservando el orden
 * pedido. Es lo que se manda a la cola en cada pasada del dúplex.
 *
 * Un `null` en los índices es una página en blanco del tamaño del pliego (la
 * hoja sin dorso de un trabajo impar, ver partirDuplex). Se mide sobre la
 * primera página del impuesto: todas las hojas de una imposición son del
 * mismo papel.
 */
export async function extraerCaras(bytesImpuestos, indices) {
  const doc = await PDFDocument.load(bytesImpuestos, { ignoreEncryption: true });
  const salida = await PDFDocument.create();
  const reales = indices.filter((i) => i != null);
  const copiadas = await salida.copyPages(doc, reales);
  const { width, height } = doc.getPage(0).getSize();
  let k = 0;
  for (const i of indices) {
    if (i == null) salida.addPage([width, height]);
    else salida.addPage(copiadas[k++]);
  }
  salida.setProducer('Quire');
  return salida.save({ useObjectStreams: true });
}

/* ── Combinar y dividir ──────────────────────────────────────────────────────
   Viven acá y no en un módulo aparte porque son la misma operación de fondo
   que la imposición: copiar páginas de un documento a otro sin re-renderizar
   nada. El contenido llega intacto — no se rasteriza en el camino. */

/**
 * Reordena, rota y borra páginas.
 *
 * `orden` es la lista de páginas del original (base 1) en el orden nuevo: lo
 * que no aparece, no queda. Borrar es no incluir, y por eso una sola operación
 * cubre las tres cosas sin que puedan contradecirse entre sí.
 *
 * `rotaciones` es un giro EXTRA sobre el /Rotate que la página ya tenía: una
 * página escaneada al revés ya viene con 180, y sumarle 90 tiene que dar 270.
 *
 * `accion` es lo que el aviso de un cifrado dice que todavía no se puede
 * («…todavía no extraer sus páginas»): Páginas reorganiza para guardar y para
 * extraer, y con la acción fija el Toast de Extraer decía «guardar»
 * (revisión del 4A).
 *
 * @param {Uint8Array} bytes
 * @param {{orden:number[], rotaciones?:Record<number,number>, accion?:string}} cambios
 */
export async function reorganizar(bytes, { orden, rotaciones = {}, accion = 'guardar sus páginas' }) {
  if (!orden?.length) throw new Error('No queda ninguna página');

  const doc = exigirSinCifrar(await PDFDocument.load(bytes, { ignoreEncryption: true }), accion);
  const total = doc.getPageCount();
  const validas = orden.filter((n) => n >= 1 && n <= total);
  if (!validas.length) throw new Error('Ninguna de las páginas pedidas existe');

  const salida = await PDFDocument.create();
  const copiadas = await salida.copyPages(doc, validas.map((n) => n - 1));

  for (const [i, pagina] of copiadas.entries()) {
    const extra = rotaciones[validas[i]] || 0;
    if (extra) {
      const actual = pagina.getRotation().angle || 0;
      pagina.setRotation(degrees((((actual + extra) % 360) + 360) % 360));
    }
    salida.addPage(pagina);
  }

  salida.setProducer('Quire');
  return salida.save({ useObjectStreams: true });
}

/**
 * Une varios archivos en un PDF. `docs` es [{bytes, nombre, tipo, formato}].
 *
 * Un PDF aporta todas sus páginas, copiadas sin re-renderizar. Una imagen
 * aporta una sola, del tamaño que le corresponde por su densidad.
 */
export async function combinar(docs) {
  const salida = await PDFDocument.create();
  const indice = [];

  for (const d of docs) {
    const desde = salida.getPageCount();

    if (d.tipo === 'imagen') {
      await paginaDeImagen(salida, d);
    } else {
      const doc = exigirSinCifrar(await PDFDocument.load(d.bytes, { ignoreEncryption: true }), 'combinarlo', d.nombre);
      const paginas = await salida.copyPages(doc, doc.getPageIndices());
      for (const p of paginas) salida.addPage(p);
    }

    indice.push({ nombre: d.nombre, desde: desde + 1, hasta: salida.getPageCount() });
  }

  salida.setProducer('Quire');
  salida.setTitle(`Combinado · ${docs.length} archivos`);
  return { bytes: await salida.save({ useObjectStreams: true }), indice };
}

/**
 * Una imagen como página.
 *
 * La página se arma alrededor de la imagen y no al revés: nada de meterla en
 * una A4 con márgenes. El PDF sale del tamaño exacto de lo que trajiste, y si
 * después hay que llevarlo a un papel, de eso se ocupa la imposición, que es
 * la que sabe de papeles y ya tiene "Ajustar".
 *
 * El giro del EXIF va como /Rotate de la página y no rotando el dibujo: así la
 * imagen queda embebida tal cual entró —los píxeles no se tocan— y la rotación
 * es un dato del PDF que cualquiera puede volver a cambiar, incluida la vista
 * de Páginas de esta misma app.
 */
async function paginaDeImagen(salida, d) {
  const crudos = d.bytes instanceof Uint8Array ? d.bytes : new Uint8Array(d.bytes);

  let img;
  try {
    const embebible = SE_EMBEBEN_CRUDOS.includes(d.formato);
    const bytes = embebible ? crudos : await aPNG(crudos, d.formato);
    img = d.formato === 'jpeg' ? await salida.embedJpg(bytes) : await salida.embedPng(bytes);
  } catch (err) {
    /* Lo que sale de acá abajo es inservible para el que está combinando doce
       archivos: pdf-lib llega a tirar strings pelados —"The input is not a PNG
       file!", sin `message`— y un archivo cortado da "Offset is outside the
       bounds of the DataView". Ninguno dice cuál de los doce es el que falló,
       que es lo único que hace falta saber para arreglarlo. */
    throw new Error(
      `No se pudo leer ${d.nombre} como ${String(d.formato).toUpperCase()}: puede estar dañado o incompleto`,
      { cause: err }
    );
  }

  /* La medida sale de la densidad DECLARADA, leída del archivo original y no
     del PNG intermedio, que se escribió sin ella. Y va SIN girar: el MediaBox
     es el rectángulo de los píxeles tal como están, y el /Rotate de abajo es
     lo que hace que se vea derecho. Girar los dos sería girar dos veces. */
  const dpi = dpiDeclarado(crudos, d.formato);
  const giro = giroDeOrientacion(orientacionExif(crudos, d.formato));
  const { ancho, alto } = medidaDePagina({ ancho: img.width, alto: img.height }, dpi, 0);

  const pagina = salida.addPage([ancho, alto]);
  pagina.drawImage(img, { x: 0, y: 0, width: ancho, height: alto });
  if (giro) pagina.setRotation(degrees(giro));
}

/**
 * Parte un PDF en varios.
 * @param {object} corte  {tipo:'cada'|'rangos', cada:number, rangos:number[][]}
 * @returns {Promise<Array<{nombre:string, bytes:Uint8Array, desde:number, hasta:number}>>}
 */
export async function dividir(bytes, corte, nombreBase = 'documento') {
  const doc = exigirSinCifrar(await PDFDocument.load(bytes, { ignoreEncryption: true }), 'dividirlo');
  const total = doc.getPageCount();

  let bloques = [];
  if (corte.tipo === 'rangos') {
    bloques = (corte.rangos || []).map((r) => r.filter((n) => n >= 1 && n <= total));
  } else {
    const cada = Math.max(1, corte.cada || 1);
    for (let i = 0; i < total; i += cada) {
      bloques.push(Array.from({ length: Math.min(cada, total - i) }, (_, k) => i + k + 1));
    }
  }
  bloques = bloques.filter((b) => b.length);
  if (!bloques.length) throw new Error('El corte no deja ninguna página');

  const ancho = String(bloques.length).length;
  const partes = [];
  for (const [i, paginas] of bloques.entries()) {
    const salida = await PDFDocument.create();
    const copiadas = await salida.copyPages(doc, paginas.map((n) => n - 1));
    for (const p of copiadas) salida.addPage(p);
    salida.setProducer('Quire');
    partes.push({
      nombre: `${nombreBase}-${String(i + 1).padStart(ancho, '0')}.pdf`,
      bytes: await salida.save({ useObjectStreams: true }),
      desde: paginas[0],
      hasta: paginas[paginas.length - 1],
      paginas: paginas.length,
    });
  }
  return partes;
}
