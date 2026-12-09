// ─── WhatsApp Web worker (Mac Mini) — messaggi transazionali (dal 27/10/2026) ───
// Dopo il ban del 02/10 (campagna richiamo, ~90 messaggi in 2 giorni) il worker manda SOLO
// messaggi a priorità 10 (grazie+recensione dopo il pagamento, prove dal pannello) finché
// config/whatsapp.soloTransazionali non è messo a false. I messaggi con `nonPrima` (ms) aspettano.
// Se il worker tace o si scollega, la function whatsappWatchdog avvisa su Telegram (gruppo Meteo).
// Il numero aziendale di Wash Hub è collegato come "dispositivo" (QR una volta,
// sessione in .wwebjs_auth/). La dashboard NON invia: mette i messaggi in
// `whatsappCoda` (js/moduli/campagna.js); questo processo li manda uno alla volta
// a ritmo umano e segna l'esito. Protezioni anti-ban:
//   • pausa casuale minPausaSec–maxPausaSec tra un messaggio e l'altro
//   • tetto maxGiorno al giorno, solo in orario oraInizio–oraFine
//   • verifica che il numero sia su WhatsApp prima di scrivere
//   • 3 errori consecutivi → pausa 30 min; se la sessione cade → stato offline
// Stato e limiti in `config/whatsapp` (la dash li legge per mostrare online/coda).
//   GOOGLE_APPLICATION_CREDENTIALS=~/.config/gcloud-keys/dashboard-washhub-claude-cli.json node wa-worker.mjs
import pkg from 'whatsapp-web.js';
import QRCode from 'qrcode';
import admin from 'firebase-admin';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const { Client, LocalAuth } = pkg;
const DIR = path.dirname(fileURLToPath(import.meta.url));
const QR_PNG = path.join(DIR, 'qr.png');
admin.initializeApp({ projectId: 'dashboard-washhub' });
const db = admin.firestore();
const cfgRef = db.doc('config/whatsapp');

const DEFAULT_LIMITI = { maxGiorno: 70, minPausaSec: 35, maxPausaSec: 95, oraInizio: 9, oraFine: 20 };
const TZ = 'Europe/Rome';
const oraRoma = () => new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));
const isoDay = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

let pronto = false, erroriConsecutivi = 0, pausaFinoA = 0, inviatiOggi = 0, giorno = isoDay(oraRoma());

// ─── Anti-blocco (09/12/2026: il ciclo è rimasto fermo per ~1 h su una chiamata senza risposta) ───
// Ogni chiamata a WhatsApp e a Firestore nel ciclo ha un tempo massimo; un guardiano separato
// fa uscire il processo (codice 2 → launchd lo rilancia) se il ciclo non chiude un giro per troppo tempo.
const T_FS = 30e3, T_WA = 60e3;
let fase = 'avvio', ultimoGiro = Date.now(), maxPausaMs = DEFAULT_LIMITI.maxPausaSec * 1000;
class Scaduta extends Error {}
function conTempo(promessa, ms, cosa) {
  let t;
  const scade = new Promise((_, rej) => { t = setTimeout(() => { log('SCADUTA:', cosa, `(${ms / 1000}s)`); rej(new Scaduta(`${cosa}: nessuna risposta in ${ms / 1000}s`)); }, ms); });
  return Promise.race([Promise.resolve(promessa), scade]).finally(() => clearTimeout(t));
}
// Solo le chiamate del ciclo segnano la fase (gli eventi del client non devono sovrascriverla)
const passo = (promessa, ms, cosa) => { fase = cosa; return conTempo(promessa, ms, cosa); };

async function statoWorker(extra = {}) {
  await conTempo(cfgRef.set({ via: 'web', worker: { online: pronto, ultimoPing: Date.now(), inviatiOggi, giorno, pausaFinoA, ...extra } }, { merge: true }), T_FS, 'firestore: stato worker');
}

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: path.join(DIR, '.wwebjs_auth') }),
  puppeteer: { headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] },
});

