'use strict';

/* ═══════════════════════════════════════════════════════════════════════════
   QUIRE — conversión, en su propio proceso

   Corre dentro de un utilityProcess que levanta src/conversion.cjs, uno por
   lote. El motor es pesado y sincrónico a ratos: rasterizar una página para el
   OCR son ~2 s sin soltar el hilo, y en el proceso principal eso era la ventana
   entera congelada (no se movía, no guardaba tinta y Cancelar no contestaba).

   Lo que el motor no puede hacer acá —volver HTML un PDF, que necesita una
   ventana de Chromium— se le pide al principal por mensaje.
   ═══════════════════════════════════════════════════════════════════════════ */

/* pdf.js decide si está en Node mirando process.type: solo acepta que falte o
   que sea «browser» (el principal). Acá vale «utility», se creía en una página
   web y pedía un worker por URL. Esto es Node: va antes de que se cargue. */
Object.defineProperty(process, 'type', { value: 'browser', configurable: true });

const motor = require('./motor/index.cjs');

const puerto = process.parentPort;
const control = new AbortController();
const pedidos = new Map();   // id → { resolve, reject } de cada HTML que se está imprimiendo
let proximo = 1;

function htmlToPdf(html) {
  return new Promise((resolve, reject) => {
    const id = proximo++;
    pedidos.set(id, { resolve, reject });
    puerto.postMessage({ tipo: 'imprimir', id, html });
  });
}

async function correr({ que, args }) {
  try {
    const resultado = await motor.pipeline[que]({
      ...args,
      htmlToPdf,
      onProgress: (evento) => puerto.postMessage({ tipo: 'progreso', evento }),
      signal: control.signal,
    });
    puerto.postMessage({ tipo: 'fin', resultado });
  } catch (err) {
    puerto.postMessage({ tipo: 'error', nombre: err?.name, codigo: err?.code, mensaje: err?.message || String(err) });
  }
}

puerto.on('message', ({ data }) => {
  if (data.tipo === 'correr') correr(data);
  else if (data.tipo === 'cortar') control.abort();
  else if (data.tipo === 'impreso') {
    const p = pedidos.get(data.id);
    pedidos.delete(data.id);
    if (data.error) p?.reject(new Error(data.error));
    else p?.resolve(Buffer.from(data.bytes));
  }
});
