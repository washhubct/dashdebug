import { onSchedule } from 'firebase-functions/v2/scheduler'
import { getFirestore } from 'firebase-admin/firestore'

// ═══════════════════════════════════════════════════════════════════
// PROMEMORIA SCADENZA ABBONAMENTO PARCHEGGIO (Guido 15/12/2026)
// Ogni mattina alle 10: a chi ha l'abbonamento che scade entro `giorniPrima` giorni (default 3)
// parte un WhatsApp di promemoria dal worker del Mac Mini (whatsappCoda, priorità 10).
// A regime arriva 3 giorni prima; la finestra 0–3 recupera i giorni in cui la function non è girata.
// Un solo messaggio per abbonamento e scadenza (abbPromemoriaInviati/{id}_{scadenza}): dopo il
// rinnovo la scadenza cambia e il giro successivo riparte da solo.
// Niente nome nel saluto di default: in anagrafica è spesso "cognome nome" (il testo in config può usare {nome}).
// Esclusi: disdetti, abbonati "a conto" (contoId), numeri non cellulari.
// Spegnimento/testo: config/promemoriaAbbonamenti { attivo: false, giorniPrima, testo, testoOggi }.
// ═══════════════════════════════════════════════════════════════════
const REGION = 'europe-west1'
const TZ = 'Europe/Rome'
const TESTO_PROMEMORIA_ABB = 'Ciao 👋 ti ricordiamo che il tuo abbonamento parcheggio al Wash Hub scade il {data}.\n\nPuoi rinnovarlo in cassa quando passi. Se hai già rinnovato, ignora pure questo messaggio.\n\nA presto,\nStaff Wash Hub'
const TESTO_PROMEMORIA_ABB_OGGI = 'Ciao 👋 ti ricordiamo che il tuo abbonamento parcheggio al Wash Hub scade oggi ({data}).\n\nPuoi rinnovarlo in cassa quando passi. Se hai già rinnovato, ignora pure questo messaggio.\n\nA presto,\nStaff Wash Hub'

function cellulare(raw: unknown): string | null {
  let d = String(raw ?? '').replace(/\D/g, '')
  if (d.startsWith('0039')) d = d.slice(4)
  if (d.startsWith('39') && d.length > 10) d = d.slice(2)
  return /^3\d{8,9}$/.test(d) ? d : null
}

// "DD/MM/YYYY" → giorni da oggi (ora di Roma) alla scadenza; null se la data non si legge
function giorniAllaScadenza(scadenza: unknown): { gg: number; iso: string } | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(scadenza ?? '').trim())
  if (!m) return null
  const [y, mo, d] = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()).split('-').map(Number)
  const gg = Math.round((Date.UTC(+m[3], +m[2] - 1, +m[1]) - Date.UTC(y, mo - 1, d)) / 86_400_000)
  return { gg, iso: `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` }
}

export const promemoriaAbbonamenti = onSchedule({ schedule: '0 10 * * *', timeZone: TZ, region: REGION }, async () => {
  const db = getFirestore()
  const cfg = (await db.doc('config/promemoriaAbbonamenti').get()).data() || {}
  if (cfg.attivo === false) { console.log('promemoria abbonamenti spento'); return }
  const giorniPrima = Number.isFinite(Number(cfg.giorniPrima)) ? Math.max(0, Number(cfg.giorniPrima)) : 3
  const snap = await db.collection('abbonamenti').get()
  let accodati = 0, saltati = 0
  for (const doc of snap.docs) {
    const a = doc.data()
    if (a.DISDETTO === 'SI' || a.contoId) continue
    const s = giorniAllaScadenza(a['SCADENZA ABBONAMENTO'])
    if (!s || s.gg < 0 || s.gg > giorniPrima) continue
    const tel = cellulare(a['NUMERO CELL.'])
    if (!tel) { saltati++; console.log('senza cellulare valido:', doc.id, a['NOME E COGNOME']); continue }
    const invRef = db.doc(`abbPromemoriaInviati/${doc.id}_${s.iso}`)
    const nomeRaw = String(a['NOME E COGNOME'] || '').trim()
    const primo = nomeRaw.split(/\s+/)[0] || ''
    const nome = primo ? primo[0].toUpperCase() + primo.slice(1).toLowerCase() : ''
    const modello = s.gg === 0 ? String(cfg.testoOggi || TESTO_PROMEMORIA_ABB_OGGI) : String(cfg.testo || TESTO_PROMEMORIA_ABB)
    const testo = modello.replace(/\{nome\}/g, nome).replace(/\{data\}/g, String(a['SCADENZA ABBONAMENTO']).trim()).replace(/Ciao\s+👋/, 'Ciao 👋')
    // create() fallisce se il promemoria per questa scadenza esiste già: niente doppi anche con due giri insieme
    try { await invRef.create({ abbonamentoId: doc.id, scadenza: s.iso, telefono: tel, nome: nomeRaw, tipo: 'in-scadenza', giorniPrima: s.gg, creato: Date.now() }) } catch { continue }
    await db.collection('whatsappCoda').add({
      telefono: tel, clienteId: null, nome: nomeRaw, testo, stato: 'in_coda', priorita: 10,
      tipo: 'promemoriaAbbonamento', campagnaId: 'promemoria-abbonamento', segmento: 'abbonati', template: 'scadenza-abbonamento',
      operatore: 'sistema', refId: `abbonamenti:${doc.id}`, creato: Date.now(), sedeId: a.sedeId || 'lungomare',
    })
    accodati++
  }
  console.log(`promemoria abbonamenti: ${accodati} accodati, ${saltati} senza cellulare`)
})
