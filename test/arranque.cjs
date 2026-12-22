/* Si los datos no cargan, el error se tiene que VER. El splash es opaco y va
   por encima de todo: con el error pintado debajo, la app parecía colgada en
   el logo. Se monta el renderer sin ningún manejador de IPC, así la primera
   lectura falla, y se mira qué hay en el centro de la ventana.
   Se corre con `npm run arranque`. */

const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'arranque-'));
process.env.QUIRE_DATA = DATA;
const { app, BrowserWindow } = require('electron');
app.setPath('userData', path.join(DATA, 'perfil'));

const salir = (c) => { try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* el perfil sigue tomado */ } app.exit(c); };
setTimeout(() => { console.log('ABORTADO: timeout'); salir(3); }, 30000);

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    x: -20000, y: -20000, width: 1200, height: 800, frame: false, show: false,
    webPreferences: { preload: path.join(ROOT, 'preload.cjs'), contextIsolation: true },
  });
  await win.loadFile(path.join(ROOT, 'renderer', 'index.html'));
  win.showInactive();
  await new Promise((r) => setTimeout(r, 2000));
  const r = await win.webContents.executeJavaScript(`({
    splash: !!document.getElementById('boot-splash'),
    aviso: document.getElementById('view')?.textContent.includes('No se pudo iniciar'),
    arriba: !!document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest('#boot-splash'),
  })`);
  const bien = !r.splash && !r.arriba && r.aviso;
  console.log(bien ? '  ok   el error de arranque se ve, sin el splash encima' : `  FALLA ${JSON.stringify(r)}`);
  salir(bien ? 0 : 1);
}).catch((e) => { console.log('ABORTADO', e); salir(3); });
