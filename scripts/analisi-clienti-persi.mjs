// SOLA LETTURA: clienti che non vengono più da oltre 90 giorni → ~/Archivio-WashHub/analisi/clienti-persi-<oggi>.csv
// Un cliente = un numero di telefono (nelle prenotazioni c'è da maggio 2026). Le prenotazioni senza telefono si
// agganciano solo se il nome (almeno due parole) porta a un unico numero: "ANDREA" da solo sono persone diverse.
import admin from 'firebase-admin'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
admin.initializeApp({ credential: admin.credential.applicationDefault(), projectId: 'dashboard-washhub' })
const db = admin.firestore()
const [cl, pr, tp, ab] = await Promise.all(['clienti', 'prenotazioni', 'tappezzeria', 'abbonamenti'].map(c => db.collection(c).get()))
const num = v => Number(String(v ?? '').replace(',', '.').replace(/[^\d.-]/g, '')) || 0
const itaIso = s => { const [g, m, a] = String(s || '').split('/'); return a ? `${a}-${m.padStart(2, '0')}-${g.padStart(2, '0')}` : '' }
const tel = t => { let d = String(t || '').replace(/\D/g, ''); if (d.startsWith('0039')) d = d.slice(4); if (d.length > 10 && d.startsWith('39')) d = d.slice(2); return d.length >= 9 && d.length <= 11 ? d : '' }
const K = n => String(n || '').trim().toUpperCase().replace(/\s+/g, ' ')
const oggi = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Rome' })
const gg = iso => Math.round((new Date(oggi) - new Date(iso)) / 864e5)
const SOGLIA = Number(process.argv[2]) || 90
// nome → telefoni
const n2t = {}, crm = {}
for (const d of cl.docs) { const x = d.data(), t = tel(x.telefono); if (t) { (n2t[K(x.nome)] ||= new Set()).add(t); crm[t] ||= x } }
const pren = pr.docs.map(d => d.data()).filter(p => /^\d{4}-\d\d-\d\d/.test(String(p.dataPren || '')) && K(p.cliente))
for (const p of pren) { const t = tel(p.telefono); if (t) (n2t[K(p.cliente)] ||= new Set()).add(t) }
const telDi = (nome, t) => tel(t) || (K(nome).includes(' ') && n2t[K(nome)]?.size === 1 ? [...n2t[K(nome)]][0] : '')
const S = {}
const get = t => S[t] ||= { tel: t, nomi: {}, visite: 0, tap: 0, spesa: 0, prima: null, ultima: null, futura: false, noShow: 0, date: new Set(), vettura: '', sedi: new Set() }
let senzaId = 0
for (const p of pren) {
  const t = telDi(p.cliente, p.telefono), g = String(p.dataPren).slice(0, 10)
  if (!t) { if (g <= oggi && p.stato !== 'NO_SHOW' && p.stato !== 'DISDETTA') senzaId++; continue }
  const c = get(t); c.nomi[K(p.cliente)] = (c.nomi[K(p.cliente)] || 0) + 1
  if (p.stato === 'NO_SHOW') { c.noShow++; continue } if (p.stato === 'DISDETTA') continue
  if (g > oggi) { c.futura = true; continue }
  c.visite++; c.date.add(g); c.sedi.add(p.sedeId || 'lungomare'); if (p.saldato === 'SI') c.spesa += num(p.prezzo)
  if (!c.ultima || g >= c.ultima) { c.ultima = g; if (p.vettura) c.vettura = K(p.vettura) } if (!c.prima || g < c.prima) c.prima = g
}
for (const d of tp.docs) { const x = d.data(); if (x.status === 'PRENOTATA') continue; const t = telDi(x.cliente, x.telefono), g = itaIso(x.dataIn); if (!t || !g || g > oggi) continue
  const c = get(t); c.nomi[K(x.cliente)] = (c.nomi[K(x.cliente)] || 0) + 1; c.visite++; c.tap++; c.date.add(g); if (x.status === 'OUT' && x.pagamento !== 'SOSPESO') c.spesa += num(x.prezzo); if (!c.ultima || g > c.ultima) c.ultima = g; if (!c.prima || g < c.prima) c.prima = g }
