// Una tantum (Guido 15/12/2026): WhatsApp agli abbonati GIÀ scaduti (non disdetti, non a conto).
// Stessa coda e stesso registro anti-doppio della function promemoriaAbbonamenti.
// Uso: node scripts/promemoria-abbonamenti-scaduti-20261215.mjs [--write]
import admin from 'firebase-admin';
admin.initializeApp({ credential: admin.credential.applicationDefault(), projectId: 'dashboard-washhub' });
const db = admin.firestore();
const WRITE = process.argv.includes('--write');
const TESTO = 'Ciao 👋 ti ricordiamo che il tuo abbonamento parcheggio al Wash Hub è scaduto il {data}.\n\nPuoi rinnovarlo in cassa quando passi. Se hai già rinnovato o non ti serve più, ignora pure questo messaggio.\n\nA presto,\nStaff Wash Hub';
const [y, mo, d] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date()).split('-').map(Number);
const snap = await db.collection('abbonamenti').get();
let n = 0;
for (const doc of snap.docs) {
    const a = doc.data();
    if (a.DISDETTO === 'SI' || a.contoId) continue;
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(a['SCADENZA ABBONAMENTO'] || '').trim());
    if (!m) continue;
    const gg = Math.round((Date.UTC(+m[3], +m[2] - 1, +m[1]) - Date.UTC(y, mo - 1, d)) / 864e5);
    if (gg >= 0) continue;
    let tel = String(a['NUMERO CELL.'] || '').replace(/\D/g, '');
    if (tel.startsWith('39') && tel.length > 10) tel = tel.slice(2);
    const nomeRaw = String(a['NOME E COGNOME'] || '').trim();
    if (!/^3\d{8,9}$/.test(tel)) { console.log('SALTATO (cellulare non valido):', nomeRaw, tel); continue; }
    const primo = nomeRaw.split(/\s+/)[0] || '';
    const nome = primo ? primo[0].toUpperCase() + primo.slice(1).toLowerCase() : '';
    const iso = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    const testo = TESTO.replace('{nome}', nome).replace('{data}', a['SCADENZA ABBONAMENTO'].trim());
    console.log(gg, '|', nomeRaw, '|', tel, '|', testo.split('\n')[0]);
    if (!WRITE) continue;
    try { await db.doc(`abbPromemoriaInviati/${doc.id}_${iso}`).create({ abbonamentoId: doc.id, scadenza: iso, telefono: tel, nome: nomeRaw, tipo: 'scaduto', giorniPrima: gg, creato: Date.now() }); } catch { console.log('  già fatto, salto'); continue; }
    await db.collection('whatsappCoda').add({ telefono: tel, clienteId: null, nome: nomeRaw, testo, stato: 'in_coda', priorita: 10, tipo: 'promemoriaAbbonamento', campagnaId: 'promemoria-abbonamento', segmento: 'abbonati', template: 'abbonamento-scaduto', operatore: 'sistema', refId: `abbonamenti:${doc.id}`, creato: Date.now(), sedeId: a.sedeId || 'lungomare' });
    n++;
}
console.log(WRITE ? `accodati ${n}` : 'PROVA: niente scritto');
