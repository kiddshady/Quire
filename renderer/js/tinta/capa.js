/* ═══════════════════════════════════════════════════════════════════════════
   QUIRE — la capa de tinta
   Los trazos que Fran hace con la tablet encima del PDF.

   ── El PDF original NUNCA se toca ──────────────────────────────────────────
   Los trazos se guardan aparte, en un archivo JSON al lado de los datos de la
   app, referidos al documento por un hash de su ruta y tamaño. Se pueden
   seguir editando, deshacer, y borrar sin que el archivo original haya
   cambiado un byte. Recién al imprimir o exportar la tinta se aplana ENCIMA
   —sobre una copia en memoria— y eso es lo que sale. Nada de convertir el
   documento a otro formato ni de partirlo en pedazos.

   ── Las coordenadas ────────────────────────────────────────────────────────
   Todo se guarda en coordenadas de página PDF (origen abajo a la izquierda, en
   puntos). No en píxeles de pantalla: un trazo hecho al 150% de zoom tiene que
   caer en el mismo lugar del papel que uno hecho al 60%. La conversión la hace
   el viewport de pdf.js, que además ya tiene en cuenta el /Rotate de la página
   y la rotación que el lector le haya aplicado.
   ═══════════════════════════════════════════════════════════════════════════ */

import { pathDeTrazo, trazoTocado, recortarTrazo } from './contorno.js';
import { Toast } from '../overlays.js';

const api = window.onyx;

/* ── El amarillo del resaltador vive en UN lugar ─────────────────────────────
   Estaba tres veces: como `241 196 15` en las marcas de la búsqueda
   (lector.css) y como #f1c40f acá y en el lector. Cambiarlo en uno dejaba a
   los otros con el viejo sin que nada avisara (css-23). Ahora la fuente es
   `--qr-resaltador-rgb`, en lector.css, que también tiñe las marcas, y acá se
   lee al cargar el módulo: los <link> del index.html van antes que el script,
   así que la hoja ya está aplicada. El #f1c40f de abajo es solo el respaldo
   para cuando no hay hoja (la página de prueba de tinta.cjs). */
function amarilloDeLaHoja() {
  try {
    const crudo = getComputedStyle(document.documentElement).getPropertyValue('--qr-resaltador-rgb').trim();
    const rgb = crudo.split(/[\s,]+/).map(Number);
    if (rgb.length === 3 && rgb.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      return `#${rgb.map((n) => n.toString(16).padStart(2, '0')).join('')}`;
    }
  } catch { /* sin documento: el respaldo */ }
  return '#f1c40f';
}
const AMARILLO = amarilloDeLaHoja();

export const HERRAMIENTAS = {
  pluma: { etiqueta: 'Pluma', icono: 'tinta', ancho: 1.8, color: '#1a1a1a', opacidad: 1, sensible: true },
  fibra: { etiqueta: 'Fibra', icono: 'edit', ancho: 4.5, color: '#c0392b', opacidad: 1, sensible: true },
  resaltador: { etiqueta: 'Resaltador', icono: 'resaltador', ancho: 14, color: AMARILLO, opacidad: 0.34, sensible: false },
  borrador: { etiqueta: 'Borrador', icono: 'borrador', ancho: 16, color: null, opacidad: 1, sensible: false },
};

/* Tinta, no interfaz: acá el color lo elige el usuario y no compite con el
   acento de la app. El primero de cada fila es el que viene por defecto.
   Con nombre: el tooltip de cada pastilla decía «#c0392b» (tinta-24, ux-19). */
export const COLORES = [
  { hex: '#1a1a1a', nombre: 'Negro' },
  { hex: '#c0392b', nombre: 'Rojo' },
  { hex: '#1f6fb2', nombre: 'Azul' },
  { hex: '#1e8449', nombre: 'Verde' },
  { hex: '#8e44ad', nombre: 'Violeta' },
  { hex: AMARILLO, nombre: 'Amarillo' },
];

/** El resaltador va en su propia capa y se mezcla con multiply (tinta-07). */
export const esResaltador = (t) => t.herramienta === 'resaltador';

