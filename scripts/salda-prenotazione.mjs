// Segna saldata una prenotazione (gli stessi due campi che scrive il tasto «saldato» in prenotazioni.js), con copia prima.
// Uso: GOOGLE_APPLICATION_CREDENTIALS=... node scripts/salda-prenotazione.mjs <idPrenotazione> <CONTANTI|POS|BONIFICO>
import { initializeApp, applicationDefault } from 'firebase-admin/app'
import { getFirestore } from 'firebase-admin/firestore'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
const [id, mod] = process.argv.slice(2)
if (!id || !['CONTANTI', 'POS', 'BONIFICO'].includes(mod)) throw new Error('uso: <idPrenotazione> <CONTANTI|POS|BONIFICO>')
initializeApp({ credential: applicationDefault(), projectId: 'dashboard-washhub' })
const ref = getFirestore().doc('prenotazioni/' + id)
const prima = (await ref.get()).data()
if (!prima) throw new Error('prenotazione non trovata')
if (prima.saldato === 'SI' || prima.saldo) throw new Error(`già segnata: saldato=${prima.saldato} saldo=${prima.saldo}`)
const dir = homedir() + '/Archivio-WashHub/backup-modifiche'
mkdirSync(dir, { recursive: true })
writeFileSync(`${dir}/prenotazioni-${id}-${Date.now()}.json`, JSON.stringify(prima, null, 2))
await ref.update({ saldato: 'SI', saldo: mod })
const dopo = (await ref.get()).data()
console.log(dopo.cliente, dopo.dataPren, dopo.prezzo, 'saldato=' + dopo.saldato, 'saldo=' + dopo.saldo)
process.exit(0)
