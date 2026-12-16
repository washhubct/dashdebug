// Widget iPhone della dashboard: numeri di oggi di Lungomare, solo aggregati (mai nomi, targhe, telefoni).
// GET senza autenticazione: il widget non può tenere chiavi. Stesso conto di renderCassa (js/moduli/cassa.js)
// e di updateSospBadge (js/moduli/sospesi.js): se cambiano quelli, va riallineato questo.
// Le differenze di cassa le scrive il Mac Mini in `widget/differenzeCassa` (scripts/widget-differenze.mjs).
import { onRequest } from 'firebase-functions/v2/https'
import { getFirestore } from 'firebase-admin/firestore'

const REGION = 'europe-west1'
const SEDE = 'lungomare'
const CACHE_MS = 60_000

type Doc = FirebaseFirestore.DocumentData & { _id: string }
const pNum = (v: unknown): number => {
  if (typeof v === 'number') return v
  if (!v) return 0
  let t = String(v).replace(/[€\s]/g, '')
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.')
  return Number(t) || 0
}
const su = (v: unknown) => String(v || '').toUpperCase()
const cent = (v: unknown) => Math.round(pNum(v) * 100)
const diSede = (d: FirebaseFirestore.DocumentData) => (d.sedeId || SEDE) === SEDE

// Data e ora di Roma, con lo scarto dal fuso (+01:00 / +02:00)
function adessoRoma() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  }).formatToParts(new Date()).map(x => [x.type, x.value]))
  const scarto = (p.timeZoneName || 'GMT+01:00').replace('GMT', '') || '+00:00'
  const data = `${p.year}-${p.month}-${p.day}`
  return { data, iso: `${data}T${p.hour}:${p.minute}:${p.second}${scarto}` }
}