const abbon = new Set(ab.docs.map(d => d.data()).flatMap(a => [tel(a.telefono), ...(n2t[K(a.cliente || a.nome)] || [])]).filter(Boolean))
const tutti = Object.values(S).filter(c => c.visite > 0).map(c => { const x = crm[c.tel] || {}, dd = [...c.date].sort()
  return { ...c, nome: K(x.nome) || (Object.entries(c.nomi).sort((a, b) => b[1] - a[1])[0]?.[0] || ''), giorni: gg(c.ultima), intervallo: dd.length > 1 ? Math.round((new Date(dd.at(-1)) - new Date(dd[0])) / 864e5 / (dd.length - 1)) : null, ticket: Math.round(c.spesa / c.visite), email: x.email || '', tipo: x.tipo || '', consenso: x.consensoMarketing === true ? 'SI' : x.consensoMarketing === false ? 'NO' : '', richiamo: String(x.ultimoRichiamo || '').slice(0, 10), abbonato: abbon.has(c.tel) } })
const persi = tutti.filter(r => r.giorni > SOGLIA && !r.futura)
const seg = r => r.visite >= 5 ? 'A abituale (5+ visite)' : r.visite >= 2 ? 'B occasionale (2-4 visite)' : 'C una sola visita'
const med = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0 }
console.log(`clienti con telefono e almeno una visita: ${tutti.length} · attivi (≤${SOGLIA} gg): ${tutti.length - persi.length} · persi: ${persi.length} · visite passate senza telefono (non attribuibili): ${senzaId}`)
for (const s of ['A abituale (5+ visite)', 'B occasionale (2-4 visite)', 'C una sola visita']) { const r = persi.filter(x => seg(x) === s); console.log(s.padEnd(28), 'clienti', String(r.length).padStart(4), '· spesa storica €', String(Math.round(r.reduce((t, x) => t + x.spesa, 0))).padStart(6), '· ticket mediano €', med(r.map(x => x.ticket)), '· assenza mediana gg', med(r.map(x => x.giorni)), '· veniva ogni gg', med(r.filter(x => x.intervallo).map(x => x.intervallo)), '· consenso SI', r.filter(x => x.consenso === 'SI').length, 'NO', r.filter(x => x.consenso === 'NO').length, '· già richiamati', r.filter(x => x.richiamo).length, '· con no-show', r.filter(x => x.noShow).length, '· aziende', r.filter(x => /AZIEND|SOCIET|BUSINESS|P\.?IVA/i.test(x.tipo)).length) }
const pm = {}; for (const r of persi) pm[r.ultima.slice(0, 7)] = (pm[r.ultima.slice(0, 7)] || 0) + 1; console.log('persi per mese dell\'ultima visita:', Object.entries(pm).sort().map(([m, n]) => m + ':' + n).join(' '))
console.log('tipi CRM tra i persi:', JSON.stringify(persi.reduce((o, r) => (o[r.tipo || '-'] = (o[r.tipo || '-'] || 0) + 1, o), {})))
const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`
const csv = ['segmento;cliente;telefono;email;visite;di_cui_tappezzerie;spesa_totale;ticket_medio;prima_visita;ultima_visita;giorni_assenza;veniva_ogni_giorni;ultima_vettura;no_show;abbonato_parcheggio;consenso_marketing;ultimo_richiamo_whatsapp;tipo_crm',
  ...persi.sort((a, b) => seg(a).localeCompare(seg(b)) || b.spesa - a.spesa).map(r => [seg(r), r.nome, r.tel, r.email, r.visite, r.tap, Math.round(r.spesa), r.ticket, r.prima, r.ultima, r.giorni, r.intervallo ?? '', r.vettura, r.noShow, r.abbonato ? 'SI' : '', r.consenso, r.richiamo, r.tipo].map(q).join(';'))].join('\n')
const dir = join(homedir(), 'Archivio-WashHub', 'analisi'); mkdirSync(dir, { recursive: true }); const f = join(dir, `clienti-persi-${oggi}.csv`); writeFileSync(f, '﻿' + csv); console.log('CSV', f, persi.length, 'righe')
