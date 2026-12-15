import { onSchedule } from 'firebase-functions/v2/scheduler'
import { onCall, HttpsError } from 'firebase-functions/v2/https'
import { telegram, TELEGRAM_BOT_TOKEN } from './telegram'
import { getFirestore, FieldValue } from 'firebase-admin/firestore'

// ═══════════════════════════════════════════════════════════════════
// METEO → SEMAFORO GIORNATA (Guido, 27/09/2026)
//
// Un autolavaggio con la pioggia chiude o lavora ridotto. Ogni sera alle 22:00 la
// previsione Open-Meteo del giorno dopo (fascia di apertura) diventa un semaforo per
// sede, salvato in `meteoGiornata/{sede}_{data}` e mandato su Telegram al gruppo
// "Wash Hub Meteo" (Guido + Skippa). Alle 06:00 ricontrollo: avviso solo se il livello
// cambia. Alle 21:05 verifica: pioggia reale + incasso Prima Nota della giornata, per
// tarare le soglie. FASE DI TARATURA: nessun blocco prenotazioni, nessun messaggio ai
// dipendenti (config.telegram.inviaDipendenti=false) finché Guido non decide.
//
// Soglie iniziali dai dati Lungomare ago 2025–set 2026 (343 giorni feriali, incasso
// relativo alla mediana asciutta dello stesso giorno della settimana):
//   asciutto 96% · 0.1–2 mm 79% · 2–8 mm 28% · >8 mm 15%
//   ore pioggia 1–3 79% · 4–7 57% · ≥8 14% · asciutto ma domani >2 mm 80%
// ═══════════════════════════════════════════════════════════════════

const REGION = 'europe-west1'
const TZ = 'Europe/Rome'

type Livello = 'VERDE' | 'GIALLO' | 'ARANCIO' | 'ROSSO'
const EMOJI: Record<Livello, string> = { VERDE: '🟢', GIALLO: '🟡', ARANCIO: '🟠', ROSSO: '🔴' }
const LABEL: Record<Livello, string> = { VERDE: 'NORMALE', GIALLO: 'RIDOTTO LEGGERO', ARANCIO: 'RIDOTTO', ROSSO: 'CHIUSO' }

interface SedeCfg { nome: string; lat: number; lon: number; attivo: boolean }
interface Cfg {
  sedi: Record<string, SedeCfg>
  oraApertura: number; oraChiusura: number
  soglie: { rosso: { mm: number; ore: number }; arancio: { mm: number; ore: number }; giallo: { mm: number; ore: number; nuvole: number; dopoMm: number }; seguito: { autoMax: number; quotaFonti: number } }
  telegram: { chatProposta: string; chatDipendenti: string; inviaDipendenti: boolean }
  personale: { min: number; max: number; giorniOrganico: number; capacitaPercentile: number; giorniStorico: number; datiDal: string; oreTappezzeriaGiorno: number; oreGiornata: number; giorniLavorativiMese: number; tendenzaGiorni: number; tendenzaStessoGiorno: number; tendenzaFinestra: number; tendenzaMin: number; tendenzaMax: number; fissi: { nome: string; sedeId: string; costoMese: number; dal: string; assenze?: { dal: string; al: string; motivo?: string }[] }[] }
}
const CFG_DEFAULT: Cfg = {
  sedi: {
    lungomare: { nome: 'Lungomare', lat: 37.5275, lon: 15.1145, attivo: true },
    'paesi-etnei': { nome: 'Paesi Etnei', lat: 37.5665, lon: 15.1002, attivo: true },   // Via Galileo Galilei 28 (Lukoil), San Giovanni La Punta
  },
  oraApertura: 7, oraChiusura: 19,
  // Soglie ritarate il 02/12/2026 sulle 56 giornate 28/09–01/12 (Guido: "giornata da chiusura e hai dato giallo").
  // Con le vecchie (rosso 8 mm/8 h, arancio 2 mm/4 h) le giornate arancioni finivano con 0–4 auto: erano chiusure.
  // Con queste il rosso prende 8 chiusure su 8 (prima 2) e nessuna giornata normale diventa arancio o rosso al mattino.
  // seguito: il giorno dopo una giornata ferma (≤ autoMax auto, non verde) il maltempo che continua pesa un livello in più
  // se almeno quotaFonti dei modelli dà pioggia (20/10, 21/10, 06/11, 01/12: 0–3 auto con previsioni da "ridotto").
  soglie: { rosso: { mm: 2, ore: 4 }, arancio: { mm: 0.3, ore: 2 }, giallo: { mm: 0.1, ore: 1, nuvole: 70, dopoMm: 2 }, seguito: { autoMax: 5, quotaFonti: 0.4 } },
  telegram: { chatProposta: '', chatDipendenti: '', inviaDipendenti: false },
  // Consiglio personale: capacità = auto/persona all'80° percentile delle giornate asciutte ("quanto lava una persona quando c'è lavoro")
  // Tappezzeria: ogni lavoro in lavorazione occupa una persona ~2.5 h/giorno (stima da tarare: nei dati i giorni con
  // tappezzerie hanno 1 persona in più; ogni lavoro dura 3 giorni mediani)
  // Fissi: dipendenti a stipendio mensile, sempre presenti anche se non registrati nelle presenze giornaliere
  // (configurati in config/meteo.personale.fissi, non qui). Turno unico: tutti iniziano insieme.
  // Tetto del consiglio = organico reale: il massimo di persone al lavoro nello stesso giorno negli ultimi giorniOrganico
  // giorni (presenze + fissi). Inutile consigliare 7 persone se in squadra sono 5 (Guido 13/11). `max` resta il limite assoluto.
  // Tendenza (29/11): lo storico di un anno non vede la stagione né un periodo fiacco (nov 2026: 19 auto nei giorni verdi
  // contro 29 dell'anno) e consigliava sempre tutto l'organico. Le auto attese si moltiplicano per quanto il periodo sta
  // rendendo rispetto allo storico: media tra gli ultimi tendenzaGiorni giorni lavorati e gli ultimi tendenzaStessoGiorno
  // stessi giorni della settimana (il sabato tiene anche quando i feriali calano). Sui 54 giorni 28/09–28/11:
  // errore medio 8,6 → 5,8 auto, persone-giorno di troppo 63 → 30.
  // datiDal (Guido 29/11): si impara solo dalle giornate da quando il meteo è attivo (28/09/2026), con previsione, presenze,
  // auto e tappezzerie misurate dal sistema; le giornate ricostruite a ritroso (ago 2025–set 2026) restano fuori.
  // Sulle 21 giornate 05–28/11: errore medio 5,6 → 4,4 auto rispetto allo storico di un anno.
  personale: { min: 2, max: 7, giorniOrganico: 30, capacitaPercentile: 0.8, giorniStorico: 365, datiDal: '2026-09-28', oreTappezzeriaGiorno: 2.5, oreGiornata: 8, giorniLavorativiMese: 26, tendenzaGiorni: 18, tendenzaStessoGiorno: 5, tendenzaFinestra: 60, tendenzaMin: 0.5, tendenzaMax: 1.3, fissi: [] },
}