/** Id estable del documento: la ruta y el tamaño, en un hash corto. */
export function idDocumento(doc) {
  const semilla = `${doc.ruta || doc.nombre}|${doc.tamano ?? 0}`;
  // FNV-1a: corto, sin dependencias, y suficiente para nombrar un archivo.
  let h = 0x811c9dc5;
  for (let i = 0; i < semilla.length; i++) {
    h ^= semilla.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `t-${h.toString(16).padStart(8, '0')}`;
}

/**
 * Cuántos trazos hay en una lista, contados como los HIZO Fran y no como
 * quedaron guardados. La goma parte un trazo en pedazos, y cada pedazo es un
 * trazo en la lista: contando la lista, borrarle el medio a una línea hacía
 * SUBIR el contador de 1 a 2, y el cartel de borrar todo decía «Se van 37
 * trazos» después de haber borrado cosas (tinta-19). Los pedazos llevan el id
 * del trazo del que salieron en `origen`, y se cuentan los orígenes distintos.
 */
export function contarTrazos(lista) {
  const origenes = new Set();
  for (const t of lista) origenes.add(t.origen ?? t.id);
  return origenes.size;
}

export class CapaDeTinta {
  constructor(doc) {
    this.doc = doc;
    this.id = idDocumento(doc);
    /** @type {Map<number, Array>} página → trazos */
    this.paginas = new Map();
    this.historial = [];
    this.deshechos = [];
    this.sucia = false;
    this._guardado = null;
    this._contador = 0;
    /* El gesto de la goma en curso: la operación del historial a la que se
       le van sumando los recortes hasta levantar el lápiz. Ver borrarEn(). */
    this._borrado = null;
    this.onCambio = null;
    /* Sube con cada cambio. Sirve para saber si el PDF aplanado que hay en
       caché sigue valiendo, sin tener que comparar los trazos uno por uno. */
    this.version = 0;
    /* Cuánto se espera después del último cambio para escribir el archivo.
       Es un campo y no una constante para que los tests no tengan que esperar
       casi un segundo por cada guardado. */
    this.esperaGuardado = 900;
    /* Si el último guardado programado falló. Mientras siga fallando se avisa
       UNA vez, no con cada trazo (tinta-28). */
    this._fallando = false;
    /* Lo guardado existe pero no se pudo LEER. No es lo mismo que «no hay
       tinta»: mientras valga, guardar() no escribe, porque escribir ahora
       reemplazaría todo lo anotado antes por lo poco que hay en pantalla. */
    this.sinLeer = false;
    this.esperaRelectura = 3000;
    this._relectura = null;
    this._leyendo = null;
    this._suelta = false;
    /** Avisa que lo guardado llegó tarde, con los trazos por página: hay que redibujar las hojas. */
    this.onRecuperada = null;
  }

  trazos(pagina) { return this.paginas.get(pagina) || []; }

  get vacia() {
    for (const t of this.paginas.values()) if (t.length) return false;
    return true;
  }

  /** Los trazos del documento, como los hizo Fran: ver contarTrazos(). */
  get cuenta() {
    let n = 0;
    for (const t of this.paginas.values()) n += contarTrazos(t);
    return n;
  }

  paginasConTinta() {
    return [...this.paginas.entries()].filter(([, t]) => t.length).map(([n]) => n).sort((a, b) => a - b);
  }

  /* ── Editar ────────────────────────────────────────────────────────────── */

  agregar(pagina, trazo) {
    const t = { id: `s${++this._contador}`, ...trazo };
    if (!this.paginas.has(pagina)) this.paginas.set(pagina, []);
    this.paginas.get(pagina).push(t);
    this.#anotar({ tipo: 'agregar', pagina, trazos: [t] });
    return t;
  }

  /**
   * La goma: le saca a cada trazo tocado el tramo que cae bajo el círculo.
   * Devuelve cuántos trazos recortó.
   *
   * Borra un TRAMO y no el trazo entero, como en el papel: lo que queda de
   * cada lado sigue viviendo como trazos nuevos, con las mismas propiedades
   * y en el mismo lugar de la lista —el orden de apilado importa, un
   * resaltador que pase por encima de una pluma se ve distinto que debajo—.
   *
   * ── Un gesto, un deshacer ─────────────────────────────────────────────
   * El editor llama a esto en cada movimiento del lápiz. Si cada llamada
   * fuera una entrada del historial, deshacer una pasada de goma serían
   * treinta Ctrl+Z. Entre empezarBorrado() y terminarBorrado() los recortes
   * se van sumando a UNA operación; un pedazo recortado por un movimiento y
   * vuelto a recortar por el siguiente se reemplaza dentro de ella, así el
   * historial siempre relaciona los trazos originales con lo que quedó al
   * final, sin estados intermedios. */
  borrarEn(pagina, x, y, radio) {
    const lista = this.paginas.get(pagina);
    if (!lista?.length) return 0;

    const cortes = [];
    const nueva = [];
    for (const t of lista) {
      if (!trazoTocado(t, x, y, radio)) { nueva.push(t); continue; }
      // Cada pedazo recuerda de qué trazo salió: es lo que cuenta contarTrazos().
      const piezas = recortarTrazo(t.puntos, x, y, radio + t.ancho / 2)
        .map((puntos) => ({ ...t, id: `s${++this._contador}`, origen: t.origen ?? t.id, puntos }));
      cortes.push({ original: t, piezas });
      nueva.push(...piezas);
    }
    if (!cortes.length) return 0;

    this.paginas.set(pagina, nueva);
    this.#anotarRecorte(pagina, cortes);
    return cortes.length;
  }

  /** Abre el gesto de la goma: hasta terminarBorrado(), todo recorte es una sola operación. */
  empezarBorrado() { this._borrado = { op: null, aviso: false }; }

  /* Cierra el gesto. Si en el medio hubo recortes, recién ahora se avisa: ver
     #anotarRecorte(). */
  terminarBorrado() {
    const avisar = this._borrado?.aviso;
    this._borrado = null;
    if (avisar) this.onCambio?.();
  }

  #anotarRecorte(pagina, cortes) {
    const abierto = this._borrado;
    const op = abierto?.op;
    /* Dentro de un gesto, cada recorte NO avisa: el editor llama a borrarEn()
       por cada punto coalescido, y cada aviso es un emitir('tinta') que pone
       al día la barra y el chrome, varias veces por cuadro (tinta-11). Se
       anota que hubo cambios y se avisa una sola vez, al levantar la goma. El
       guardado se sigue programando igual: eso es solo reponer un timer. */
    const avisar = !abierto;
    if (abierto) abierto.aviso = true;
    // Se suma al gesto solo si su operación sigue siendo la última: si en el
    // medio alguien deshizo, lo que viene es un gesto nuevo.
    if (op && op.pagina === pagina && this.historial.at(-1) === op) {
      for (const c of cortes) {
        const previo = op.cortes.find((k) => k.piezas.some((p) => p.id === c.original.id));
        if (previo) previo.piezas = previo.piezas.flatMap((p) => (p.id === c.original.id ? c.piezas : [p]));
        else op.cortes.push(c);
      }
      this.#marcar(avisar);
      return;
    }
    const nueva = { tipo: 'recortar', pagina, cortes };
    if (abierto) abierto.op = nueva;
    this.#anotar(nueva, avisar);
  }

  limpiarPagina(pagina) {
    const lista = this.paginas.get(pagina) || [];
    if (!lista.length) return 0;
    this.paginas.set(pagina, []);
    this.#anotar({ tipo: 'borrar', pagina, trazos: lista });
    return contarTrazos(lista);
  }

  #anotar(op, avisar = true) {
    this.historial.push(op);
    // Una acción nueva corta la rama de rehacer: es lo que uno espera.
    this.deshechos.length = 0;
    if (this.historial.length > 200) this.historial.shift();
    this.#marcar(avisar);
  }

  /* deshacer() y rehacer() devuelven la operación ({ tipo, pagina, … }), o
     false si no había nada. El historial es del documento entero: con la
     página de la operación, el lector puede redibujar solo ese editor y avisar
     si cayó en una hoja que no está a la vista (tinta-12). Quien solo
     preguntaba «¿hizo algo?» sigue andando: un objeto es verdadero. */
  deshacer() {
    const op = this.historial.pop();
    if (!op) return false;
    this.#aplicarInverso(op);
    this.deshechos.push(op);
    this.#marcar();
    return op;
  }

  rehacer() {
    const op = this.deshechos.pop();
    if (!op) return false;
    this.#aplicar(op);
    this.historial.push(op);
    this.#marcar();
    return op;
  }

  #aplicar(op) {
    const lista = this.paginas.get(op.pagina) || [];
    if (op.tipo === 'agregar') this.paginas.set(op.pagina, [...lista, ...op.trazos]);
    else if (op.tipo === 'borrar') {
      const ids = new Set(op.trazos.map((t) => t.id));
      this.paginas.set(op.pagina, lista.filter((t) => !ids.has(t.id)));
    } else {
      // recortar: cada original se reemplaza, en su lugar, por sus pedazos
      this.paginas.set(op.pagina, lista.flatMap((t) => {
        const c = op.cortes.find((k) => k.original.id === t.id);
        return c ? c.piezas : [t];
      }));
    }
  }

  #aplicarInverso(op) {
    if (op.tipo !== 'recortar') {
      this.#aplicar({ ...op, tipo: op.tipo === 'agregar' ? 'borrar' : 'agregar' });
      return;
    }
    /* Al revés: el original vuelve donde está su primer pedazo y los demás se
       van. Un trazo que la goma se comió entero no tiene pedazo que marque su
       lugar: vuelve al final, igual que lo hace deshacer un borrado de página. */
    const lista = this.paginas.get(op.pagina) || [];
    const vuelta = lista.flatMap((t) => {
      const c = op.cortes.find((k) => k.piezas.some((p) => p.id === t.id));
      if (!c) return [t];
      return c.piezas[0].id === t.id ? [c.original] : [];
    });
    for (const c of op.cortes) if (!c.piezas.length) vuelta.push(c.original);
    this.paginas.set(op.pagina, vuelta);
  }

  #marcar(avisar = true) {
    this.sucia = true;
    this.version++;
    if (avisar) this.onCambio?.();
    this.#programarGuardado();
  }

  /* ── Disco ─────────────────────────────────────────────────────────────── */

  #programarGuardado() {
    clearTimeout(this._guardado);
    // Se guarda al parar de dibujar, no en cada trazo: anotar una página son
    // decenas de trazos y no tiene sentido reescribir el archivo en cada uno.
    this._guardado = setTimeout(() => {
      this.guardar().catch((err) => this.#avisarFallo(err));
    }, this.esperaGuardado);
  }

  /* Antes el error se tragaba entero: con el disco lleno o sin permisos en
     data/, Fran anotaba toda la tarde y al reabrir no había nada (tinta-28).
     El trazo sigue en pantalla y `sucia` sigue en true, así que el próximo
     cambio —o el cierre— lo vuelve a intentar. Por eso se avisa una sola vez
     mientras siga fallando, y no con cada trazo. */
  #avisarFallo(err) {
    if (this._fallando) return;
    this._fallando = true;
    console.error('[tinta] no se pudo guardar', this.doc?.nombre, err?.message);
    Toast.error('No se pudo guardar la tinta',
      'Lo anotado sigue en pantalla, pero todavía no está en el disco. Se vuelve a intentar con el próximo trazo.');
  }

  async guardar() {
    if (!this.sucia) return;
    // Primero lo de antes. Si sigue sin poder leerse, esto tira y no se escribe.
    if (this.sinLeer) await this.#recuperar();
    /* La foto de los trazos se saca acá, antes del await. Si mientras se
       escribe entra otro trazo, la versión sube y `sucia` tiene que quedar en
       true: si no, el guardado que ese trazo programó encontraba !sucia y no
       escribía nada, y el último trazo antes de cerrar no llegaba nunca al
       disco (tinta-03). */
    const version = this.version;
    const paginas = {};
    for (const [n, lista] of this.paginas) if (lista.length) paginas[n] = lista;

    await api.col('tinta').save({
      id: this.id,
      ruta: this.doc.ruta,
      nombre: this.doc.nombre,
      tamano: this.doc.tamano ?? null,
      actualizado: Date.now(),
      paginas,
    });
    if (this.version === version) this.sucia = false;
    // Escribió: si venía fallando, el próximo fallo vuelve a avisar.
    this._fallando = false;
    this.onCambio?.();
  }

  static async cargar(doc) {
    const capa = new CapaDeTinta(doc);
    try {
      await capa.#leer();
    } catch (err) {
      /* Antes esto se tomaba por «no hay tinta»: la hoja aparecía limpia y el
         primer trazo pisaba en el disco todo lo anotado. */
      console.error('[tinta] no se pudo leer', doc?.nombre, err?.message);
      capa.sinLeer = true;
      /* Los ids guardados no se conocen todavía: se numera desde la hora, que
         queda muy por encima, y al juntar las dos listas no se repite ninguno. */
      capa._contador = Date.now();
      Toast.error('No se pudo leer la tinta guardada',
        `Lo que anotaste antes en ${doc?.nombre || 'este documento'} sigue en el disco, pero ahora no se puede abrir. Se vuelve a intentar solo.`);
      capa.#programarRelectura();
    }
    return capa;
  }

  /** Trae lo guardado y lo pone DEBAJO de lo que haya en pantalla. Devuelve
      los trazos por página. Tira si no se puede leer. Con `renumerar`, los que
      llegan toman ids nuevos de esta capa: ver traer(). */
  async #leer(desde = this.id, { renumerar = false } = {}) {
    const guardado = await api.col('tinta').get(desde);
    let entradas = Object.entries(guardado?.paginas || {});
    // Se revisa todo antes de tocar nada: o entra entero o no entra.
    for (const [, lista] of entradas) if (!Array.isArray(lista)) throw new Error('la tinta guardada no tiene la forma esperada');
    if (renumerar) {
      // Un mismo id viejo da siempre el mismo nuevo: así los pedazos de la goma siguen contando como un trazo.
      const nuevos = new Map();
      const otro = (id) => {
        if (!nuevos.has(id)) nuevos.set(id, `s${++this._contador}`);
        return nuevos.get(id);
      };
      entradas = entradas.map(([n, lista]) => [n, lista.map((t) => (
        { ...t, id: otro(t.id), ...(t.origen != null && { origen: otro(t.origen) }) }))]);
    }
    for (const [n, lista] of entradas) {
      this.paginas.set(Number(n), [...lista, ...this.trazos(Number(n))]);
      for (const t of lista) {
        /* Seguir la numeración para que un id nuevo no pise uno guardado. El
           origen de un pedazo también cuenta: si su trazo original ya no
           está, un id nuevo igual a ese origen sumaría el trazo nuevo a los
           pedazos viejos en contarTrazos(). */
        for (const id of [t.id, t.origen]) {
          const n2 = parseInt(String(id ?? '').slice(1), 10);
          if (Number.isFinite(n2) && n2 > this._contador) this._contador = n2;
        }
      }
    }
    return new Map(entradas.map(([n, lista]) => [Number(n), lista]));
  }

  /* Un solo intento a la vez: el reloj y un guardado pueden pedirlo juntos, y
     leer dos veces metería los trazos guardados por duplicado. */
  #recuperar() {
    this._leyendo ??= this.#leer().then((llegaron) => {
      this.sinLeer = false;
      clearTimeout(this._relectura);
      this.version++;               // lo aplanado que hubiera en caché ya no vale
      this.onRecuperada?.(llegaron);
      this.onCambio?.();
      /* Lo anotado mientras no se podía leer quedó sin guardar, y su guardado
         ya falló: sin esto esperaba al próximo trazo o al cierre. */
      if (this.sucia && !this._suelta) this.#programarGuardado();
    }).finally(() => { this._leyendo = null; });
    return this._leyendo;
  }

  /**
   * La tinta de este mismo PDF cuando estaba en otra carpeta o tenía otro
   * nombre, o null. El id sale de la ruta, así que moverlo lo abría limpio y lo
   * anotado quedaba en el disco sin que nada lo buscara. Solo se busca si acá
   * no hay nada anotado.
   */
  async mudada() {
    if (!this.vacia || this.sinLeer || !this.doc.ruta || !this.doc.tamano) return null;
    return api.docs.tintaMudada?.({ id: this.id, tamano: this.doc.tamano }) ?? null;
  }

  /**
   * Trae la tinta de `id` y la guarda como propia. Lo viejo se borra recién
   * con lo nuevo en el disco. Devuelve los trazos por página.
   *
   * Se renumera porque las dos capas empezaron a contar en s1: si ya habías
   * dibujado algo acá, deshacerlo se llevaba también el s1 que acababa de
   * llegar, y para entonces el archivo viejo ya no estaba.
   */
  async traer(id) {
    const llegaron = await this.#leer(id, { renumerar: true });
    this.#marcar();
    await this.guardar();
    await api.col('tinta').remove(id).catch((err) => console.warn('[tinta] quedó la copia vieja', err?.message));
    return llegaron;
  }

  /** La pestaña se cerró: nada de esta capa vuelve a escribir. Un reloj suelto
      pisaría lo que se anote si el mismo PDF se abre de nuevo. */
  soltar() {
    this._suelta = true;
    clearTimeout(this._guardado);
    clearTimeout(this._relectura);
  }

  #programarRelectura(quedan = 20) {
    clearTimeout(this._relectura);
    if (this._suelta) return;
    this._relectura = setTimeout(() => {
      if (!this.sinLeer) return;
      this.#recuperar().catch(() => { if (quedan > 1) this.#programarRelectura(quedan - 1); });
    }, this.esperaRelectura);
  }

  /** Tira si el archivo no se pudo borrar, y en ese caso no toca nada: antes
      decía «Tinta borrada» igual, y al reabrir volvía toda. */
  async borrarTodo() {
    clearTimeout(this._guardado);
    /* Con lo guardado sin leer, el cartel contó solo lo que está en pantalla:
       se borra eso. Lo del disco no se toca, porque nadie lo vio. */
    if (!this.sinLeer) {
      try {
        await api.col('tinta').remove(this.id);
      } catch (err) {
        if (this.sucia) this.#programarGuardado();
        throw err;
      }
    }
    this.paginas.clear();
    this.historial.length = 0;
    this.deshechos.length = 0;
    this.sucia = false;
    this.onCambio?.();
  }
}

