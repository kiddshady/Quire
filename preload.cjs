'use strict';

/* ═══════════════════════════════════════════════════════════════════════════
   ONYX — preload
   La única puerta entre el renderer y el sistema. Todo lo que NO esté acá, el
   renderer no lo puede hacer: no tiene require, ni fs, ni acceso al proceso
   principal. Esa es la idea.

   Regla: exponé funciones, nunca objetos de Electron. `ipcRenderer` en el
   window anula por completo el aislamiento de contexto.
   ═══════════════════════════════════════════════════════════════════════════ */

const { contextBridge, ipcRenderer, webUtils } = require('electron');

/** Desenvuelve {ok,data|error} y convierte el error en una excepción real. */
const call = async (channel, ...args) => {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res?.ok) throw new Error(res?.error || `Falló ${channel}`);
  return res.data;
};

contextBridge.exposeInMainWorld('onyx', {
  info: () => call('app:info'),

  win: {
    minimize: () => ipcRenderer.send('win:minimize'),
    toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
    close: () => ipcRenderer.send('win:close'),
    isMaximized: () => ipcRenderer.invoke('win:is-maximized'),
    /** El renderer le pasa a la ventana su color base ya resuelto (ver app.js). */
    setBackground: (hex) => ipcRenderer.send('win:set-bg', hex),
    onMaximized: (cb) => {
      const handler = (_e, value) => cb(value);
      ipcRenderer.on('win:maximized', handler);
      return () => ipcRenderer.off('win:maximized', handler);
    },

    /* El aviso de que la ventana se está por cerrar. El main ya canceló ese
       primer cierre y está esperando: hay que guardar lo pendiente y contestar
       con `listoParaCerrar()`, o la ventana se cierra sola a los 3 segundos.

       Para preguntar antes (cambios de Páginas sin guardar, ux-03): primero
       `preguntandoAntesDeCerrar()`, enseguida, que para el reloj del main
       mientras el usuario decide; después `cancelarCierre()` para que la
       ventana siga, o `cierreDecidido()` —el main vuelve a armar su reloj, por
       si guardar se cuelga— y `listoParaCerrar()` cuando terminó de guardar. */
    onAntesDeCerrar: (cb) => {
      const handler = () => cb();
      ipcRenderer.on('app:antes-de-cerrar', handler);
      return () => ipcRenderer.off('app:antes-de-cerrar', handler);
    },
    listoParaCerrar: () => ipcRenderer.send('app:guardado'),
    preguntandoAntesDeCerrar: () => ipcRenderer.send('app:cierre-preguntando'),
    cancelarCierre: () => ipcRenderer.send('app:cierre-cancelado'),
    cierreDecidido: () => ipcRenderer.send('app:cierre-decidido'),
  },

  settings: {
    get: () => call('settings:get'),
    save: (patch) => call('settings:save', patch),
  },

  /** Documento suelto: un borrador, un caché, el último estado de la UI. */
  doc: {
    read: (name, fallback = null) => call('doc:read', name, fallback),
    write: (name, data) => call('doc:write', name, data),
  },

  /** Colección: una carpeta con un archivo por ítem. */
  col: (name) => ({
    list: () => call('col:list', name),
    get: (id) => call('col:get', name, id),
    save: (item) => call('col:save', name, item),
    remove: (id) => call('col:remove', name, id),
    nextId: (prefix) => call('col:next-id', name, prefix),
  }),

  /** PDFs: abrir, leer, guardar. Los bytes van y vuelven como ArrayBuffer. */
  docs: {
    /* Sin opciones, un documento ya leído (o null si se canceló). Con
       `{ varios: true }`, las RUTAS elegidas ([] si se canceló), para abrirlas
       de a una con `leer` hasta llenar las pestañas. */
    elegir: (opciones) => call('docs:elegir', opciones),
    /* Para Combinar. Sin opciones, la lista de los que se pudieron leer; con
       `{ conFallidos: true }`, `{ leidos, fallidos: [{ ruta, nombre, error }] }`. */
    elegirVarios: (opciones) => call('docs:elegir-varios', opciones),
    /* `{ imagenes: true }` acepta además PNG/JPEG/WEBP. Lo pide Combinar, que
       las vuelve páginas; el lector abre PDFs y nada más. `{ reciente: false }`
       no lo anota en Recientes. */
    leer: (ruta, opciones) => call('docs:leer', ruta, opciones),
    guardarComo: (bytes, nombre, filtros) => call('docs:guardar-como', bytes, nombre, filtros),
    elegirCarpeta: () => call('docs:elegir-carpeta'),
    /* Devuelve la ruta donde quedó. Con `{ noPisar: true }`, si el nombre ya
       está numera «nombre (2).ext» como Convertir, en vez de reemplazarlo. */
    escribir: (carpeta, nombre, bytes, opciones) => call('docs:escribir', carpeta, nombre, bytes, opciones),
    /** La tinta de este PDF cuando estaba en otra carpeta: { id, nombre, ruta, paginas } o null. */
    tintaMudada: (que) => call('docs:tinta-mudada', que),
    recientes: () => call('docs:recientes'),
    olvidarRecientes: () => call('docs:olvidar-recientes'),
    /** Los PDFs con los que te abrieron, en orden. [] si arrancaste la app a secas. */
    pendientes: () => call('docs:pendientes'),
    /** El primero de esos, o null. Es el de antes de que Quire abriera varios. */
    pendiente: () => call('docs:pendiente'),
    /* Con Quire ya abierta, el doble click en otro PDF no levanta una segunda
       ventana: el proceso nuevo le pasa la ruta a este y se muere (main.cjs). */
    onAbrir: (cb) => {
      const handler = (_e, ruta) => cb(ruta);
      ipcRenderer.on('docs:abrir', handler);
      return () => ipcRenderer.off('docs:abrir', handler);
    },
    /* Un File soltado en la ventana no trae su ruta desde Electron 32: hay que
       pedírsela a webUtils. Sin esto no se puede saber de dónde vino el
       archivo, y "guardar sobre el original" queda sin destino. */
    rutaDe: (file) => {
      try { return webUtils.getPathForFile(file); } catch { return null; }
    },
  },

  /** Actualizaciones. `buscar` no baja nada; `descargar` e `instalar` los pide
      el usuario. Los cambios de estado llegan por onCambio. */
  update: {
    estado: () => call('update:estado'),
    buscar: (opts) => call('update:buscar', opts),
    descargar: () => call('update:descargar'),
    instalar: () => call('update:instalar'),
    onCambio: (cb) => {
      const handler = (_e, estado) => cb(estado);
      ipcRenderer.on('update:cambio', handler);
      return () => ipcRenderer.off('update:cambio', handler);
    },
  },

  /** Conversión: Moodle → PDF, y PDF/DOCX/PPTX/TXT → Markdown, texto, JSON o
      fragmentos. Un lote a la vez; el progreso llega por onProgreso. */
  conv: {
    catalogo: () => call('conv:catalogo'),
    elegir: () => call('conv:elegir'),
    fichar: (rutas) => call('conv:fichar', rutas),
    convertir: (lote) => call('conv:convertir', lote),
    unir: (lote) => call('conv:unir', lote),
    mostrar: (ruta) => call('conv:mostrar', ruta),
    /** Corta el lote en curso. false si no había nada que cortar. */
    cancelar: () => call('conv:cancelar'),
    onProgreso: (cb) => {
      const handler = (_e, evento) => cb(evento);
      ipcRenderer.on('conv:progreso', handler);
      return () => ipcRenderer.off('conv:progreso', handler);
    },
  },

  /** Impresión. Lo que se manda ya tiene que estar impuesto. */
  print: {
    /* `{ refrescar: true }` vuelve a pedirle las capacidades a Windows antes de
       cruzarlas con la lista: «Releer impresoras» en un solo clic. */
    listar: (opts) => call('print:listar', opts),
    capacidades: (opts) => call('print:capacidades', opts),
    /* `opciones.paginas` (cuántas tiene el PDF) le da al ayudante más tiempo
       en los trabajos largos; sin eso tiene los 120 s de siempre. */
    imprimir: (bytes, opciones) => call('print:imprimir', bytes, opciones),
    /** Los papeles que se pueden pedir por nombre. Fuera de esta lista, sale
        en el papel que tenga puesto el driver. */
    papelesConNombre: () => call('print:papeles-con-nombre'),
  },

  /** Presentar: las pantallas, la pantalla completa y la ventana de la sala
      (la que va al proyector). Ver src/presentacion.cjs. */
  presentar: {
    /** Dónde iría la sala: `{ dual: false }` si hay una sola pantalla. */
    preparar: () => call('pres:preparar'),
    pantallaCompleta: (on) => call('pres:pantalla-completa', on),
    intercambiar: () => call('pres:intercambiar'),
    cerrarSala: () => call('pres:cerrar-sala'),
    /** La sala ya está en su monitor. */
    alSalaLista: (cb) => {
      const handler = () => cb();
      ipcRenderer.on('pres:sala-lista', handler);
      return () => ipcRenderer.off('pres:sala-lista', handler);
    },
    /** La sala se cerró sola (Alt+F4, o se desenchufó el proyector). */
    alCerrarSala: (cb) => {
      const handler = () => cb();
      ipcRenderer.on('pres:sala-cerrada', handler);
      return () => ipcRenderer.off('pres:sala-cerrada', handler);
    },
  },
});