async function getCfg(): Promise<Cfg> {
  const db = getFirestore()
  const ref = db.doc('config/meteo')
  const snap = await ref.get()
  if (!snap.exists) { await ref.set(CFG_DEFAULT); return CFG_DEFAULT }
  const d = snap.data() as Partial<Cfg>
  return { ...CFG_DEFAULT, ...d, sedi: { ...CFG_DEFAULT.sedi, ...(d.sedi || {}) }, soglie: { ...CFG_DEFAULT.soglie, ...(d.soglie || {}) }, telegram: { ...CFG_DEFAULT.telegram, ...(d.telegram || {}) }, personale: { ...CFG_DEFAULT.personale, ...(d.personale || {}) } }
}

const giornoRome = (offset: number) => new Date(Date.now() + offset * 86400000).toLocaleDateString('en-CA', { timeZone: TZ })
const GIORNI = ['dom', 'lun', 'mar', 'mer', 'gio', 'ven', 'sab']
const fmtData = (iso: string) => { const d = new Date(iso + 'T12:00:00Z'); return `${GIORNI[d.getUTCDay()]} ${iso.slice(8, 10)}/${iso.slice(5, 7)}` }
// Fisso al lavoro in quel giorno: dopo `dal` e fuori dai periodi di assenza (ferie, malattia: config/meteo.personale.fissi[].assenze)
const fissoPresente = (f: Cfg['personale']['fissi'][number], sedeId: string | undefined, data: string | undefined) =>
  !!data && f.sedeId === sedeId && data >= f.dal && !(f.assenze || []).some(a => data >= a.dal && data <= a.al)
const isDomenica = (iso: string) => new Date(iso + 'T12:00:00Z').getUTCDay() === 0

interface Ora { h: number; mm: number; prob: number | null; nuvole: number; wc: number; temp: number; vento: number }
interface Sintesi {
  data: string; mm: number; ore: number; probMax: number; probMedia: number; nuvole: number; tmax: number; ventoMax: number
  mmGiorno: number; dopoMm: number; dopoOre: number; orePioggia: number[]; orario: Ora[]; wcPrevalente: number
  cielo?: Cielo
  parziale?: boolean   // la fonte non copre le ore già passate: mmGiorno incompleto, fuori dalla mediana delle 24h
}

// Cielo per fascia (Guido 10/11: "verde con cielo coperto"). Il semaforo resta sulla pioggia — nei dati Lungomare
// le giornate asciutte e nuvolose incassano come le serene — ma la media del giorno nasconde una mattina grigia.
interface Cielo { mattina: number; pomeriggio: number; testo: string }
const CIELO: [number, string, string][] = [[25, '☀️', 'sereno'], [55, '🌤️', 'poco nuvoloso'], [80, '⛅', 'nuvoloso'], [101, '☁️', 'coperto']]
const cieloCat = (n: number) => CIELO.find(([max]) => n < max) || CIELO[3]
function cielo(orario: { h: number; nuvole: number }[]): Cielo {
  const media = (a: number[]) => Math.round(a.reduce((x, y) => x + y, 0) / (a.length || 1))
  const mattina = media(orario.filter(o => o.h < 13).map(o => o.nuvole)), pomeriggio = media(orario.filter(o => o.h >= 13).map(o => o.nuvole))
  const [, em, tm] = cieloCat(mattina), [, ep, tp] = cieloCat(pomeriggio)
  return { mattina, pomeriggio, testo: tm === tp ? `${em} ${tm} tutto il giorno` : `${em} ${tm} la mattina, ${ep} ${tp} il pomeriggio` }
}

// ── Fonti: più modelli indipendenti, mai un solo meteo (Guido 27/09). Tutte gratuite, senza chiave. ──
type FonteId = 'best_match' | 'italia_meteo_arpae_icon_2i' | 'ecmwf_ifs025' | 'icon_seamless' | 'gfs_seamless' | 'meteofrance_seamless' | 'ukmo_seamless' | 'metno'
// 3B Meteo/ilMeteo non hanno API gratuite: ItaliaMeteo ICON-2I (ARPAE, 2 km) è il modello ufficiale italiano.
const FONTI: Record<FonteId, string> = { best_match: 'Open-Meteo', italia_meteo_arpae_icon_2i: 'ItaliaMeteo', ecmwf_ifs025: 'ECMWF', icon_seamless: 'ICON', gfs_seamless: 'GFS', meteofrance_seamless: 'MétéoFr', ukmo_seamless: 'UKMO', metno: 'MET.no' }
const OM_MODELS: FonteId[] = ['best_match', 'italia_meteo_arpae_icon_2i', 'ecmwf_ifs025', 'icon_seamless', 'gfs_seamless', 'meteofrance_seamless', 'ukmo_seamless']

const r1 = (n: number) => Math.round(n * 10) / 10
const mediana = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0 }

function sintesi(data: string, cfg: Cfg, giorno: Ora[], dopo: Ora[]): Sintesi {
  const orario = giorno.filter(o => o.h >= cfg.oraApertura && o.h < cfg.oraChiusura)
  const conProb = orario.filter(o => o.prob != null)
  const wcCount: Record<number, number> = {}; orario.forEach(o => { wcCount[o.wc] = (wcCount[o.wc] || 0) + 1 })
  return {
    data,
    mm: r1(orario.reduce((s, o) => s + o.mm, 0)),
    ore: orario.filter(o => o.mm >= 0.1).length,
    probMax: conProb.length ? Math.max(...conProb.map(o => o.prob as number)) : 0,
    probMedia: conProb.length ? Math.round(conProb.reduce((s, o) => s + (o.prob as number), 0) / conProb.length) : 0,
    nuvole: Math.round(orario.reduce((s, o) => s + o.nuvole, 0) / (orario.length || 1)),
    tmax: Math.round(Math.max(-99, ...orario.map(o => o.temp))),
    ventoMax: Math.round(Math.max(0, ...orario.map(o => o.vento))),
    mmGiorno: r1(giorno.reduce((s, o) => s + o.mm, 0)),
    dopoMm: r1(dopo.reduce((s, o) => s + o.mm, 0)),
    dopoOre: dopo.filter(o => o.mm >= 0.1).length,
    orePioggia: orario.filter(o => o.mm >= 0.1).map(o => o.h),
    orario,
    wcPrevalente: Number(Object.entries(wcCount).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0),
    cielo: cielo(orario),
  }
}

const giornoPrima = (iso: string) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10) }
const giornoDopo = (iso: string) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10) }