/* ── Dibujo ──────────────────────────────────────────────────────────────── */

/* El Path2D de cada trazo, hecho una vez. Antes cada redibujo recalculaba el
   contorno, el string y el Path2D de TODOS los trazos de la página, y el
   resaltador redibujaba la página entera en cada cuadro del trazo en curso
   (tinta-10). Por objeto y en un WeakMap: un trazo guardado no se modifica
   nunca —la goma deja pedazos que son objetos nuevos, y deshacer devuelve los
   mismos objetos de antes—, así que su camino sigue valiendo, y cuando el
   trazo se va de la capa el camino se va con él. */
const caminos = new WeakMap();

/** El Path2D de un trazo guardado (en coordenadas de página), o null si no tiene forma. */
export function caminoDe(t) {
  let p = caminos.get(t);
  if (p === undefined) {
    const d = pathDeTrazo(t);
    p = d ? new Path2D(d) : null;
    caminos.set(t, p);
  }
  return p;
}

/* Los resaltadores van primero y todos juntos: si se intercalaran con la
   tinta opaca, un trazo de pluma anterior quedaría lavado por el amarillo. */
const enOrden = (trazos) => [...trazos.filter(esResaltador), ...trazos.filter((t) => !esResaltador(t))];

function rellenar(ctx, t) {
  const p = caminoDe(t);
  if (!p) return false;
  ctx.globalAlpha = t.opacidad ?? 1;
  ctx.fillStyle = t.color || '#000';
  ctx.fill(p);
  return true;
}