export async function calcolaWidget() {
  const db = getFirestore()
  const { data, iso } = adessoRoma()
  const ita = data.split('-').reverse().join('/')
  const leggi = async (q: FirebaseFirestore.Query): Promise<Doc[]> => (await q.get()).docs.map(d => ({ ...d.data(), _id: d.id }))
  const c = (n: string) => db.collection(n)

  const [pren, tap, giorn, pnIso, pnIta, sospTutti, manuali, prenSosp, tapOut, diffDoc] = await Promise.all([
    leggi(c('prenotazioni').where('dataPren', '==', data)),
    leggi(c('tappezzeria').where('dataOut', '==', ita)),
    leggi(c('giornalieri').where('dataOut', '==', data)),
    leggi(c('primaNota').where('dataISO', '==', data)),
    leggi(c('primaNota').where('DATA', '==', ita)),
    leggi(c('sospesi')),
    leggi(c('incassiManuali').where('dataISO', '==', data)),
    leggi(c('prenotazioni').where('saldo', '==', 'SOSPESO')),
    leggi(c('tappezzeria').where('status', '==', 'OUT')),
    db.doc('widget/differenzeCassa').get(),
  ])

  // Record storici dei sospesi: come buildSospesiArray, solo i doc il cui id non comincia per PREN-/TAP-
  const sosp = sospTutti.filter(s => !s._id.startsWith('PREN-') && !s._id.startsWith('TAP-') && diSede(s))
  const origini = new Set(sosp.filter(s => s.origineSid).map(s => String(s.origineSid)))
  const giaInSospesi = new Set(sosp.filter(s => s.pagato && s.origineSid).map(s => String(s.origineSid)))

  let eC = 0, eP = 0, eB = 0
  const entra = (importo: unknown, mod: string) => {
    const v = cent(importo)
    if (mod === 'CONTANTI') eC += v
    else if (mod === 'POS') eP += v
    else if (mod === 'BONIFICO') eB += v
  }
  const prenOggi = pren.filter(diSede)
  for (const p of prenOggi) {
    if (p.saldo === 'SOSPESO' || p.saldato !== 'SI') continue
    if (giaInSospesi.has('PREN-' + p._id)) continue
    entra(p.prezzo, p.saldo)
  }
  for (const t of tap.filter(diSede)) {
    if (t.status !== 'OUT' || giaInSospesi.has('TAP-' + t._id)) continue
    entra(t.prezzo, su(t.pagamento))   // SOSPESO/FATTURATO non sono incasso
  }
  for (const g of giorn.filter(diSede)) if (g.status === 'OUT') entra(g.prezzoFinale, g.pagamento)
  const pn = new Map<string, Doc>()
  for (const r of [...pnIso, ...pnIta]) pn.set(r._id, r)
  for (const r of pn.values()) {
    if (!diSede(r)) continue
    const entrata = pNum(r.ENTRATA || r.Entrata || 0)
    const adOre = su(r['PRIMANOTA CLIENTI/FORNITORI']) === 'AD ORE' || su(r.Descrizione || r.DESCRIZIONE).includes('AD ORE')
    if (su(r['CENTRO DI COSTO'] || r.Categoria) === 'PARCHEGGIO' && !adOre && entrata > 0) entra(entrata, su(r["MODALITA'"] || r.Modalita))
  }
  for (const s of sosp) {
    if (!s.pagato || s.dataPagamento !== ita) continue
    const mod = su(s.modPagamento)
    entra(s.importo, mod === 'FATTURA' ? 'BONIFICO' : mod)
  }
  for (const i of manuali.filter(diSede)) entra(i.importo, su(i.metodo))

  // Prenotazioni di oggi: fuori no-show e disdette. «Da fare» = non ancora saldate né messe a sospeso.
  const valide = prenOggi.filter(p => p.stato !== 'NO_SHOW' && p.stato !== 'DISDETTA')
  const saldate = valide.filter(p => p.saldato === 'SI').length
  const chiuse = valide.filter(p => p.saldato === 'SI' || p.saldo === 'SOSPESO' || p.saldo === 'FATTURATO').length

  // Sospesi aperti: non pagati e non fatturati (il numero del bollino nel menu)
  let nSosp = 0, impSosp = 0
  for (const s of sosp) if (!s.pagato && !s.fatturato) { nSosp++; impSosp += cent(s.importo) }
  for (const p of prenSosp.filter(diSede)) {
    if (origini.has('PREN-' + p._id) || p.ficDocId || p.ficNumero) continue
    nSosp++; impSosp += cent(p.prezzo)
  }
  for (const t of tapOut.filter(diSede)) {
    if (t.pagamento !== 'SOSPESO' || origini.has('TAP-' + t._id) || t.ficDocId || t.ficNumero) continue
    nSosp++; impSosp += cent(t.prezzo)
  }

  const diff = diffDoc.exists ? (diffDoc.data()?.differenze || []) : []
  return {
    versione: 1,
    data,
    aggiornatoIl: iso,
    incasso: { totaleCent: eC + eP + eB, contantiCent: eC, posCent: eP, bonificoCent: eB },
    prenotazioni: { totale: valide.length, saldate, daFare: valide.length - chiuse },
    sospesi: { numero: nSosp, importoCent: impSosp },
    differenzeCassa: (diff as Array<Record<string, unknown>>)
      .map(d => ({ giorno: String(d.giorno), tipo: d.tipo === 'pos' ? 'pos' : 'contanti', importoCent: Math.round(Number(d.importoCent) || 0) }))
      .sort((a, b) => a.giorno.localeCompare(b.giorno)),
  }
}

let memo: { quando: number; corpo: string } | null = null
let inCorso: Promise<string> | null = null

export const widgetOggi = onRequest({ region: REGION, cors: true, maxInstances: 2, concurrency: 80, memory: '256MiB' }, async (req, res) => {
  if (req.method !== 'GET') { res.status(405).send(''); return }
  try {
    if (!memo || Date.now() - memo.quando > CACHE_MS) {
      inCorso = inCorso || calcolaWidget().then(j => JSON.stringify(j)).finally(() => { inCorso = null })
      memo = { quando: Date.now(), corpo: await inCorso }
    }
    res.set('Cache-Control', 'public, max-age=60').type('application/json').send(memo.corpo)
  } catch (e) {
    console.error('widgetOggi', (e as Error)?.message)
    res.status(503).set('Cache-Control', 'no-store').json({ versione: 1, errore: 'dati non disponibili' })
  }
})
