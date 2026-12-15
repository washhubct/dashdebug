// Segna incassati (BONIFICO) i sospesi fatturati non pagati di C.PORSCHE + CENTRO PORSCHE(F)
// fino a ottobre 2026 (richiesta Guido 15/12/2026). Niente Prima Nota. Backup prima di scrivere.
// Uso: node scripts/incassa-porsche-20261215.mjs [--write]
import admin from 'firebase-admin';
import fs from 'fs';
admin.initializeApp({ credential: admin.credential.applicationDefault(), projectId: 'dashboard-washhub' });
const db = admin.firestore();
const WRITE = process.argv.includes('--write');
const CLIENTI = ['C.PORSCHE', 'CENTRO PORSCHE(F)'];
const snap = await db.collection('sospesi').where('cliente', 'in', CLIENTI).get();
const pagEsempio = snap.docs.map(d => d.data()).filter(x => x.pagato && /bonif/i.test(x.modPagamento || '')).slice(0, 2).map(x => [x.modPagamento, x.dataPagamento]);
const target = snap.docs.filter(d => {
    const x = d.data();
    if (x.pagato) return false;
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(x.data || '');
    if (!m) { console.log('DATA NON LETTA', d.id, x.data); return false; }
    return `${m[3]}-${m[2].padStart(2, '0')}` <= '2026-10';
});
const tot = target.reduce((t, d) => t + (parseFloat(d.data().importo) || 0), 0);
console.log('esempi bonifico esistenti:', JSON.stringify(pagEsempio));
console.log('da chiudere:', target.length, 'totale', tot, 'fatturati:', target.filter(d => d.data().fatturato).length, 'ficDocId:', target.filter(d => d.data().ficDocId).length);
if (!WRITE) process.exit(0);
fs.writeFileSync(new URL('./backup-sospesi-porsche-20261215.json', import.meta.url), JSON.stringify(target.map(d => ({ id: d.id, ...d.data() })), null, 1));
const batch = db.batch();
target.forEach(d => batch.update(d.ref, { pagato: true, modPagamento: 'BONIFICO', dataPagamento: '15/12/2026' }));
await batch.commit();
console.log('scritti', target.length);
