// ─── Controllo di cassa dei CONTANTI di Lungomare (Mac Mini) ───
// Confronta «Entrate contanti» di Incasso Giornaliero (stessa logica di renderCassa in js/moduli/cassa.js, senza il
// filtro dei giorni passati) con quello che la cassa automatica VNE ha davvero incassato, pagamento per pagamento.
// Sola lettura su Firestore e sulla cassa (bridge GET /polling/<id>): non corregge niente, i dati li corregge Skippa.
// Il POS contro SumUp lo fa Jarvis (18:25): questo script gli passa i contanti, il messaggio a Skippa resta uno solo.
//
// Uso:  node scripts/controllo-cassa.mjs               → oggi + ieri + i giorni ancora aperti
//       node scripts/controllo-cassa.mjs 2026-12-04    → un giorno
//       node scripts/controllo-cassa.mjs 2026-12-01 2026-12-15 → un intervallo
// Salva ~/Archivio-WashHub/controllo-cassa/AAAA-MM-GG.json (un file per giorno controllato) e aperte.json (le
// differenze aperte: si chiudono solo quando i due numeri tornano uguali). Richiede GOOGLE_APPLICATION_CREDENTIALS.
// Oggi è una giornata ancora in corso: se non torna si scrive «non verificato», non differenza; la differenza si apre
// dal giorno dopo, quando viene ricontrollata come ieri.
// Lanciato ogni sera alle 18:15 da launchd (~/Library/LaunchAgents/it.washhub.controllo-cassa.plist).
// Il bridge risponde solo in LAN: dal Mac Mini si passa da Tailscale (BRIDGE_BASE); certificato del bridge fissato.
import admin from 'firebase-admin'
import https from 'node:https'
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SEDE = 'lungomare'
const DIR = join(homedir(), 'Archivio-WashHub', 'controllo-cassa')
const BRIDGE_BASE = (process.env.BRIDGE_BASE || 'https://washhub-pi:8765').replace(/\/$/, '')
// Il bridge ha un certificato self-signed fatto per l'indirizzo LAN: ci si fida solo di QUEL certificato (copia in
// ~/.config/washhub/bridge-cassa.pem), non di uno qualsiasi. Il nome non si controlla perché qui si passa da Tailscale.
const BRIDGE_CERT_FILE = process.env.BRIDGE_CERT || join(homedir(), '.config', 'washhub', 'bridge-cassa.pem')
if (!existsSync(BRIDGE_CERT_FILE)) { console.error(`Manca il certificato del bridge (${BRIDGE_CERT_FILE}): controllo non eseguito`); process.exit(1) }
const BRIDGE_CERT = readFileSync(BRIDGE_CERT_FILE)
const JARVIS = process.env.JARVIS_URL || 'http://127.0.0.1:3100/api/cassa/contanti'

admin.initializeApp({ credential: admin.credential.applicationDefault(), projectId: 'dashboard-washhub' })
const db = admin.firestore()