// Open-Meteo: un'unica chiamata con più modelli (variabili suffissate _modello). reale=true → analisi dei giorni passati
async function fontiOpenMeteo(sede: SedeCfg, cfg: Cfg, data: string, reale = false): Promise<Partial<Record<FonteId, Sintesi>>> {
  const models = reale ? ['best_match'] : OM_MODELS
  const p = new URLSearchParams({
    latitude: String(sede.lat), longitude: String(sede.lon), timezone: TZ, models: models.join(','),
    hourly: 'precipitation,precipitation_probability,cloud_cover,weather_code,temperature_2m,wind_speed_10m',
    ...(reale ? { past_days: '2', forecast_days: '1' } : { forecast_days: '4' }),
  })
  // Open-Meteo ogni tanto risponde 429 (troppe richieste) o 5xx: si riprova due volte prima di arrendersi
  let r = await fetch(`https://api.open-meteo.com/v1/forecast?${p}`)
  for (const attesa of [3000, 10000]) {
    if (r.ok || (r.status !== 429 && r.status < 500)) break
    await new Promise(res => setTimeout(res, attesa))
    r = await fetch(`https://api.open-meteo.com/v1/forecast?${p}`)
  }
  if (!r.ok) throw new Error(`Open-Meteo HTTP ${r.status}`)
  const H: any = ((await r.json()) as any).hourly
  const out: Partial<Record<FonteId, Sintesi>> = {}
  const dopoIso = giornoDopo(data)
  for (const m of models) {
    const v = (name: string, i: number) => { const k = models.length > 1 ? `${name}_${m}` : name; const x = H[k]?.[i]; return x == null ? null : Number(x) }
    const ore = (iso: string): Ora[] => H.time.map((t: string, i: number) => ({ t, i })).filter(({ t }: { t: string }) => t.startsWith(iso))
      .map(({ t, i }: { t: string; i: number }) => ({ h: Number(t.slice(11, 13)), mm: v('precipitation', i) ?? NaN, prob: v('precipitation_probability', i), nuvole: v('cloud_cover', i) ?? 0, wc: v('weather_code', i) ?? 0, temp: v('temperature_2m', i) ?? 0, vento: v('wind_speed_10m', i) ?? 0 }))
    const giorno = ore(data), dopo = ore(dopoIso).filter(o => !isNaN(o.mm))
    if (!giorno.length || giorno.some(o => isNaN(o.mm))) { console.warn(`fonte ${m}: dati incompleti per ${data}`); continue }
    out[m as FonteId] = sintesi(data, cfg, giorno, dopo)
  }
  return out
}