/**
 * Pinta los trazos de una página en un canvas.
 *
 * La transformación sale del viewport de pdf.js, así que el mismo path en
 * coordenadas de página cae exactamente donde va con cualquier zoom y con la
 * página rotada. Y es el MISMO path que después se escribe en el PDF.
 *
 * `solo` elige una de las dos capas del lector: 'resaltador' (la de abajo,
 * que la hoja mezcla con multiply) o 'tinta' (todo lo demás). Sin `solo`,
 * todo junto, con los resaltadores primero.
 */
export function dibujarTrazos(ctx, trazos, viewport, { dpr = 1, resaltar = null, solo = null } = {}) {
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, ctx.canvas.width / dpr, ctx.canvas.height / dpr);
  ctx.transform(...viewport.transform);

  const lista = solo === 'resaltador' ? trazos.filter(esResaltador)
    : solo === 'tinta' ? trazos.filter((t) => !esResaltador(t))
      : enOrden(trazos);

  for (const t of lista) {
    if (!rellenar(ctx, t)) continue;
    if (resaltar && resaltar.has(t.id)) {
      ctx.globalAlpha = 1;
      ctx.strokeStyle = '#ff3b30';
      ctx.lineWidth = 1 / Math.abs(viewport.scale || 1);
      ctx.stroke(caminoDe(t));
    }
  }

  ctx.restore();
}

/**
 * Pinta la tinta ENCIMA de lo que el canvas ya tiene (la página rasterizada),
 * sin borrar nada: los resaltadores con multiply y el resto normal. Es lo que
 * usa exportar a imagen, para que salga igual que en pantalla y que en el PDF
 * aplanado (tinta-07): con alfa a secas, el amarillo encima de una letra negra
 * la dejaba oliva; con multiply, amarillo por blanco da amarillo y amarillo
 * por negro sigue dando negro. Sobre un canvas de página opaco no hace falta
 * un lienzo aparte: nada se borra.
 */
export function componerTinta(ctx, trazos, viewport, { dpr = 1 } = {}) {
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.transform(...viewport.transform);
  ctx.globalCompositeOperation = 'multiply';
  for (const t of trazos.filter(esResaltador)) rellenar(ctx, t);
  ctx.globalCompositeOperation = 'source-over';
  for (const t of trazos.filter((t) => !esResaltador(t))) rellenar(ctx, t);
  ctx.restore();
}