const pNum = v => { if (typeof v === 'number') return v; if (!v) return 0; let t = String(v).replace(/[€\s]/g, ''); if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.'); return Number(t) || 0 }
const su = v => String(v || '').toUpperCase()
const cent = v => Math.round(pNum(v) * 100)
const giornoRoma = d => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' })
const oraRoma = ms => new Date(ms).toLocaleTimeString('it-IT', { timeZone: 'Europe/Rome', hour: '2-digit', minute: '2-digit' })
const leggi = async (c, campo, v) => (await db.collection(c).where(campo, '==', v).get()).docs.map(d => ({ _id: d.id, ...d.data() }))

// Righe in contanti di un giorno, come le somma renderCassa
async function contantiDashboard(g, giaInSospesi) {
  const ita = g.split('-').reverse().join('/'), righe = []
  const metti = (r, voce, chi, importo, mod) => {
    if (r.sedeId !== SEDE || mod !== 'CONTANTI') return
    righe.push({ voce, chi: String(chi || ''), cent: cent(importo), via: r.pagamentoVia || '', idVNE: String(r.idVNE || '') })
  }
  for (const p of await leggi('prenotazioni', 'dataPren', g)) if (p.saldo !== 'SOSPESO' && p.saldato === 'SI' && !giaInSospesi.has('PREN-' + p._id)) metti(p, 'lavaggio', p.cliente, p.prezzo, p.saldo)
  for (const t of await leggi('tappezzeria', 'dataOut', ita)) if (t.status === 'OUT' && !giaInSospesi.has('TAP-' + t._id)) metti(t, 'tappezzeria', t.cliente, t.prezzo, su(t.pagamento))
  for (const x of await leggi('giornalieri', 'dataOut', g)) if (x.status === 'OUT') metti(x, 'parcheggio a ore', x.targa || x.cliente, x.prezzoFinale, x.pagamento)
  const pn = new Map(); for (const r of [...await leggi('primaNota', 'dataISO', g), ...await leggi('primaNota', 'DATA', ita)]) pn.set(r._id, r)
  for (const r of pn.values()) {
    const entrata = pNum(r.ENTRATA || r.Entrata || 0)
    const adOre = su(r['PRIMANOTA CLIENTI/FORNITORI']) === 'AD ORE' || su(r.Descrizione || r.DESCRIZIONE).includes('AD ORE')
    if (su(r['CENTRO DI COSTO'] || r.Categoria) === 'PARCHEGGIO' && !adOre && entrata > 0) metti(r, 'abbonamento', r.Descrizione, entrata, su(r["MODALITA'"] || r.Modalita))
  }
  for (const s of await leggi('sospesi', 'dataPagamento', ita)) if (s.pagato && !s._id.startsWith('PREN-') && !s._id.startsWith('TAP-')) metti(s, 'incasso sospesi', `${s.cliente} (del ${s.data || '?'})`, s.importo, su(s.modPagamento))
  for (const i of await leggi('incassiManuali', 'dataISO', g)) metti(i, 'incasso manuale', i.descrizione || i.nota, i.importo, su(i.metodo))
  return righe
}

// Esito di un pagamento chiesto alla cassa (comando VNE tipo 2, sola lettura)
function vnePagamento(id, token) {
  return new Promise(resolve => {
    const req = https.request(`${BRIDGE_BASE}/polling/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${token}` }, ca: BRIDGE_CERT, checkServerIdentity: () => undefined, timeout: 15000 }, res => {
      let b = ''; res.on('data', c => { b += c }); res.on('end', () => {
        try { const j = JSON.parse(b); const d = j.payment_details || j; resolve(res.statusCode === 200 && d.status ? d : { errore: `HTTP ${res.statusCode}${j.error ? ' ' + j.error : ''}` }) }
        catch { resolve({ errore: `HTTP ${res.statusCode}` }) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', e => resolve({ errore: e.message })); req.end()
  })
}

async function controllaGiorno(g, giaInSospesi, token, inCorso = false) {
  const righe = await contantiDashboard(g, giaInSospesi), indiziate = [], nonVerificato = []
  const eur = c => (c / 100).toFixed(2).replace('.', ',')
  const desc = rr => rr.map(r => `${r.voce} ${r.chi} ${eur(r.cent)}`).join(' + ')
  const perId = new Map(); for (const r of righe) if (r.idVNE) (perId.get(r.idVNE) || perId.set(r.idVNE, []).get(r.idVNE)).push(r)
  let vne = 0
  for (const [id, rr] of perId) {
    const d = await vnePagamento(id, token); await new Promise(r => setTimeout(r, 300))
    if (d.errore) { nonVerificato.push(`pagamento VNE ${id}: la cassa non risponde (${d.errore}) → ${desc(rr)}`); continue }
    // completed: incassato l'importo chiesto. partial: inserito meno resto. Annullato/restituito: solo il non restituito.
    const incassato = d.status === 'completed' ? d.amount : d.status === 'partial' ? (d.inserted || 0) - (d.rest || 0) : (d.not_returned || 0)
    if (d.status !== 'completed') indiziate.push(`pagamento in cassa non completato (${d.status}, id ${id}), da guardare: ${desc(rr)}`)
    vne += incassato
    const dash = rr.reduce((t, r) => t + r.cent, 0), quando = Number(id) > 1e12 ? `${giornoRoma(new Date(Number(id)))} ${oraRoma(Number(id))}` : '?'
    if (dash !== incassato) indiziate.push(`cassa ${eur(incassato)} (${d.status}, ${quando}), dashboard ${eur(dash)}: ${desc(rr)}`)
    else if (Number(id) > 1e12 && giornoRoma(new Date(Number(id))) !== g) indiziate.push(`pagato in cassa il ${quando} ma in dashboard su questo giorno: ${desc(rr)}`)
  }
  // Contanti che non passano dalla cassa automatica: contati a parte, la VNE non può confermarli
  const aMano = righe.filter(r => !r.idVNE && r.cent)
  for (const r of aMano) indiziate.push(`contanti senza pagamento in cassa (${r.via || 'segnato a mano'}): ${desc([r])}`)
  const dashboard = righe.reduce((t, r) => t + r.cent, 0)
  if (inCorso && (dashboard !== vne || indiziate.length)) nonVerificato.push(`giornata ancora aperta alle ${oraRoma(Date.now())}: per ora dashboard ${eur(dashboard)}, cassa ${eur(vne)}; si ricontrolla domani`)
  return { giorno: g, sede: 'Lungomare', vne: vne / 100, dashboard: dashboard / 100, contantiAMano: aMano.reduce((t, r) => t + r.cent, 0) / 100, differenza: (dashboard - vne) / 100, inCorso, combacia: dashboard === vne && !nonVerificato.length, verificato: !nonVerificato.length, indiziate, nonVerificato, righe: righe.length, controllatoIl: new Date().toISOString() }
}

const args = process.argv.slice(2).filter(a => /^\d{4}-\d{2}-\d{2}$/.test(a))
mkdirSync(DIR, { recursive: true })
const fileAperte = join(DIR, 'aperte.json')
const aperte = existsSync(fileAperte) ? JSON.parse(readFileSync(fileAperte, 'utf8')) : {}
let giorni
if (args.length === 2) { giorni = []; for (let d = new Date(args[0] + 'T12:00:00Z'); d <= new Date(args[1] + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) giorni.push(d.toISOString().slice(0, 10)) }
else if (args.length === 1) giorni = [args[0]]
else giorni = [giornoRoma(new Date(Date.now() - 24 * 3600 * 1000)), giornoRoma(new Date())]
giorni = [...new Set([...Object.keys(aperte), ...giorni])].sort()

const cfg = (await db.doc('config/cassaAutomatica').get()).data() || {}
if (!cfg.bridgeToken) { console.error('config/cassaAutomatica senza bridgeToken: controllo non eseguito'); process.exit(1) }
const giaInSospesi = new Set((await leggi('sospesi', 'sedeId', SEDE)).filter(s => s.pagato && s.origineSid && !s._id.startsWith('PREN-') && !s._id.startsWith('TAP-')).map(s => s.origineSid))

const esiti = []
for (const g of giorni) {
  const r = await controllaGiorno(g, giaInSospesi, cfg.bridgeToken, g === giornoRoma(new Date()))
  writeFileSync(join(DIR, `${g}.json`), JSON.stringify(r, null, 1))
  // Si chiude solo se i numeri tornano e la cassa ha risposto su tutto; se la cassa non risponde lo stato resta com'era
  if (r.combacia) { if (aperte[g]) r.risolta = true; delete aperte[g] }
  else if (r.verificato || aperte[g]) aperte[g] = { dal: aperte[g]?.dal || r.controllatoIl, vne: r.vne, dashboard: r.dashboard, differenza: r.differenza, indiziate: r.indiziate, nonVerificato: r.nonVerificato }
  esiti.push(r)
  console.log(`${g} | VNE ${r.vne.toFixed(2)} | dashboard ${r.dashboard.toFixed(2)} | differenza ${r.differenza.toFixed(2)}${r.verificato ? '' : r.inCorso ? ' | giornata in corso, non verificato' : ' | CASSA NON RAGGIUNTA, giorno non verificato'}${r.risolta ? ' | RISOLTA' : ''}`)
  for (const n of [...r.indiziate, ...r.nonVerificato]) console.log('    ' + n)
}
writeFileSync(fileAperte, JSON.stringify(aperte, null, 1))

// Passa il quadro a Jarvis, che lo unisce al POS nel messaggio unico a Skippa. Se Jarvis non lo riceve restano i file.
try {
  const r = await fetch(JARVIS, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sede: 'Lungomare', controllati: esiti, aperte }), signal: AbortSignal.timeout(15000) })
  console.log(r.ok ? 'Jarvis: ricevuto' : `Jarvis: non ricevuto (HTTP ${r.status})`)
} catch (e) { console.log(`Jarvis: non raggiunto (${e.message})`) }
process.exit(0)
