// Passa al widget iPhone le differenze di cassa aperte: scrive `widget/differenzeCassa` (solo giorno, tipo, importo).
// Contanti da ~/Archivio-WashHub/controllo-cassa/aperte.json (scripts/controllo-cassa.mjs), POS dal quadro di Jarvis.
// Segno: incassato vero meno gestionale (− = nel gestionale c'è di più). Se una fonte non risponde non scrive niente.
// Uso: GOOGLE_APPLICATION_CREDENTIALS=... node scripts/widget-differenze.mjs [--scrivi]   (senza --scrivi stampa soltanto)
import { initializeApp, applicationDefault } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
const JARVIS = process.env.JARVIS_DIFFERENZE || 'http://127.0.0.1:3100/api/sumup/differenze'
const cent = v => Math.round(Number(v) * 100)
const aperte = JSON.parse(readFileSync(homedir() + '/Archivio-WashHub/controllo-cassa/aperte.json', 'utf8'))
const r = await fetch(JARVIS, { signal: AbortSignal.timeout(30000) })
if (!r.ok) throw new Error('Jarvis non risponde: ' + r.status)
const j = await r.json()
if (!Array.isArray(j.aperte)) throw new Error('quadro di Jarvis senza `aperte`')
const differenze = [
  ...Object.entries(aperte).map(([giorno, a]) => ({ giorno, tipo: 'contanti', importoCent: cent(a.vne) - cent(a.dashboard) })),
  ...j.aperte.filter(a => a.sede === 'Lungomare').map(a => ({ giorno: a.giorno, tipo: 'pos', importoCent: cent(a.sumup) - cent(a.gestionale) })),
].sort((a, b) => a.giorno.localeCompare(b.giorno))
console.log(JSON.stringify(differenze))
if (process.argv.includes('--scrivi')) {
  initializeApp({ credential: applicationDefault(), projectId: 'dashboard-washhub' })
  await getFirestore().doc('widget/differenzeCassa').set({ aggiornatoIl: new Date().toISOString(), differenze })
  console.log('scritto')
}
process.exit(0)