// Collegamento: QR (default) oppure codice di abbinamento se WA_PAIR_PHONE=39xxxxxxxxxx
// (WhatsApp → Dispositivi collegati → Collega un dispositivo → "Collega con numero di telefono")
let pairingChiesto = false;
client.on('qr', async qr => {
  await QRCode.toFile(QR_PNG, qr, { width: 420, margin: 2 });
  log('QR pronto →', QR_PNG, '(WhatsApp → Dispositivi collegati → Collega un dispositivo)');
  await statoWorker({ qrPending: true, errore: null });
  if (process.env.WA_PAIR_PHONE && !pairingChiesto) {
    pairingChiesto = true;
    try {
      const code = await client.requestPairingCode(process.env.WA_PAIR_PHONE.replace(/\D/g, ''), true);
      log('CODICE ABBINAMENTO:', code);
      fs.writeFileSync(path.join(DIR, 'pairing.txt'), code);
    } catch (e) { log('pairing code fallito:', e.message); pairingChiesto = false; }
  }
});
client.on('authenticated', () => log('autenticato'));
client.on('auth_failure', async m => { log('AUTH FAILURE', m); pronto = false; await statoWorker({ errore: 'auth failure: ' + m, qrPending: false }); });
client.on('ready', async () => {
  pronto = true; erroriConsecutivi = 0;
  const me = client.info?.wid?.user;
  log('pronto, numero collegato:', me);
  try { fs.unlinkSync(QR_PNG); } catch {}
  await statoWorker({ numero: me || null, qrPending: false, errore: null });
});
client.on('disconnected', async r => { log('DISCONNESSO', r); pronto = false; await statoWorker({ errore: 'disconnesso: ' + r }); });

// Variante leggera del testo: saluto/chiusura alternati così i messaggi non sono fotocopie
const SALUTI = ['Ciao', 'Ciao', 'Buongiorno', 'Salve'];
const CHIUSURE = ['A presto,\nStaff Wash Hub', 'Ti aspettiamo!\nStaff Wash Hub', 'A presto!\nWash Hub Lungomare', 'Buona giornata,\nStaff Wash Hub'];
function varia(testo) {
  let t = testo;
  if (/^Ciao\b/.test(t)) { const s = SALUTI[Math.floor(Math.random() * SALUTI.length)]; t = t.replace(/^Ciao\b/, s); if (s === 'Buongiorno' && oraRoma().getHours() >= 14) t = t.replace(/^Buongiorno/, 'Buonasera'); }
  if (/A presto,\nStaff\s*$/.test(t)) t = t.replace(/A presto,\nStaff\s*$/, CHIUSURE[Math.floor(Math.random() * CHIUSURE.length)]);
  return t;
}

function telefonoWA(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('0039')) d = d.slice(4);
  if (/^3\d{8,9}$/.test(d)) d = '39' + d;
  return /^39\d{9,10}$/.test(d) ? d : null;
}

async function inviaUno(doc) {
  const m = doc.data();
  const tel = telefonoWA(m.telefono);
  const segna = (dati, cosa) => passo(doc.ref.update({ ...dati, aggiornato: Date.now() }), T_FS, cosa);
  const fallisci = async (errore) => { await segna({ stato: 'fallito', errore, tentativi: (m.tentativi || 0) + 1 }, 'firestore: segna fallito'); log('FALLITO', m.nome, tel, errore); };
  if (!tel) return fallisci('telefono non valido');
  let numId;
  try { numId = await passo(client.getNumberId(tel), T_WA, 'whatsapp: verifica numero'); } catch (e) { erroriConsecutivi++; return fallisci('verifica numero: ' + e.message); }
  if (!numId) return fallisci('numero non su WhatsApp');
  // Niente doppi invii (rischio ban): il documento esce da `in_coda` PRIMA di inviare. Il ciclo prende solo
  // `in_coda`, quindi un messaggio rimasto `invio_in_corso` (processo morto durante l'invio) o `incerto`
  // (invio scaduto: non si sa se è partito) non viene MAI ripreso da solo: lo si guarda a mano.
  await segna({ stato: 'invio_in_corso', invioIniziatoTs: Date.now() }, 'firestore: segna invio in corso');
  try {
    await passo(client.sendMessage(numId._serialized, varia(m.testo)), T_WA, 'whatsapp: invio messaggio');
  } catch (e) {
    erroriConsecutivi++;
    if (e instanceof Scaduta) { await segna({ stato: 'incerto', errore: 'invio scaduto: non si sa se è partito, non riprovato', tentativi: (m.tentativi || 0) + 1 }, 'firestore: segna incerto'); log('INCERTO', m.nome, tel); return; }
    return fallisci('invio: ' + e.message);
  }
  erroriConsecutivi = 0; inviatiOggi++;
  await segna({ stato: 'inviato', inviatoTs: Date.now(), errore: null }, 'firestore: segna inviato');
  if (m.clienteId) {
    const ric = { data: isoDay(oraRoma()), segmento: m.segmento || 'campagna', template: m.template || 'custom', operatore: m.operatore || 'worker', via: 'whatsapp-web' };
    await passo(db.doc(`clienti/${m.clienteId}`).set({ ultimoRichiamo: ric.data, richiami: admin.firestore.FieldValue.arrayUnion(ric) }, { merge: true }), T_FS, 'firestore: richiamo cliente');
  }
  log('inviato →', m.nome, tel, `(${inviatiOggi} oggi)`);
}