// MET Norway (yr.no): orario per ~48h, poi a blocchi di 6h (spalmati). Orari UTC → ora di Roma.
async function fonteMetNo(sede: SedeCfg, cfg: Cfg, data: string): Promise<Sintesi | null> {
  const r = await fetch(`https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${sede.lat.toFixed(4)}&lon=${sede.lon.toFixed(4)}`, { headers: { 'User-Agent': 'washhub-meteo/1.0 info@washhub.it' } })
  if (!r.ok) throw new Error(`MET.no HTTP ${r.status}`)
  const j: any = await r.json()
  const perOra = new Map<string, Ora>()   // 'YYYY-MM-DDTHH' locale
  const localKey = (d: Date) => { const s = d.toLocaleString('en-CA', { timeZone: TZ, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' }); return s.replace(', ', 'T').replace(/T24/, 'T00') }
  const SYM: [RegExp, number][] = [[/heavyrain|heavysleet/, 65], [/thunder/, 95], [/lightrain|lightsleet|drizzle/, 61], [/rain|sleet|snow/, 63], [/fog/, 45], [/cloudy/, 3], [/partlycloudy/, 2], [/fair/, 1], [/clearsky/, 0]]
  for (const ts of j.properties?.timeseries || []) {
    const t0 = new Date(ts.time), inst = ts.data?.instant?.details || {}
    const blocco = ts.data?.next_1_hours ? { n: 1, d: ts.data.next_1_hours } : ts.data?.next_6_hours ? { n: 6, d: ts.data.next_6_hours } : null
    if (!blocco) continue
    const sym = String(blocco.d.summary?.symbol_code || '')
    const wc = SYM.find(([re]) => re.test(sym))?.[1] ?? 2
    for (let k = 0; k < blocco.n; k++) {
      const d = new Date(t0.getTime() + k * 3600e3), key = localKey(d)
      if (perOra.has(key) && blocco.n > 1) continue   // non sovrascrivere un dato orario con uno spalmato
      perOra.set(key, { h: Number(key.slice(11, 13)), mm: (Number(blocco.d.details?.precipitation_amount) || 0) / blocco.n, prob: blocco.d.details?.probability_of_precipitation ?? null, nuvole: Number(inst.cloud_area_fraction) || 0, wc, temp: Number(inst.air_temperature) || 0, vento: Math.round((Number(inst.wind_speed) || 0) * 3.6) })
    }
  }
  const ore = (iso: string) => [...perOra.entries()].filter(([k]) => k.startsWith(iso)).map(([, o]) => o).sort((a, b) => a.h - b.h)
  const giorno = ore(data)
  // Al ricalcolo delle 06:00 MET.no parte dall'ora corrente (18 ore): prima veniva scartato sempre. Basta che copra l'apertura.
  const apertura = giorno.filter(o => o.h >= cfg.oraApertura && o.h < cfg.oraChiusura).length
  if (apertura < cfg.oraChiusura - cfg.oraApertura) { console.warn(`MET.no: solo ${apertura} ore di apertura per ${data}`); return null }
  return { ...sintesi(data, cfg, giorno, ore(giornoDopo(data))), parziale: giorno.length < 24 }
}

interface Previsione { ensemble: Sintesi; fonti: Partial<Record<FonteId, Sintesi>> }
async function previsioneMultiFonte(sede: SedeCfg, cfg: Cfg, data: string): Promise<Previsione> {
  const fonti: Partial<Record<FonteId, Sintesi>> = {}
  const [om, met] = await Promise.allSettled([fontiOpenMeteo(sede, cfg, data), fonteMetNo(sede, cfg, data)])
  if (om.status === 'fulfilled') Object.assign(fonti, om.value); else console.error('Open-Meteo:', om.reason?.message)
  if (met.status === 'fulfilled' && met.value) fonti.metno = met.value; else if (met.status === 'rejected') console.error('MET.no:', met.reason?.message)
  const list = Object.values(fonti) as Sintesi[]
  if (!list.length) throw new Error('nessuna fonte meteo disponibile')
  // Ensemble = mediana delle fonti; ore di pioggia = ore in cui almeno metà delle fonti prevede pioggia
  const ore = Array.from({ length: cfg.oraChiusura - cfg.oraApertura }, (_, i) => cfg.oraApertura + i)
  const orePioggia = ore.filter(h => list.filter(s => s.orePioggia.includes(h)).length * 2 >= list.length)
  const base = fonti.best_match || list[0]
  const ensemble: Sintesi = {
    data, mm: r1(mediana(list.map(s => s.mm))), ore: Math.round(mediana(list.map(s => s.ore))),
    probMax: Math.max(...list.map(s => s.probMax)), probMedia: Math.round(mediana(list.map(s => s.probMedia))),
    nuvole: Math.round(mediana(list.map(s => s.nuvole))), tmax: Math.round(mediana(list.map(s => s.tmax))), ventoMax: Math.round(mediana(list.map(s => s.ventoMax))),
    mmGiorno: r1(mediana((list.some(s => !s.parziale) ? list.filter(s => !s.parziale) : list).map(s => s.mmGiorno))), dopoMm: r1(mediana(list.map(s => s.dopoMm))), dopoOre: Math.round(mediana(list.map(s => s.dopoOre))),
    orePioggia, orario: base.orario, wcPrevalente: base.wcPrevalente,
    cielo: cielo(ore.map(h => ({ h, nuvole: mediana(list.map(s => s.orario.find(o => o.h === h)?.nuvole).filter((n): n is number => n != null)) }))),
  }
  return { ensemble, fonti }
}

// Pioggia reale (analisi Open-Meteo dei giorni passati)
async function realeOpenMeteo(sede: SedeCfg, cfg: Cfg, data: string): Promise<Sintesi> {
  const f = await fontiOpenMeteo(sede, cfg, data, true)
  if (!f.best_match) throw new Error('reale non disponibile')
  return f.best_match
}

export function livello(s: Pick<Sintesi, 'mm' | 'ore' | 'mmGiorno' | 'nuvole' | 'dopoMm'>, cfg: Cfg): { livello: Livello; motivo: string } {
  const S = cfg.soglie
  const mm = Math.max(s.mm, s.mmGiorno * 0.8)   // pioggia notturna forte pesa comunque (strade bagnate, clienti che non vengono)
  if (mm >= S.rosso.mm || s.ore >= S.rosso.ore) return { livello: 'ROSSO', motivo: `pioggia ${s.mm} mm in ${s.ore} ore di apertura (${s.mmGiorno} mm nelle 24h)` }
  if (s.mm >= S.arancio.mm || s.ore >= S.arancio.ore) return { livello: 'ARANCIO', motivo: `pioggia ${s.mm} mm in ${s.ore} ore (${s.mmGiorno} mm nelle 24h)` }
  if (s.mm >= S.giallo.mm || s.ore >= S.giallo.ore) return { livello: 'GIALLO', motivo: `pioggia debole ${s.mm} mm (${s.ore} h)` }
  if (s.nuvole >= S.giallo.nuvole) return { livello: 'GIALLO', motivo: `niente pioggia ma molto nuvoloso (${s.nuvole}%)` }
  if (s.dopoMm >= S.giallo.dopoMm) return { livello: 'GIALLO', motivo: `niente pioggia, ma il giorno dopo ${s.dopoMm} mm` }
  return { livello: 'VERDE', motivo: 'niente pioggia' }
}

// Maltempo che continua: ieri giornata ferma (aperti, non verde, quasi nessuna auto) e oggi una buona parte dei modelli dà
// ancora pioggia → un livello in più. La gente non lava l'auto il giorno dopo la pioggia se ne è prevista altra.
const SCALA: Livello[] = ['VERDE', 'GIALLO', 'ARANCIO', 'ROSSO']
export function livelloConSeguito(lv: { livello: Livello; motivo: string }, fonti: Pick<Sintesi, 'mm' | 'mmGiorno'>[], ieri: any, cfg: Cfg): { livello: Livello; motivo: string } {
  const S = cfg.soglie.seguito
  if (!ieri || !fonti.length || lv.livello === 'VERDE' || lv.livello === 'ROSSO' || isDomenica(String(ieri.data || ''))) return lv
  const ieriFermo = (ieri.livello && ieri.livello !== 'VERDE' && ieri.auto != null && Number(ieri.auto) <= S.autoMax) || ieri.livello === 'ROSSO'
  const quota = fonti.filter(f => f.mm >= 0.1 || f.mmGiorno >= 1).length / fonti.length
  if (!ieriFermo || quota < S.quotaFonti) return lv
  return { livello: SCALA[SCALA.indexOf(lv.livello) + 1], motivo: `${lv.motivo} · ieri giornata ferma e il maltempo continua` }
}

const WC: Record<number, string> = { 0: 'sereno', 1: 'poco nuvoloso', 2: 'nuvoloso', 3: 'coperto', 45: 'nebbia', 48: 'nebbia', 51: 'pioviggine', 53: 'pioviggine', 55: 'pioviggine', 61: 'pioggia debole', 63: 'pioggia', 65: 'pioggia forte', 80: 'rovesci', 81: 'rovesci', 82: 'rovesci forti', 95: 'temporale', 96: 'temporale', 99: 'temporale' }

// Solo le fonti che NON sono d'accordo con il semaforo (Guido: troppi bollini)
function rigaFonti(fonti: Partial<Record<FonteId, Sintesi>>, cfg: Cfg, lv: Livello): string {
  const diverse = (Object.keys(FONTI) as FonteId[]).filter(k => fonti[k] && livello(fonti[k] as Sintesi, cfg).livello !== lv)
  return diverse.length ? 'dissenso: ' + diverse.map(k => { const f = fonti[k] as Sintesi; return `${FONTI[k]} ${EMOJI[livello(f, cfg).livello]} ${f.mm}mm/${f.ore}h` }).join(', ') : 'tutte d\'accordo'
}

// ── Quante persone domani? auto attese (storico stesso giorno della settimana × stesso livello meteo, con le
// prenotazioni già in calendario come minimo) diviso quante auto lava una persona. Impara ogni sera dalla verifica.
interface Consiglio { personale: number; organico: number | null; fissi: number; attese: number; atteseStorico: number; tendenza: number; prenotate: number; capacita: number; base: string; nota: string | null; tappezzerie: number; caricoTappezzeria: number }
const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0 }

// Auto attese e capacità dalle giornate passate (rows = meteoGiornata della sede già verificate, prima di `data`).
// Funzione pura: la usa anche il backtest.
export function stimaAuto(rows: any[], data: string, lv: Livello, cfg: Cfg): { attese: number; atteseStorico: number; tendenza: number; capacita: number; base: string } | null {
  const P = cfg.personale
  const conAuto = rows.filter(x => Number(x.auto) > 0)
  if (conAuto.length < 30) return null   // sede senza storico prenotazioni (Paesi Etnei self-service)
  const wdIso = (iso: string) => new Date(iso + 'T12:00:00Z').getUTCDay()
  const wd = wdIso(data), wdOf = (x: any) => wdIso(x.data)
  // Livello di ogni giornata passata ricalcolato con le soglie di oggi, a partire dalla PREVISIONE che il sistema aveva
  // (mediana delle fonti del mattino, o della sera): "quando dico arancio, quante auto arrivano". L'analisi Open-Meteo
  // a posteriori sbaglia troppo sulla pioggia locale (20/10: 5 ore di pioggia all'aeroporto, analisi 0 mm) e resta solo
  // come ripiego. Sulle 23 giornate 05/11–01/12: errore medio 4,4 auto (4,8 con le soglie vecchie, 6,3 con l'analisi).
  const lvMemo = new Map<any, Livello>()
  const lvR = (x: any): Livello => { if (!lvMemo.has(x)) lvMemo.set(x, (() => {
    const f = Object.values(x.fontiMattina || x.fontiSera || {}) as any[]
    const m = (k: string) => mediana(f.map(o => Number(o[k]) || 0))
    if (f.length >= 3) return livello({ mm: r1(m('mm')), ore: Math.round(m('ore')), mmGiorno: r1(m('mmGiorno')), nuvole: Math.round(m('nuvole')), dopoMm: r1(m('dopoMm')) }, cfg).livello
    if (x.reale?.mm != null) return livello({ mm: Number(x.reale.mm) || 0, ore: Number(x.reale.ore) || 0, mmGiorno: Number(x.reale.mmGiorno) || 0, nuvole: Number(x.reale.nuvole) || 0, dopoMm: 0 }, cfg).livello
    return x.reale.livello as Livello
  })()); return lvMemo.get(x) as Livello }
  // Giornate con a registro solo i fissi = presenze non ancora caricate: fuori dalla capacità (darebbero 20+ auto a persona)
  const verdi = conAuto.filter(x => lvR(x) === 'VERDE' && x.presenze?.dipendenti > (x.presenze.fissi?.length || 0))
  const capacita = Math.max(3, pct(verdi.map(x => Number(x.auto) / x.presenze.dipendenti), P.capacitaPercentile) || 6)
  const verdiAll = pct(verdi.map(x => Number(x.auto)), 0.5)
  // Storico: mediana delle auto nello stesso giorno della settimana × stesso livello meteo
  const memo: Record<string, { n: number; base: string }> = {}
  const storico = (l: Livello, g: number) => memo[l + g] ||= (() => {
    const stessoGiorno = conAuto.filter(x => lvR(x) === l && wdOf(x) === g).map(x => Number(x.auto))
    if (stessoGiorno.length >= 6) return { n: pct(stessoGiorno, 0.5), base: `${stessoGiorno.length} ${GIORNI[g]} ${LABEL[l].toLowerCase()}` }
    const livelloTutti = conAuto.filter(x => lvR(x) === l).map(x => Number(x.auto))
    const verdiWd = verdi.filter(x => wdOf(x) === g).map(x => Number(x.auto))
    const fattoreWd = verdiWd.length >= 5 && verdiAll ? pct(verdiWd, 0.5) / verdiAll : 1
    return { n: (pct(livelloTutti, 0.5) || 0) * fattoreWd, base: `${livelloTutti.length} giorni ${LABEL[l].toLowerCase()} × ${GIORNI[g]}` }
  })()
  // Tendenza: auto reali ÷ auto che lo storico dava per quelle stesse giornate (col livello di quel giorno, così la pioggia non conta due volte)
  const daT = new Date(data + 'T12:00:00Z'); daT.setUTCDate(daT.getUTCDate() - P.tendenzaFinestra)
  const recenti = rows.filter(x => x.auto != null && x.data >= daT.toISOString().slice(0, 10) && wdOf(x) !== 0).sort((a, b) => String(a.data).localeCompare(String(b.data)))
  const rapporto = (g: any[]) => { const b = g.reduce((s, x) => s + storico(lvR(x), wdOf(x)).n, 0); return b ? g.reduce((s, x) => s + Number(x.auto), 0) / b : 1 }
  const generale = recenti.slice(-P.tendenzaGiorni), stessoWd = recenti.filter(x => wdOf(x) === wd).slice(-P.tendenzaStessoGiorno)
  let tendenza = 1
  if (P.tendenzaGiorni > 0 && generale.length >= 8) tendenza = Math.min(P.tendenzaMax, Math.max(P.tendenzaMin, stessoWd.length >= 3 ? (rapporto(generale) + rapporto(stessoWd)) / 2 : rapporto(generale)))
  // Mai più auto attese con un semaforo peggiore: con pochi giorni per livello la mediana può uscire rovesciata
  const st = { ...storico(lv, wd) }
  for (const l of SCALA.slice(0, SCALA.indexOf(lv))) { const m = storico(l, wd).n; if (m > 0) st.n = Math.min(st.n, m) }
  return { attese: Math.round(st.n * tendenza), atteseStorico: Math.round(st.n), tendenza: Math.round(tendenza * 100) / 100, capacita, base: st.base }
}

async function consiglioPersonale(sedeId: string, data: string, lv: Livello, cfg: Cfg): Promise<Consiglio | null> {
  const db = getFirestore()
  const da = new Date(data + 'T12:00:00Z'); da.setUTCDate(da.getUTCDate() - cfg.personale.giorniStorico)
  // Solo filtro su sedeId (niente indice composito): le date si filtrano in memoria, sono poche centinaia di doc per sede
  const daGiorni = da.toISOString().slice(0, 10), daIso = cfg.personale.datiDal > daGiorni ? cfg.personale.datiDal : daGiorni
  const snap = await db.collection('meteoGiornata').where('sedeId', '==', sedeId).get()
  const rows = snap.docs.map(d => d.data()).filter(x => x.data >= daIso && x.data < data && x.reale && ((x.presenze?.dipendenti > 0) || x.incasso > 0))
  const stima = stimaAuto(rows, data, lv, cfg)
  if (!stima) return null
  const { capacita, base, atteseStorico, tendenza } = stima
  let attese = stima.attese
  const prenSnap = await db.collection('prenotazioni').where('dataPren', '==', data).get()
  const prenotate = prenSnap.docs.filter(d => (d.data().sedeId || 'lungomare') === sedeId).length
  attese = Math.max(attese, prenotate)
  // Tappezzerie in lavorazione (status IN nella dash): carico in persone-giorno
  const tapSnap = await db.collection('tappezzeria').where('status', '==', 'IN').get()
  const tappezzerie = tapSnap.docs.filter(d => (d.data().sedeId || 'lungomare') === sedeId).length
  const caricoTappezzeria = Math.round(tappezzerie * cfg.personale.oreTappezzeriaGiorno / cfg.personale.oreGiornata * 10) / 10
  let personale = Math.min(cfg.personale.max, Math.max(cfg.personale.min, Math.ceil(attese / capacita + caricoTappezzeria)))
  let nota: string | null = null
  if (lv === 'ROSSO') { personale = Math.min(personale, Math.max(cfg.personale.min, Math.ceil(caricoTappezzeria))); nota = 'valutare chiusura' + (tappezzerie ? ', le tappezzerie si lavorano al coperto' : '') }
  const fissi = cfg.personale.fissi.filter(f => fissoPresente(f, sedeId, data)).length
  personale = Math.max(personale, fissi)
  const daOrg = new Date(data + 'T12:00:00Z'); daOrg.setUTCDate(daOrg.getUTCDate() - cfg.personale.giorniOrganico)
  const presSnap = await db.collection('presenzeDipendenti').where('sedeId', '==', sedeId).get()
  const perGiorno = presenzePerGiorno(presSnap.docs.map(d => d.data()), daOrg.toISOString().slice(0, 10), data)
  const organico = Math.max(0, ...Object.entries(perGiorno).map(([g, docs]) => presenzeDaDocs(docs, cfg, sedeId, g).dipendenti)) || null
  if (organico && personale >= organico) { personale = organico; nota = [nota, "tutto l'organico"].filter(Boolean).join(' · ') }
  return { personale, organico, fissi, attese, atteseStorico, tendenza, prenotate, capacita: Math.round(capacita * 10) / 10, base, nota, tappezzerie, caricoTappezzeria }
}

function bloccoSede(sedeNome: string, s: Sintesi, lv: { livello: Livello; motivo: string }, cfg: Cfg, fonti: Partial<Record<FonteId, Sintesi>>, consiglio: Consiglio | null, precedente?: Livello, tipo: 'sera' | 'mattina' = 'sera'): string {
  const ore = s.orePioggia.length ? s.orePioggia.map(h => String(h).padStart(2, '0')).join(' ') : 'nessuna'
  const n = Object.keys(fonti).length, accordo = Object.values(fonti).filter(f => livello(f as Sintesi, cfg).livello === lv.livello).length
  const incerto = s.mm >= 0.1 && s.probMax < 50 ? '\n⚠️ probabilità bassa: previsione incerta' : ''
  const cambio = precedente && precedente !== lv.livello ? ` (ieri sera ${EMOJI[precedente]})` : ''
  return `${EMOJI[lv.livello]} <b>${sedeNome} — ${LABEL[lv.livello]}</b>${cambio}
${lv.motivo}
${s.cielo?.testo || WC[s.wcPrevalente] || 'variabile'} · prob. pioggia max ${s.probMax}% · max ${s.tmax}° · vento ${s.ventoMax} km/h
Ore con pioggia: ${ore} · ${tipo === 'mattina' ? 'domani' : 'dopodomani'} ${s.dopoMm} mm${incerto}
Fonti ${accordo}/${n} · ${rigaFonti(fonti, cfg, lv.livello)}${consiglio ? `
👥 <b>Personale consigliato: ${consiglio.personale}</b>${consiglio.fissi ? ` (${consiglio.fissi} fiss${consiglio.fissi === 1 ? 'o' : 'i'} + ${consiglio.personale - consiglio.fissi} a giornata)` : ''} · attese ~${consiglio.attese} auto (${consiglio.prenotate} già prenotate${Math.abs(consiglio.tendenza - 1) >= 0.1 ? `, periodo ${consiglio.tendenza > 1 ? '+' : '−'}${Math.round(Math.abs(consiglio.tendenza - 1) * 100)}% sullo storico` : ''}) · ~${consiglio.capacita} auto a persona${consiglio.tappezzerie ? ` · ${consiglio.tappezzerie} tappezzeri${consiglio.tappezzerie === 1 ? 'a' : 'e'} in lavorazione (+${String(consiglio.caricoTappezzeria).replace('.', ',')} persona)` : ''}${consiglio.nota ? ` · ${consiglio.nota}` : ''}` : ''}`
}

function messaggioUnico(data: string, tipo: 'sera' | 'mattina', cfg: Cfg, blocchi: string[], nFonti: number): string {
  return `<b>${tipo === 'sera' ? 'DOMANI' : 'OGGI'} ${fmtData(data)}</b> · fascia ${String(cfg.oraApertura).padStart(2, '0')}–${cfg.oraChiusura}

${blocchi.join('\n\n')}

<i>Mediana di ${nFonti} modelli. Previsione automatica in taratura, non è una decisione.</i>`
}

async function previsione(tipo: 'sera' | 'mattina') {
  const db = getFirestore()
  const cfg = await getCfg()
  const data = giornoRome(tipo === 'sera' ? 1 : 0)
  if (isDomenica(data)) { console.log('domenica: chiuso, niente semaforo'); return }
  const blocchi: string[] = [], refs: FirebaseFirestore.DocumentReference[] = []
  let cambiato = false, nFonti = 0
  for (const [sedeId, sede] of Object.entries(cfg.sedi)) {
    if (!sede.attivo) continue
    try {
      const { ensemble: s, fonti } = await previsioneMultiFonte(sede, cfg, data)
      const ref = db.doc(`meteoGiornata/${sedeId}_${data}`)
      const [prevSnap, ieriSnap] = await Promise.all([ref.get(), db.doc(`meteoGiornata/${sedeId}_${giornoPrima(data)}`).get()])
      const prev = prevSnap.data()
      const lv = livelloConSeguito(livello(s, cfg), Object.values(fonti) as Sintesi[], ieriSnap.data(), cfg)
      const precedente: Livello | undefined = prev?.livello
      const fontiDoc: Record<string, unknown> = {}
      for (const [k, f] of Object.entries(fonti) as [FonteId, Sintesi][]) fontiDoc[k] = { nome: FONTI[k], mm: f.mm, ore: f.ore, nuvole: f.nuvole, probMax: f.probMax, mmGiorno: f.mmGiorno, dopoMm: f.dopoMm, orePioggia: f.orePioggia, livello: livello(f, cfg).livello }
      await ref.set({
        ...s, sedeId, tipo, livello: lv.livello, motivo: lv.motivo, nFonti: Object.keys(fonti).length,
        ...(tipo === 'sera' ? { fontiSera: fontiDoc } : { fontiMattina: fontiDoc }),
        aggiornatoTs: Date.now(), ...(tipo === 'sera' || !prev ? { livelloSera: lv.livello, seraTs: Date.now() } : { livelloMattina: lv.livello, mattinaTs: Date.now() }),
        storia: FieldValue.arrayUnion({ tipo, ts: Date.now(), livello: lv.livello, mm: s.mm, ore: s.ore, probMax: s.probMax }),
      }, { merge: true })
      let consiglio: Consiglio | null = null
      try { consiglio = await consiglioPersonale(sedeId, data, lv.livello, cfg) } catch (e: any) { console.warn('consiglio personale:', e.message) }
      if (consiglio) await ref.set({ consiglio: { ...consiglio, tipo, ts: Date.now() } }, { merge: true })
      console.log(`${tipo} ${sedeId} ${data}: ${lv.livello} — ${lv.motivo} (${Object.keys(fonti).length} fonti)${consiglio ? ` · personale ${consiglio.personale} per ~${consiglio.attese} auto` : ''}`)
      if (!precedente || precedente !== lv.livello) cambiato = true
      nFonti = Math.max(nFonti, Object.keys(fonti).length)
      blocchi.push(bloccoSede(sede.nome, s, lv, cfg, fonti, consiglio, tipo === 'mattina' ? precedente : undefined, tipo))
      refs.push(ref)
    } catch (e: any) { console.error(`meteo ${tipo} ${sedeId}:`, e.message) }
  }
  // UN SOLO messaggio nel gruppo (Guido 27/09): la sera sempre, la mattina solo se almeno una sede cambia livello
  if (blocchi.length && (tipo === 'sera' || cambiato)) {
    const ok = await telegram(cfg.telegram.chatProposta, messaggioUnico(data, tipo, cfg, blocchi, nFonti))
    for (const ref of refs) await ref.set({ [`telegram${tipo === 'sera' ? 'Sera' : 'Mattina'}`]: ok ? Date.now() : null }, { merge: true })
  }
}

export const meteoSera = onSchedule({ schedule: '0 22 * * *', timeZone: TZ, region: REGION, secrets: [TELEGRAM_BOT_TOKEN] }, () => previsione('sera'))
export const meteoMattina = onSchedule({ schedule: '0 6 * * *', timeZone: TZ, region: REGION, secrets: [TELEGRAM_BOT_TOKEN] }, () => previsione('mattina'))

// Incasso del giorno da Prima Nota, spaccato per categoria (stessa logica di scripts/backfill-meteo-storico.mjs)
export function incassoDaPN(rows: any[]) {
  const r = { totale: 0, lavaggi: 0, parcheggio: 0, altro: 0 }
  for (const x of rows) {
    const e = Number(x.ENTRATA ?? x.Entrata ?? 0) || 0
    if (!e) continue
    const cat = String(x.Categoria || x['CENTRO DI COSTO'] || '').toUpperCase()
    r.totale += e
    if (/LAVAGG|TAPPEZZ/.test(cat)) r.lavaggi += e
    else if (/PARCHEGG|ABBONAM|GIORNAL/.test(cat)) r.parcheggio += e
    else r.altro += e
  }
  for (const k of Object.keys(r) as (keyof typeof r)[]) r[k] = Math.round(r[k] * 100) / 100
  return r
}

// Presenze del giorno: doc presenzeDipendenti {dettaglio: {NOME: costo}, costoTotale}. Dipendente presente = costo > 0
export function presenzeDaDocs(docs: any[], cfg?: Cfg, sedeId?: string, data?: string) {
  const nomi: string[] = []; let costo = 0
  for (const d of docs) {
    for (const [nome, c] of Object.entries(d.dettaglio || {})) if (Number(c) > 0 && !nomi.includes(nome)) nomi.push(nome)
    costo += Number(d.costoTotale) || 0
  }
  // Fissi a stipendio: presenti sempre tranne nelle assenze; il costo (quota giornaliera del mensile) corre anche in ferie
  const fissi: string[] = []
  for (const f of cfg?.personale.fissi || []) {
    if (f.sedeId !== sedeId || !data || data < f.dal) continue
    costo += f.costoMese / (cfg?.personale.giorniLavorativiMese || 26)
    if (!fissoPresente(f, sedeId, data)) continue
    if (!nomi.includes(f.nome)) nomi.push(f.nome)
    fissi.push(f.nome)
  }
  return { dipendenti: nomi.length, nomi, fissi, costo: Math.round(costo * 100) / 100 }
}

// Doc presenzeDipendenti raggruppati per giorno, da `da` (incluso) a `a` (escluso)
function presenzePerGiorno(docs: any[], da: string, a: string) {
  const out: Record<string, any[]> = {}
  for (const x of docs) if (x.dataISO >= da && x.dataISO < a) (out[x.dataISO] ||= []).push(x)
  return out
}

// Le presenze vengono spesso caricate giorni dopo: la verifica delle 21:05 fotografa solo i fissi e la capacità
// (auto a persona) impara da un dato falso. Ogni sera si rifà la foto dei giorni passati dove le presenze sono cambiate.
export async function riallineaPresenze(sedeId: string, cfg: Cfg, giorni: number, prova = false) {
  const db = getFirestore()
  const da = giornoRome(-giorni), oggi = giornoRome(0)
  const [pres, mg] = await Promise.all([
    db.collection('presenzeDipendenti').where('sedeId', '==', sedeId).get(),
    db.collection('meteoGiornata').where('sedeId', '==', sedeId).get(),
  ])
  const perGiorno = presenzePerGiorno(pres.docs.map(d => d.data()), da, oggi)
  const cambiati: { data: string; prima: number | null; dopo: number }[] = []
  for (const d of mg.docs) {
    const x = d.data()
    if (!x.reale || !x.verificaTs || x.data < da || x.data >= oggi) continue
    const p = presenzeDaDocs(perGiorno[x.data] || [], cfg, sedeId, x.data)
    if (x.presenze && x.presenze.dipendenti === p.dipendenti && x.presenze.costo === p.costo) continue
    cambiati.push({ data: x.data, prima: x.presenze?.dipendenti ?? null, dopo: p.dipendenti })
    if (prova) continue
    const incasso = Number(x.incasso) || 0
    await d.ref.set({
      presenze: p, autoPerDipendente: p.dipendenti ? Math.round((Number(x.auto) || 0) / p.dipendenti * 10) / 10 : null,
      incassoPerDipendente: p.dipendenti ? Math.round(incasso / p.dipendenti * 100) / 100 : null,
      margineLordo: Math.round((incasso - p.costo) * 100) / 100,
      ...(x.consiglioEsito ? { consiglioEsito: { ...x.consiglioEsito, personaleReale: p.dipendenti } } : {}),
      presenzeRiallineateTs: Date.now(),
    }, { merge: true })
  }
  return cambiati
}

// 21:05 (dopo la chiusura contabile): com'è andata davvero? pioggia reale + incasso + presenze → taratura
export const meteoVerifica = onSchedule({ schedule: '5 21 * * *', timeZone: TZ, region: REGION }, async () => {
  const db = getFirestore()
  const cfg = await getCfg()
  for (const [sedeId, sede] of Object.entries(cfg.sedi)) {
    if (!sede.attivo) continue
    // Oggi, più ieri e l'altro ieri se la loro verifica era saltata (Open-Meteo dà il reale fino a 2 giorni indietro)
    const giorni = [giornoRome(0)]
    for (const g of [giornoRome(-1), giornoRome(-2)]) {
      if (!(await db.doc(`meteoGiornata/${sedeId}_${g}`).get()).data()?.verificaTs) giorni.push(g)
    }
    for (const data of giorni) try {
      const reale = await realeOpenMeteo(sede, cfg, data)
      const lvReale = livello(reale, cfg)
      const [pn, pres, prenSnap] = await Promise.all([
        db.collection('primaNota').where('sedeId', '==', sedeId).where('dataISO', '==', data).get(),
        db.collection('presenzeDipendenti').where('sedeId', '==', sedeId).where('dataISO', '==', data).get(),
        db.collection('prenotazioni').where('dataPren', '==', data).get(),
      ])
      const prenTutte = prenSnap.docs.map(d => d.data()).filter(p => (p.sedeId || 'lungomare') === sedeId)
      // Non presentati (stato NO_SHOW dal 01/10/2026): non sono auto lavate, ma li salviamo per misurare il tasso di buca
      const prenSede = prenTutte.filter(p => p.stato !== 'NO_SHOW' && p.stato !== 'DISDETTA')
      const noShow = prenTutte.filter(p => p.stato === 'NO_SHOW').length
      const auto = prenSede.length
      const oreAuto = [...new Set(prenSede.map(p => Number(String(p.orario || '').slice(0, 2))).filter(h => h >= 0))].sort((a, b) => a - b)
      const oreVuote = oreAuto.length ? Array.from({ length: cfg.oraChiusura - cfg.oraApertura }, (_, i) => cfg.oraApertura + i).filter(h => !oreAuto.includes(h) && h !== 13) : []
      const profilo = { primaAuto: oreAuto[0] ?? null, ultimaAuto: oreAuto.at(-1) ?? null, oreVuote }
      const dataIta = data.split('-').reverse().join('/')
      const tapSnap = await db.collection('tappezzeria').get()
      const tapDocs = tapSnap.docs.map(d => d.data()).filter(t => (t.sedeId || 'lungomare') === sedeId)
      const toIso = (ita: string) => { const [g, m, a] = String(ita || '').split('/'); return a ? `${a}-${m}-${g}` : '' }
      const tappezzerie = { consegnate: tapDocs.filter(t => t.status === 'OUT' && t.dataOut === dataIta).length, inLavorazione: tapDocs.filter(t => toIso(t.dataIn) <= data && (t.status === 'IN' || toIso(t.dataOut) > data)).length }
      const inc = incassoDaPN(pn.docs.map(d => d.data()))
      const presenze = presenzeDaDocs(pres.docs.map(d => d.data()), cfg, sedeId, data)
      const ref = db.doc(`meteoGiornata/${sedeId}_${data}`)
      const prev = (await ref.get()).data()
      await ref.set({
        sedeId, data, reale: { mm: reale.mm, ore: reale.ore, mmGiorno: reale.mmGiorno, nuvole: reale.nuvole, tmax: reale.tmax, livello: lvReale.livello, orePioggia: reale.orePioggia },
        incasso: inc.totale, incassoLavaggi: inc.lavaggi, incassoParcheggio: inc.parcheggio, incassoAltro: inc.altro,
        auto, noShow, profilo, tappezzerie, autoPerDipendente: presenze.dipendenti ? Math.round(auto / presenze.dipendenti * 10) / 10 : null,
        consiglioEsito: prev?.consiglio ? { personaleConsigliato: prev.consiglio.personale, personaleReale: presenze.dipendenti, autoAttese: prev.consiglio.attese, autoReali: auto } : null,
        presenze, incassoPerDipendente: presenze.dipendenti ? Math.round(inc.totale / presenze.dipendenti * 100) / 100 : null,
        margineLordo: Math.round((inc.totale - presenze.costo) * 100) / 100,
        verificaTs: Date.now(),
        esito: prev?.livelloSera ? (prev.livelloSera === lvReale.livello ? 'ok' : 'diverso') : 'nessuna_previsione',
        erroreMm: prev?.mm != null ? r1(Math.abs(Number(prev.mm) - reale.mm)) : null,
        // Affidabilità per fonte (previsione della sera prima vs reale)
        fontiEsito: Object.fromEntries(Object.entries((prev?.fontiSera || {}) as Record<string, any>).map(([k, f]) => [k, { erroreMm: r1(Math.abs(Number(f.mm) - reale.mm)), erroreOre: Math.abs(Number(f.ore) - reale.ore), livelloOk: f.livello === lvReale.livello }])),
      }, { merge: true })
      console.log(`verifica ${sedeId} ${data}: previsto ${prev?.livelloSera || '-'} reale ${lvReale.livello} auto ${auto} incasso €${inc.totale} dipendenti ${presenze.dipendenti} (costo €${presenze.costo})${prev?.consiglio ? ` consigliati ${prev.consiglio.personale}` : ''}`)
    } catch (e: any) { console.error(`meteo verifica ${sedeId} ${data}:`, e.message) }
    try {
      const cambiati = await riallineaPresenze(sedeId, cfg, cfg.personale.giorniOrganico)
      if (cambiati.length) console.log(`presenze riallineate ${sedeId}: ${cambiati.map(c => `${c.data} ${c.prima}→${c.dopo}`).join(', ')}`)
    } catch (e: any) { console.error(`riallineo presenze ${sedeId}:`, e.message) }
  }
})

// Dash: ultimi giorni + domani (lettura via callable: nessuna modifica alle rules)
export const meteoApi = onCall({ region: REGION, secrets: [TELEGRAM_BOT_TOKEN] }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'login richiesto')
  const db = getFirestore()
  const { action, sedeId = 'lungomare', giorni = 14 } = (request.data || {}) as { action: string; sedeId?: string; giorni?: number }
  if (action === 'ultimi') {
    const da = giornoRome(-Math.min(60, Number(giorni) || 14))
    const snap = await db.collection('meteoGiornata').where('sedeId', '==', sedeId).get()   // date filtrate in memoria: niente indice composito
    return { giorni: snap.docs.filter(d => d.data().data >= da).sort((a, b) => String(b.data().data).localeCompare(String(a.data().data))).map(d => { const x = d.data(); return { data: x.data, livello: x.livello, livelloSera: x.livelloSera, livelloMattina: x.livelloMattina, motivo: x.motivo, mm: x.mm, ore: x.ore, probMax: x.probMax, nuvole: x.nuvole, cielo: x.cielo || null, tmax: x.tmax, orePioggia: x.orePioggia, dopoMm: x.dopoMm, reale: x.reale || null, incasso: x.incasso ?? null, incassoLavaggi: x.incassoLavaggi ?? null, presenze: x.presenze || null, incassoPerDipendente: x.incassoPerDipendente ?? null, margineLordo: x.margineLordo ?? null, esito: x.esito || null, storico: !!x.storico, auto: x.auto ?? null, tappezzerie: x.tappezzerie || null, consiglio: x.consiglio || null, consiglioEsito: x.consiglioEsito || null, nFonti: x.nFonti ?? null, fontiSera: x.fontiSera || null, fontiEsito: x.fontiEsito || null, erroreMm: x.erroreMm ?? null, aggiornatoTs: x.aggiornatoTs } }) }
  }
  if (action === 'config') return await getCfg()
  if (action === 'testOra') {   // admin: forza la previsione di stasera adesso (taratura)
    await previsione('sera'); return { ok: true }
  }
  throw new HttpsError('invalid-argument', 'azione sconosciuta')
})