async function loop() {
  while (true) {
    ultimoGiro = Date.now();
    try {
      const now = oraRoma();
      if (isoDay(now) !== giorno) { giorno = isoDay(now); inviatiOggi = 0; }
      const cfg = (await passo(cfgRef.get(), T_FS, 'firestore: leggi config')).data() || {};
      const lim = { ...DEFAULT_LIMITI, ...(cfg.limiti || {}) };
      maxPausaMs = Math.max(lim.maxPausaSec, lim.minPausaSec) * 1000;
      fase = 'firestore: stato worker'; await statoWorker();
      const h = now.getHours();
      const puoInviare = pronto && cfg.enabled !== false && Date.now() > pausaFinoA && h >= lim.oraInizio && h < lim.oraFine && inviatiOggi < lim.maxGiorno;
      if (puoInviare) {
        const pronti = snap => snap.docs.filter(d => !(Number(d.data().nonPrima) > Date.now()));
        let docs = pronti(await passo(db.collection('whatsappCoda').where('stato', '==', 'in_coda').where('priorita', '==', 10).limit(20).get(), T_FS, 'firestore: leggi coda'));
        // Campagne (priorità bassa) solo se esplicitamente riabilitate: config/whatsapp.soloTransazionali=false
        if (!docs.length && cfg.soloTransazionali === false) docs = pronti(await passo(db.collection('whatsappCoda').where('stato', '==', 'in_coda').limit(30).get(), T_FS, 'firestore: leggi coda campagne'));
        // Priorità prima (post-pagamento = 10), poi in ordine di arrivo
        const prossimo = docs.sort((a, b) => (b.data().priorita || 0) - (a.data().priorita || 0) || (a.data().creato || 0) - (b.data().creato || 0))[0];
        if (prossimo) {
          await inviaUno(prossimo);
          if (erroriConsecutivi >= 3) { pausaFinoA = Date.now() + 30 * 60e3; erroriConsecutivi = 0; log('3 errori di fila: pausa 30 min'); fase = 'firestore: stato worker'; await statoWorker({ errore: 'pausa 30 min dopo 3 errori' }); }
          const pausa = (lim.minPausaSec + Math.random() * (lim.maxPausaSec - lim.minPausaSec)) * 1000;
          fase = 'pausa fra due messaggi'; await sleep(pausa);
          continue;
        }
      }
    } catch (e) { log('loop error:', e.message); }
    fase = 'attesa 15s'; await sleep(15000);
  }
}

// Guardiano: un giro dura al massimo ~8 chiamate Firestore (8×30s) + 2 WhatsApp (2×60s) + la pausa fra due
// messaggi; con 10 min di margine sopra la pausa massima scatta solo se qualcosa è davvero appeso.
const SOGLIA_GUARDIANO_MS = () => 10 * 60e3 + maxPausaMs;
let uscendo = false;
async function uscitaForzata(motivo) {
  if (uscendo) return; uscendo = true;
  log('GUARDIANO:', motivo, '→ esco con codice 2, launchd mi rilancia');
  setTimeout(() => process.exit(2), 20e3).unref();   // comunque fuori entro 20 s
  pronto = false;
  try { await conTempo(cfgRef.set({ worker: { online: false, errore: 'guardiano: ' + motivo } }, { merge: true }), 5e3, 'firestore: stato uscita'); } catch {}
  // Chrome di puppeteer: prima chiusura pulita, poi kill del processo principale (i suoi figli escono con lui)
  const chrome = client.pupBrowser?.process?.();
  try { await conTempo(client.destroy(), 8e3, 'whatsapp: chiusura client'); } catch {}
  if (chrome && chrome.exitCode === null && !chrome.killed) { try { chrome.kill('SIGKILL'); log('chrome', chrome.pid, 'terminato'); } catch {} }
  process.exit(2);
}
setInterval(() => {
  const fermo = Date.now() - ultimoGiro;
  if (fermo > SOGLIA_GUARDIANO_MS()) uscitaForzata(`ciclo fermo da ${Math.round(fermo / 1000)}s, ultima fase: ${fase}`);
}, 30e3);

client.initialize();
loop();
process.on('SIGTERM', async () => { pronto = false; await statoWorker({ errore: 'fermato' }); process.exit(0); });
