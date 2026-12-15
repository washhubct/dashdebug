import { db, fsCollection, fsAddDoc, fsUpdateDoc, fsDeleteDoc, fsDoc, ficCall, garanziaAddebitaCall } from '../firebase-config.js';
import { nascondiContante, toISO } from './contanti-passati.js';
import { state } from '../state.js';
import { pNum, fEur, esc, fmtDI, normalizeName, nameSimilarity, pivaValida } from '../utils.js';
import { mostraEsitoFattura } from './fic-ui.js';
import { logDelete } from './log.js';
import { renderCassa } from './cassa.js';
import { autoSalvaCliente, checkClienteDuplicato, showThankYouToast, showConfirmPrenToast, showWelcomePrenToast, showWelcomeToast } from './clienti.js';
import { avviaPagamento, healthBridge, richiediPagamento } from './cassa-automatica.js';
import { loadServiziAttivi } from './servizi-aggiuntivi.js';
import { confermaReferral, rollbackReferral, rollbackReferralNonConfermato, amicoGiaCliente } from './referral-confirm.js';
import { marcaVoucherUtilizzato, getVoucher } from './vouchers.js';
import { avvisaSospesiCliente, sospesiClienteDaSaldare } from './sospesi.js';
import { mostraSuDisplay } from './display-cassa.js';

const PREN_SLOTS = ['08:00','08:30','09:00','09:30','10:00','10:30','11:00','11:30','12:00','12:30','13:00','13:30','14:30','15:00','15:30','16:00','16:30','17:00','17:30','18:00'];

// Sconto applicato al cliente che USA un codice referral altrui.
// Cambiare qui se in futuro cambia la promo.
const SCONTO_REFERRAL_EUR = 5;

// Ritorna true se il telefono ha almeno 9 cifre (ignora spazi, +, -)
function validaTelefono(tel) {
    return (tel.replace(/[\s\-\+\.]/g, '').match(/\d/g) || []).length >= 9;
}

export function initPrenotazioni() {
    const prenData = document.getElementById('prenData');
    if (prenData) {
        if (!prenData.value) prenData.value = fmtDI(new Date());
        prenData.addEventListener('change', renderPren);
        const btns = prenData.parentElement.querySelectorAll('button');
        btns.forEach(btn => {
            if (btn.textContent.includes('Oggi')) {
                btn.addEventListener('click', () => { prenData.value = fmtDI(new Date()); renderPren(); });
            } else if (btn.textContent.includes('Ieri')) {
                btn.addEventListener('click', () => { moveDate(-1); });
            } else if (btn.textContent.includes('Domani')) {
                btn.addEventListener('click', () => { moveDate(1); });
            }
        });
    }

    const addPrenBtn = document.querySelector('#page-prenotazioni .form-panel.show:not([style*="bg4"]) .btn-primary');
    if (addPrenBtn) addPrenBtn.addEventListener('click', addPren);

    const allPanels = document.querySelectorAll('#page-prenotazioni .form-panel');
    allPanels.forEach(panel => {
        const h3 = panel.querySelector('h3');
        if(h3 && h3.textContent.includes('Tappezzeria')) {
            const tapBtn = panel.querySelector('.btn-primary');
            if(tapBtn) tapBtn.addEventListener('click', addTap);
        }
    });

    document.getElementById('prenTb')?.addEventListener('click', handlePrenActions);
    document.getElementById('tapTb')?.addEventListener('click', handleTapActions);
    // La sezione "In arrivo" è creata da renderTap fuori da #tapTb: delega sul documento
    document.addEventListener('click', e => { if (e.target.closest('#tapArrSection button')) handleTapActions(e); });

    // Flag richiesta fattura: mostra i dati fiscali, precompilati dal CRM se noti
    document.getElementById('pFattura')?.addEventListener('change', (e) => {
        const panel = document.getElementById('pFattDati');
        if (!panel) return;
        if (e.target.value === 'SI') {
            panel.style.display = 'flex';
            prefillDatiFattura();
        } else {
            panel.style.display = 'none';
        }
    });
}

// Precompila i dati fiscali dal CRM per il nominativo digitato (se già salvati)
function prefillDatiFattura() {
    const nome = (document.getElementById('pCliente')?.value || '').trim().toUpperCase();
    if (!nome) return;
    const crm = (state.clientiDB || []).find(c => (c.nome || '').toUpperCase() === nome);
    if (!crm) return;
    const setIfEmpty = (id, v) => { const el = document.getElementById(id); if (el && !el.value && v) el.value = v; };
    setIfEmpty('pFDen', crm.denominazione);
    setIfEmpty('pFPiva', crm.piva);
    setIfEmpty('pFSdi', crm.codDestinatario);
    setIfEmpty('pFPec', crm.pec);
    setIfEmpty('pFSede', crm.sedeLegale);
}

function moveDate(days) {
    const prenData = document.getElementById('prenData');
    let d = new Date(prenData.value);
    if (isNaN(d.getTime())) d = new Date();
    d.setDate(d.getDate() + days);
    prenData.value = fmtDI(d);
    renderPren();
}

export function renderPren() {
    const date = document.getElementById('prenData')?.value;
    if (!date) return;
    const dayData = state.prenDB[date] || [];
    const tb = document.getElementById('prenTb');
    if (!tb) return;

    let totCount = 0, incContanti = 0, incPos = 0, incSospesi = 0;
    let html = '';

    PREN_SLOTS.forEach(slot => {
        const isPausa = slot === '13:30';
        // Contanti dei giorni conclusi: nascosti (vedi contanti-passati.js)
        const entries = dayData.filter(e => e.orario === slot && !(e.saldato === 'SI' && nascondiContante(e.saldo, date)))
            .sort((a, b) => (b.priority ? 1 : 0) - (a.priority ? 1 : 0));   // ⚡ Priority in cima allo slot

        if (isPausa && entries.length === 0) {
            html += `<tr style="background:rgba(240,165,0,.05)"><td style="font:600 11px var(--mono);color:var(--amb)">${slot}</td><td colspan="7" style="color:var(--amb);font-size:12px;font-style:italic">🍽️ Pausa pranzo (13:30 - 14:30)</td></tr>`;
            return;
        }

        if (entries.length === 0) {
            html += `<tr><td style="font:500 11px var(--mono);color:var(--tx3)">${slot}</td><td colspan="6" style="color:var(--tx3);font-size:11px">—</td><td><button class="act-btn quick-add" data-slot="${slot}" title="Aggiungi qui">+</button></td></tr>`;
        } else {
            entries.forEach((e, i) => {
                const prezzo = pNum(e.prezzo);
                // Cliente non presentato: resta in calendario (storico CRM) ma fuori da conteggi e incassi
                const noShow = isNoShow(e);
                if (noShow) {
                    html += `<tr style="opacity:.55">
                        <td style="font:500 11px var(--mono)">${i === 0 ? slot : ''}</td>
                        <td><strong style="text-decoration:line-through">${esc(e.cliente || '')}</strong>${noShowBadge(e)}</td>
                        <td style="text-decoration:line-through">${esc(e.vettura || '')}</td>
                        <td style="font:500 12px var(--mono);text-decoration:line-through">${prezzo ? '€' + prezzo : '—'}</td>
                        <td colspan="2"><span class="badge r" title="Segnato il ${esc(e.noShowData || '')}">👻 NON PRESENTATO</span>${e.stripePaymentMethodId ? (e.garanziaAddebitata ? ` <span class="badge g">🛡️ penale €${e.garanziaAddebitoImporto || 10} ✓</span>` : ` <button class="btn penale-btn" data-id="${e._pid}" title="Addebita la penale sulla carta a garanzia">🛡️ Penale €${e.garanziaImporto || 10}</button>`) : ''}</td>
                        <td style="font-size:11px;color:var(--tx2)">${esc(e.note || '')}</td>
                        <td>
                            <button class="act-btn edit-pren" data-id="${e._pid}">✎</button>
                            <button class="act-btn undo-noshow" data-id="${e._pid}" title="Annulla: il cliente si è presentato">↩</button>
                        </td></tr>`;
                    return;
                }
                totCount++;
                if (e.saldato === 'SI' && e.saldo === 'CONTANTI') incContanti += prezzo;
                else if (e.saldato === 'SI' && e.saldo === 'POS') incPos += prezzo;
                else incSospesi += prezzo;

                const isPaid = e.saldato === 'SI' && e.saldo !== 'SOSPESO';
                let pagHtml = e.saldo === 'SOSPESO' ? '<span class="badge a">SOSPESO ⏳</span>' :
                             isPaid ? '<span class="badge g">SALDATO ✓</span>' :
                             `<button class="btn pay-btn" data-id="${e._pid}" data-mod="CONTANTI">💵</button>
                              <button class="btn pay-btn" data-id="${e._pid}" data-mod="POS">💳</button>
                              <button class="btn pay-btn" data-id="${e._pid}" data-mod="SOSPESO" style="border-color:var(--amb);color:var(--amb)">⏳</button>
                              <button class="btn noshow-btn" data-id="${e._pid}" title="Cliente non presentato" style="border-color:var(--tx3);color:var(--tx3)">👻</button>`;

                // Badge referral: presente sulla prenotazione (dal sito) ma non ancora scontato
                let refBadge = '';
                if (e.avvisoMaltempo) refBadge += ` <span class="badge b" title="Avviso maltempo mandato su WhatsApp" style="font-size:9px">⛈️ avvisato</span>`;
                if (e.referral && e.referralNonValido) {
                    refBadge += ` <span class="badge" title="Codice amico ${esc(e.referral)} NON valido: il cliente aveva già lavato da noi. Niente sconto, niente voucher all'amico." style="font-size:9px;color:var(--tx3)">REF ✗ già cliente</span>`;
                } else if (e.referral) {
                    if (e.scontoReferralApplicato === true) {
                        refBadge += ` <span class="badge g" title="Sconto referral di €${e.scontoReferral || 5} già applicato" style="font-size:9px">REF −€${e.scontoReferral || 5} ✓</span>`;
                    } else {
                        refBadge += ` <span class="badge a" title="Codice amico ${esc(e.referral)} — sconto €5 verrà applicato all'inserimento prezzo" style="font-size:9px">REF ${esc(e.referral)} −€5</span>`;
                    }
                }
                // Badge voucher
                if (e.voucherCodice) {
                    if (e.voucherApplicato === true) {
                        refBadge += ` <span class="badge g" title="Voucher ${esc(e.voucherCodice)} applicato" style="font-size:9px">🎫 −€${e.scontoVoucher || 5} ✓</span>`;
                    } else {
                        refBadge += ` <span class="badge b" title="Voucher ${esc(e.voucherCodice)} pronto al pagamento" style="font-size:9px">🎫 ${esc(e.voucherCodice)}</span>`;
                    }
                }

                // ⚡ Priority: supplemento già pagato online (SumUp), ha la precedenza in coda.
                // Il lavaggio si incassa come sempre; i €5 li conta la chiusura delle 21:00.
                if (e.stripePaymentMethodId) refBadge = ` <span class="badge" title="Carta salvata a garanzia (Stripe). Se non si presenta: segna 👻 e la dashboard chiede se addebitare la penale di €${e.garanziaImporto || 10}." style="font-size:9px;background:#635bff;color:#fff">🛡️ CARTA${e.garanziaAddebitata ? ` · penale €${e.garanziaAddebitoImporto || e.garanziaImporto || 10} addebitata` : ''}</span>` + refBadge;
                if (e.caparraImporto) refBadge = ` <span class="badge" title="Caparra €${e.caparraImporto} pagata online (cliente con un no-show). Si scala da sola dal prezzo all'incasso. Se non si presenta: segna 👻, la caparra resta incassata." style="font-size:9px;background:#1a6b9a;color:#fff">💳 CAPARRA €${e.caparraImporto}${e.caparraScalata ? ' scalata ✓' : ' pagata'}</span>` + refBadge;
                if (e.priority) refBadge = ` <span class="badge" title="Priority: supplemento €${e.prioritySupplemento || 5} già pagato online. Precedenza in coda: entra entro 10 min dall'arrivo, altrimenti si rimborsa il supplemento da SumUp." style="font-size:9px;background:#0F0F0F;color:#F5C518">⚡ PRIORITY +€${e.prioritySupplemento || 5} pagato</span>` + refBadge;

                // Cella prezzo: se sconto applicato, mostra prezzo originale barrato sotto
                let prezzoCellHtml = prezzo ? '€' + prezzo : '—';
                if (e.scontoReferralApplicato === true && e.prezzoOrigine) {
                    prezzoCellHtml = `€${prezzo}<br><span style="font:400 9px var(--mono);color:var(--tx3);text-decoration:line-through">€${pNum(e.prezzoOrigine)}</span>`;
                }
                // ⚡ Priority: il supplemento è pagato a parte online (non è nel prezzo del lavaggio)
                if (e.priority) prezzoCellHtml += `<br><span style="font:600 10px var(--mono);color:#b8900a" title="Supplemento Priority pagato online con SumUp: entra nella chiusura delle 21 come POS">+€${e.prioritySupplemento || 5} ⚡ online</span>`;

                html += `<tr style="${isPaid ? 'opacity:.7;' : ''}${e.priority ? 'box-shadow:inset 4px 0 0 #F5C518;background:rgba(245,197,24,.08)' : ''}">
                    <td style="font:500 11px var(--mono)">${i === 0 ? slot : ''}</td>
                    <td><strong>${esc(e.cliente || '')}</strong>${refBadge}${sospBadge(e)}${isPaid ? '' : noShowBadge(e)}${e.richiedeFattura ? (e.ficNumero ? ` <span title="Fattura n. ${esc(String(e.ficNumero))} creata su FIC">🧾✅</span>` : ' <span title="Richiesta fattura — verrà creata al pagamento">🧾</span>') : ''}</td>
                    <td>${esc(e.vettura || '')}</td>
                    <td style="font:500 12px var(--mono)">${prezzoCellHtml}</td>
                    <td>${pagHtml}</td>
                    <td>${e.saldo ? `<span class="badge ${e.saldo === 'SOSPESO' ? 'a' : 'b'}">${esc(e.saldo)}</span>` : '—'}</td>
                    <td style="font-size:11px;color:var(--tx2)">${esc(e.note || '')}</td>
                    <td>
                        <button class="act-btn edit-pren" data-id="${e._pid}">✎</button>
                        ${e.saldato === 'SI' ? `<button class="act-btn undo-pay" data-id="${e._pid}">↩</button>` : `<button class="act-btn del del-pren" data-id="${e._pid}">✕</button>`}
                    </td></tr>`;
            });
        }
    });

    // Disdette online del giorno (sito): già fuori dal calendario, qui solo per sapere chi non viene
    const disd = (state.disdetteDB?.[date] || []).sort((a, b) => String(a.orario).localeCompare(String(b.orario)));
    // ⚡ Priority del giorno: supplementi pagati online (SumUp), fuori dal prezzo dei lavaggi
    const prioOggi = dayData.filter(e => e.priority).sort((a, b) => String(a.orario).localeCompare(String(b.orario)));
    if (prioOggi.length) {
        const totPrio = prioOggi.reduce((t, e) => t + (pNum(e.prioritySupplemento) || 5), 0);
        html = `<tr style="background:rgba(245,197,24,.10)"><td colspan="8" style="font-size:12px;color:var(--tx2)">⚡ <strong>Priority oggi: ${prioOggi.length} · €${totPrio} pagati online</strong> — ${prioOggi.map(e => `${esc(e.orario || '')} ${esc(e.cliente || '')}${isNoShow(e) ? ' (non presentato)' : ''}`).join(' · ')} <span style="color:var(--tx3)">· già incassati su SumUp, entrano nella chiusura delle 21 come POS (non nei totali sotto)</span></td></tr>` + html;
    }
    if (disd.length) html = `<tr style="background:rgba(230,57,70,.06)"><td colspan="8" style="font-size:12px;color:var(--tx2)">❌ <strong>Disdette e non effettuati:</strong> ${disd.map(d => `${esc(d.orario || '')} ${esc(d.cliente || '')}${d.disdettaVia === 'chiusura-maltempo' ? ' (servizio non effettuato · maltempo)' : d.disdettaVia === 'sito' ? ' (online)' : ''}${d.rimborsoEsito === 'da_fare' ? ' <strong style="color:var(--red)">⚠️ RIMBORSO DA FARE a mano da SumUp</strong>' : d.rimborsoEsito === 'ok' ? ' (rimborsato)' : ''}`).join(' · ')}</td></tr>` + html;
    tb.innerHTML = html;
    document.getElementById('prenTotCount').textContent = totCount;
    document.getElementById('prenIncContanti').textContent = fEur(incContanti);
    document.getElementById('prenIncPos').textContent = fEur(incPos);
    document.getElementById('prenSospesi').textContent = fEur(incSospesi);
    renderCassa();
}

async function handlePrenActions(e) {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.disabled) return;
    const id = btn.dataset.id;
    const date = document.getElementById('prenData').value;

    if (btn.classList.contains('quick-add')) {
        document.getElementById('pOrario').value = btn.dataset.slot;
        document.getElementById('pCliente').focus();
    } else if (btn.classList.contains('pay-btn')) {
        btn.disabled = true;
        try {
            const mod = btn.dataset.mod;
            // Servizi aggiuntivi (profumo, cera...) chiesti anche sul sospeso (richiesta Guido 14/09/2026):
            // l'importo va nel prezzo della prenotazione, da cui il sospeso prende il dovuto.
            const serviziExtra = await mostraModalServizi(date, id, mod);
            await markPaid(date, id, mod, serviziExtra);
        } finally { btn.disabled = false; }
    } else if (btn.classList.contains('undo-pay')) {
        btn.disabled = true;
        try { await unmarkPaid(date, id); } finally { btn.disabled = false; }
    } else if (btn.classList.contains('noshow-btn')) {
        btn.disabled = true;
        try { await markNoShow(date, id); } finally { btn.disabled = false; }
    } else if (btn.classList.contains('penale-btn')) {
        const entry = state.prenDB[date]?.find(x => x._pid === id);
        btn.disabled = true;
        try { if (entry) await addebitaPenale(entry); } finally { btn.disabled = false; }
    } else if (btn.classList.contains('undo-noshow')) {
        btn.disabled = true;
        try { await unmarkNoShow(date, id); } finally { btn.disabled = false; }
    } else if (btn.classList.contains('del-pren')) {
        await delPren(date, id);
    } else if (btn.classList.contains('edit-pren')) {
        await editPren(date, id);
    }
}

async function addPren() {
    const date = document.getElementById('prenData').value;
    const inputNome = document.getElementById('pCliente').value;
    const telefono = document.getElementById('pTelefono')?.value.trim() || '';
    const inputVett = document.getElementById('pVettura').value;
    const prezzoRaw = document.getElementById('pPrezzo').value.trim();
    const msg = document.getElementById('prenMsg');

    const showErr = (text, focusId) => {
        if (msg) { msg.style.color = 'var(--red)'; msg.textContent = text; }
        document.getElementById(focusId)?.focus();
    };

    if (!inputNome.trim()) return showErr('⚠️ Inserisci il nominativo', 'pCliente');
    if (!telefono) return showErr('⚠️ Il numero di telefono è obbligatorio', 'pTelefono');
    if (!validaTelefono(telefono)) return showErr('⚠️ Telefono non valido — inserisci almeno 9 cifre (es. 333 1234567)', 'pTelefono');
    if (!inputVett.trim()) return showErr('⚠️ Inserisci il modello vettura', 'pVettura');
    if (!prezzoRaw) return showErr('⚠️ Inserisci il prezzo', 'pPrezzo');

    const prezzoNum = parseFloat(prezzoRaw.replace(',', '.'));
    if (isNaN(prezzoNum) || prezzoNum < 0) return showErr('⚠️ Prezzo non valido (es. 25 oppure 25,50)', 'pPrezzo');

    // Richiesta fattura: valida i dati fiscali minimi
    const richiedeFattura = document.getElementById('pFattura')?.value === 'SI';
    let datiFattura = null;
    if (richiedeFattura) {
        datiFattura = {
            denominazione: (document.getElementById('pFDen')?.value || '').trim().toUpperCase(),
            piva: (document.getElementById('pFPiva')?.value || '').trim(),
            sdi: (document.getElementById('pFSdi')?.value || '').trim().toUpperCase(),
            pec: (document.getElementById('pFPec')?.value || '').trim(),
            sede: (document.getElementById('pFSede')?.value || '').trim(),
        };
        if (!datiFattura.denominazione) return showErr('⚠️ Fattura richiesta: inserisci la denominazione', 'pFDen');
        if (!pivaValida(datiFattura.piva)) return showErr('⚠️ Fattura richiesta: P.IVA non valida (11 cifre, controlla i numeri)', 'pFPiva');
    }

    // Hard autocomplete: se esistono clienti simili, forza scelta o conferma "nuovo"
    const clienteFinale = await checkClienteDuplicato(inputNome);
    if (clienteFinale === null) return; // utente ha annullato

    const obj = {
        dataPren: date,
        orario: document.getElementById('pOrario').value,
        cliente: clienteFinale,
        telefono: telefono,
        vettura: normalizeName(inputVett),
        targa: (document.getElementById('pTarga')?.value.trim() || '').toUpperCase(),
        prezzo: prezzoRaw,
        note: document.getElementById('pNote').value.trim(),
        saldo: '', saldato: '',
        sedeId: state.sedeAttiva,
        ...(richiedeFattura ? { richiedeFattura: true, datiFattura } : {})
    };

    try {
        const ref = await fsAddDoc(fsCollection(db, "prenotazioni"), obj);
        obj._pid = ref.id;
        if (!state.prenDB[date]) state.prenDB[date] = [];
        state.prenDB[date].push(obj);
        
        // Auto-salva cliente nel CRM con telefono; isNew = true se creato ora
        const isNewClient = await autoSalvaCliente(obj.cliente, obj.vettura, '', obj.telefono);

        // Cliente con richiesta fattura: dati fiscali salvati sul CRM una volta
        // sola — ai prossimi lavaggi il pannello si precompila da solo.
        if (richiedeFattura) await salvaDatiFiscaliCRM(obj.cliente, datiFattura);

        renderPren();
        ['pCliente','pTelefono','pVettura','pTarga','pPrezzo','pNote','pFDen','pFPiva','pFSdi','pFPec','pFSede'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
        const pFat = document.getElementById('pFattura');
        if (pFat) { pFat.value = ''; document.getElementById('pFattDati').style.display = 'none'; }
        if (msg) msg.textContent = '';

        // UN SOLO toast a seconda che il cliente sia nuovo o già conosciuto.
        // Nuovo → benvenuto + conferma prenotazione in unico messaggio (con IG).
        // Esistente → solo conferma prenotazione (promemoria).
        const [y, m, d] = (date || '').split('-');
        const dataIta = d && m && y ? `${d}/${m}/${y}` : date;
        if (isNewClient) {
            showWelcomePrenToast(obj.cliente, dataIta, obj.orario);
        } else {
            showConfirmPrenToast(obj.cliente, dataIta, obj.orario);
        }
    } catch(e) { console.error(e); }
}

// Scrive i dati fiscali sul record CRM del cliente (creato poco prima da
// autoSalvaCliente se nuovo): fonte unica per le prossime fatture.
async function salvaDatiFiscaliCRM(nomeCliente, df) {
    try {
        const crm = (state.clientiDB || []).find(c => (c.nome || '').toUpperCase() === String(nomeCliente).toUpperCase());
        if (!crm || !crm._id) return;
        const upd = {
            denominazione: df.denominazione,
            piva: df.piva,
            codDestinatario: df.sdi || crm.codDestinatario || '',
            pec: df.pec || crm.pec || '',
            sedeLegale: df.sede || crm.sedeLegale || '',
        };
        if (!crm.tipo || crm.tipo === 'privato') upd.tipo = 'fattura';
        await fsUpdateDoc(fsDoc(db, 'clienti', crm._id), upd);
        Object.assign(crm, upd);
    } catch (e) { console.warn('salvataggio dati fiscali CRM:', e?.message); }
}

// Popup al pagamento: "il cliente richiede fattura?" — un click per dire no,
// dati fiscali precompilati dal CRM per dire sì. Ritorna:
//   { fattura: false }        → prosegui senza fattura
//   { fattura: true, dati }   → salva flag+dati e prosegui (fattura al saldo)
//   null                      → operatore ha annullato: NON pagare
function chiediFatturaAlPagamento(entry) {
    return new Promise(resolve => {
        const crm = (state.clientiDB || []).find(c => (c.nome || '').toUpperCase() === String(entry.cliente || '').toUpperCase());
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:9998;display:flex;align-items:center;justify-content:center;padding:16px';
        const f = (v) => esc(v || '');
        overlay.innerHTML = `
        <div style="background:var(--bg2);border-radius:var(--r);padding:20px;width:100%;max-width:420px;box-shadow:0 12px 40px rgba(0,0,0,.5)">
            <div style="font:700 16px var(--f);margin-bottom:4px">🧾 Il cliente richiede fattura?</div>
            <div style="font:400 12px var(--f);color:var(--tx2);margin-bottom:14px">${esc(entry.cliente || '')} — <strong style="color:var(--tx)">€${pNum(entry.prezzo)}</strong></div>
            <div id="_rfBtns" style="display:flex;gap:8px">
                <button id="_rfNo" class="btn btn-primary" style="flex:2;padding:14px">No, solo scontrino</button>
                <button id="_rfSi" class="btn" style="flex:1;padding:14px;border-color:var(--blu);color:var(--blu)">🧾 Sì</button>
            </div>
            <div id="_rfForm" style="display:none;margin-top:14px">
                <div style="display:flex;flex-direction:column;gap:8px">
                    <input id="_rfDen" placeholder="Denominazione / Ragione sociale *" value="${f(crm?.denominazione)}" style="text-transform:uppercase;background:var(--bg3);border:1px solid var(--brd);color:var(--tx);padding:9px 12px;border-radius:var(--r2);font:500 13px var(--f);outline:0">
                    <div style="display:flex;gap:8px">
                        <input id="_rfPiva" placeholder="P.IVA (11 cifre) *" maxlength="11" value="${f(crm?.piva)}" style="flex:1;background:var(--bg3);border:1px solid var(--brd);color:var(--tx);padding:9px 12px;border-radius:var(--r2);font:500 13px var(--mono);outline:0">
                        <input id="_rfSdi" placeholder="Cod. SDI" maxlength="7" value="${f(crm?.codDestinatario)}" style="width:110px;text-transform:uppercase;background:var(--bg3);border:1px solid var(--brd);color:var(--tx);padding:9px 12px;border-radius:var(--r2);font:500 13px var(--mono);outline:0">
                    </div>
                    <input id="_rfPec" type="email" placeholder="PEC" value="${f(crm?.pec)}" style="background:var(--bg3);border:1px solid var(--brd);color:var(--tx);padding:9px 12px;border-radius:var(--r2);font:500 13px var(--f);outline:0">
                    <input id="_rfSede" placeholder="Sede legale (Via, CAP Città)" value="${f(crm?.sedeLegale)}" style="background:var(--bg3);border:1px solid var(--brd);color:var(--tx);padding:9px 12px;border-radius:var(--r2);font:500 13px var(--f);outline:0">
                </div>
                <div id="_rfErr" style="color:var(--red);font:400 12px var(--f);min-height:16px;margin-top:6px"></div>
                <div style="display:flex;gap:8px">
                    <button id="_rfAnnulla" class="btn" style="flex:1;color:var(--tx3)">Annulla</button>
                    <button id="_rfOk" class="btn btn-primary" style="flex:2">Conferma e incassa</button>
                </div>
            </div>
        </div>`;
        document.body.appendChild(overlay);
        const close = (v) => { overlay.remove(); resolve(v); };
        overlay.querySelector('#_rfNo').addEventListener('click', () => close({ fattura: false }));
        overlay.querySelector('#_rfSi').addEventListener('click', () => {
            overlay.querySelector('#_rfBtns').style.display = 'none';
            overlay.querySelector('#_rfForm').style.display = 'block';
            overlay.querySelector('#_rfDen').focus();
        });
        overlay.querySelector('#_rfAnnulla').addEventListener('click', () => close(null));
        overlay.querySelector('#_rfOk').addEventListener('click', () => {
            const dati = {
                denominazione: overlay.querySelector('#_rfDen').value.trim().toUpperCase(),
                piva: overlay.querySelector('#_rfPiva').value.trim(),
                sdi: overlay.querySelector('#_rfSdi').value.trim().toUpperCase(),
                pec: overlay.querySelector('#_rfPec').value.trim(),
                sede: overlay.querySelector('#_rfSede').value.trim(),
            };
            const err = overlay.querySelector('#_rfErr');
            if (!dati.denominazione) { err.textContent = '⚠️ Denominazione obbligatoria'; return; }
            if (!pivaValida(dati.piva)) { err.textContent = '⚠️ P.IVA non valida (11 cifre, controlla i numeri)'; return; }
            close({ fattura: true, dati });
        });
    });
}

// Fattura immediata su FIC per record flaggato 🧾, chiamata al saldo.
// Vale per prenotazioni (default) e tappezzeria (opts.collection/label).
// Il pagamento è già salvato: un errore qui NON lo blocca, avvisa soltanto.
async function creaFatturaImmediata(entry, docId, importo, opts = {}) {
    const collection = opts.collection || 'prenotazioni';
    const label = opts.label || 'Lavaggio';
    const df = entry.datiFattura || {};
    const crm = (state.clientiDB || []).find(c => (c.nome || '').toUpperCase() === String(entry.cliente || '').toUpperCase());
    const anag = {
        nome: (df.denominazione || crm?.denominazione || entry.cliente || '').toUpperCase(),
        piva: df.piva || crm?.piva || '',
        sdi: df.sdi || crm?.codDestinatario || '',
        pec: df.pec || crm?.pec || '',
        indirizzo: df.sede || crm?.sedeLegale || '',
    };
    const dataIta = collection === 'prenotazioni'
        ? (entry.dataPren || '').split('-').reverse().join('/')
        : (entry.dataOut || new Date().toLocaleDateString('it-IT'));
    // Metodo pagamento per la fattura elettronica: MP01 contanti, MP08 carta
    const modPag = (entry.saldo || entry.pagamento || '').toUpperCase();
    const metodoPagamento = modPag === 'POS' ? 'MP08' : 'MP01';
    try {
        const res = await ficCall('fatturaSospesi', {
            cliente: anag,
            righe: [{ descrizione: `${label} ${entry.vettura || entry.modello || ''} ${entry.targa || ''} — ${dataIta}`.replace(/\s+/g, ' ').trim(), importo }],
            note: `${label} del ${dataIta}`,
            metodoPagamento,
            pagata: true,          // il saldo è già incassato: su FIC nasce pagata
            modalita: modPag,
        });
        await fsUpdateDoc(fsDoc(db, collection, docId), { ficDocId: res.ficDocId || null, ficNumero: res.numero ?? null });
        entry.ficDocId = res.ficDocId || null;
        entry.ficNumero = res.numero ?? null;
        await mostraEsitoFattura(res, { label: `${label} — ${entry.cliente || ''}`, totale: importo, giaPagata: true });
    } catch (e) {
        console.error('[FIC] fattura immediata', e);
        alert('⚠️ Pagamento salvato ma fattura NON creata:\n' + (e.message || 'errore sconosciuto') + '\n\nRiprova con ↩ e ripaga, oppure creala dal pannello FIC.');
    }
}

// Wrappa avviaPagamento in Promise per uso await
function avviaPagamentoPromise(importoCent, idRef) {
    return new Promise(resolve => {
        avviaPagamento(importoCent, idRef, resolve);
    });
}

// Se la cassa automatica è abilitata e raggiungibile, attiva la VNE per
// il pagamento contanti e ritorna i metadati VNE. Se è offline chiede
// conferma per fallback manuale. Ritorna:
//   { manuale: true }                → procedi col flusso manuale (no metadati)
//   { ok: true, meta, effettivo? }   → cassa ha incassato, salva con metadati
//   { abort: true }                  → pagamento annullato/fallito, non salvare
async function gestisciCassaContanti(prezzoEur, refId) {
    if (!state.cassaAuto?.enabled) return { manuale: true };
    if (!prezzoEur || prezzoEur <= 0) return { manuale: true };

    const h = await healthBridge();
    if (!h?.ok || !h?.vne_reachable) {
        const motivo = !h?.ok ? 'bridge offline' : 'cassa scollegata';
        const fallback = confirm(`⚠️ Cassa automatica non raggiungibile (${motivo}).\n\nVuoi salvare manualmente come pagamento contanti?`);
        return fallback ? { manuale: true } : { abort: true };
    }

    const importoCent = Math.round(prezzoEur * 100);
    const res = await avviaPagamentoPromise(importoCent, refId);

    if (res.status === 'completed') {
        return {
            ok: true,
            meta: { pagamentoVia: 'CASSA_AUTO', idVNE: res.idVNE, vneInserito: res.inserito, vneResto: res.resto },
        };
    }
    if (res.status === 'partial') {
        const ok = confirm(`Cliente ha inserito €${(res.inserito||0).toFixed(2)} ma il totale era €${prezzoEur.toFixed(2)}.\nAccettare pagamento parziale?`);
        if (!ok) return { abort: true };
        return {
            ok: true,
            effettivo: res.inserito,
            meta: { pagamentoVia: 'CASSA_AUTO', idVNE: res.idVNE, vneStatus: 'partial', vneInserito: res.inserito, vneResto: res.resto },
        };
    }
    if (res.status === 'error') alert('Errore cassa: ' + (res.error || 'sconosciuto'));
    return { abort: true };
}

async function mostraModalServizi(date, pid, mod = '') {
    const entry = state.prenDB[date]?.find(e => e._pid === pid);
    const isSosp = mod === 'SOSPESO';
    const verbo = isSosp ? 'Segna sospeso' : 'Incassa';
    if (!entry) return [];

    const servizi = await loadServiziAttivi();
    if (servizi.length === 0) return [];

    // Lookup async voucher (valore reale) prima di disegnare il modal
    let voucherInfo = null;
    if (entry.voucherCodice && entry.voucherApplicato !== true) {
        const v = await getVoucher(entry.voucherCodice);
        if (v && v.stato === 'attivo' && (!v.dataScadenza || v.dataScadenza >= Date.now())) {
            voucherInfo = { codice: entry.voucherCodice, valore: pNum(v.valore) };
        }
    }

    // Codice amico valido solo per clienti nuovi: se il cliente era già nostro, niente sconto
    // (il flag resta sull'entry e viene salvato al saldo insieme al rollback dei contatori).
    if (entry.referral && entry.scontoReferralApplicato !== true && !entry.referralNonValido && entry.referralConfermato !== true) {
        if (await amicoGiaCliente(entry)) entry.referralNonValido = 'gia-cliente';
    }

    return new Promise(resolve => {
        const base = pNum(entry.prezzo);
        // Sconto referral: applicato se la prenotazione ha codice amico e non lo abbiamo già scontato.
        const scontoRefAttivo = !!entry.referral && !entry.referralNonValido && entry.scontoReferralApplicato !== true && base > 0;
        // Caparra pagata online: si scala dal prezzo (l'incasso dei €10 lo conta la chiusura da caparraOrdini)
        const caparraAttiva = pNum(entry.caparraImporto) > 0 && entry.caparraScalata !== true && base > 0;
        const calcola = (extraSum) => {
            const lordo = base + extraSum;
            let netto = lordo;
            const scontoRef = scontoRefAttivo ? Math.min(SCONTO_REFERRAL_EUR, netto) : 0;
            netto = Math.max(0, netto - scontoRef);
            const scontoVoucher = voucherInfo ? Math.min(voucherInfo.valore, netto) : 0;
            netto = Math.max(0, netto - scontoVoucher);
            const caparra = caparraAttiva ? Math.min(pNum(entry.caparraImporto), netto) : 0;
            netto = Math.max(0, netto - caparra);
            return { lordo, scontoRef, scontoVoucher, caparra, netto };
        };
        const iniziale = calcola(0);

        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px';

        const scontoRefRowHtml = scontoRefAttivo
            ? `<div style="display:flex;align-items:center;justify-content:space-between;padding:6px 14px;color:var(--amb);font:500 12px var(--f)">
                   <span>🎁 Sconto referral (${esc(entry.referral)})</span>
                   <span id="saScontoRef">−€${iniziale.scontoRef.toFixed(2)}</span>
               </div>`
            : (entry.referral && entry.referralNonValido
                ? `<div style="padding:6px 14px;color:var(--tx3);font:500 11px var(--f)">Codice amico ${esc(entry.referral)} non valido: il cliente aveva già lavato da noi → nessuno sconto</div>`
                : '');
        const caparraRowHtml = caparraAttiva
            ? `<div style="display:flex;align-items:center;justify-content:space-between;padding:6px 14px;color:#1a6b9a;font:500 12px var(--f)">
                   <span>💳 Caparra già pagata online</span>
                   <span>−€${iniziale.caparra.toFixed(2)}</span>
               </div>`
            : '';
        const scontoVoucherRowHtml = voucherInfo
            ? `<div style="display:flex;align-items:center;justify-content:space-between;padding:6px 14px;color:var(--grn);font:500 12px var(--f)">
                   <span>🎫 Voucher (${esc(voucherInfo.codice)})</span>
                   <span id="saScontoVoucher">−€${iniziale.scontoVoucher.toFixed(2)}</span>
               </div>`
            : '';

        overlay.innerHTML = `
            <div style="background:var(--bg2);border-radius:var(--r);padding:20px;width:100%;max-width:380px;box-shadow:0 12px 40px rgba(0,0,0,.5)">
                <div style="margin-bottom:14px">
                    <div style="font:700 17px var(--f);margin-bottom:4px">Ci sono servizi aggiuntivi?</div>
                    <div style="font:400 12px var(--f);color:var(--tx2)">${esc(entry.cliente)} · lavaggio <strong style="color:var(--tx)">€${base.toFixed(2)}</strong></div>
                </div>
                <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:14px">
                    ${servizi.map(s => `
                        <label style="display:flex;align-items:center;gap:12px;padding:11px 14px;background:var(--bg3);border-radius:var(--r2);border:1.5px solid var(--brd);cursor:pointer;transition:border-color .15s" onchange="this.style.borderColor=this.querySelector('input').checked?'var(--grn)':'var(--brd)'">
                            <input type="checkbox" class="sa-item" data-nome="${esc(s.nome)}" data-prezzo="${s.prezzo}" style="width:18px;height:18px;cursor:pointer;flex-shrink:0;accent-color:var(--grn)">
                            <span style="flex:1;font:500 14px var(--f)">${esc(s.nome)}</span>
                            <span style="font:700 13px var(--mono);color:var(--grn)">+€${s.prezzo.toFixed(2)}</span>
                        </label>
                    `).join('')}
                </div>
                ${scontoRefRowHtml}
                ${scontoVoucherRowHtml}
                ${caparraRowHtml}
                <div style="display:flex;align-items:center;justify-content:space-between;padding:10px 14px;background:var(--bg4);border-radius:var(--r2);margin-bottom:14px">
                    <span style="font:500 13px var(--f);color:var(--tx2)">${isSosp ? 'Totale in sospeso' : 'Totale da incassare'}</span>
                    <span id="saTot" style="font:700 20px var(--f);color:${isSosp ? 'var(--amb)' : 'var(--grn)'}">€${iniziale.netto.toFixed(2)}</span>
                </div>
                <div style="display:flex;gap:8px">
                    <button id="saSkip" class="btn" style="flex:1;color:var(--tx2)">Solo lavaggio</button>
                    <button id="saOk" class="btn btn-primary" style="flex:2;font:600 14px var(--f)${isSosp ? ';background:var(--amb);border-color:var(--amb)' : ''}">${verbo} €${iniziale.netto.toFixed(2)}</button>
                </div>
            </div>`;

        document.body.appendChild(overlay);

        overlay.querySelectorAll('.sa-item').forEach(chk => {
            chk.addEventListener('change', () => {
                let extraSum = 0;
                overlay.querySelectorAll('.sa-item:checked').forEach(c => extraSum += parseFloat(c.dataset.prezzo));
                const r = calcola(extraSum);
                overlay.querySelector('#saTot').textContent = '€' + r.netto.toFixed(2);
                overlay.querySelector('#saOk').textContent = verbo + ' €' + r.netto.toFixed(2);
                const sr = overlay.querySelector('#saScontoRef');
                if (sr) sr.textContent = '−€' + r.scontoRef.toFixed(2);
                const sv = overlay.querySelector('#saScontoVoucher');
                if (sv) sv.textContent = '−€' + r.scontoVoucher.toFixed(2);
            });
        });

        const close = (selected) => { document.body.removeChild(overlay); resolve(selected); };

        overlay.querySelector('#saSkip').addEventListener('click', () => close([]));
        overlay.querySelector('#saOk').addEventListener('click', () => {
            const sel = [];
            overlay.querySelectorAll('.sa-item:checked').forEach(c => sel.push({ nome: c.dataset.nome, prezzo: parseFloat(c.dataset.prezzo) }));
            close(sel);
        });
    });
}

// Badge ⏳ in lista se il cliente ha altri sospesi da saldare (esclusa questa prenotazione)
function sospBadge(e) {
    if (!e?.cliente || (e.saldato === 'SI' && e.saldo !== 'SOSPESO')) return '';
    const r = sospesiClienteDaSaldare(e.cliente, 'PREN-' + e._pid);
    if (!r.n) return '';
    return ` <span title="${r.n} sospesi da saldare — ${fEur(r.totale)}" style="font:700 9px var(--f);color:#fff;background:var(--red);padding:2px 7px;border-radius:10px;white-space:nowrap;vertical-align:middle">SOSPESI PRESENTI · ${r.n} · ${fEur(r.totale)}</span>`;
}

async function markPaid(date, pid, mod, serviziExtra = []) {
    const entry = state.prenDB[date]?.find(e => e._pid === pid);
    if (!entry) return;

    // Cliente con sospesi da saldare: avviso all'operatore prima di incassare
    await avvisaSospesiCliente(entry.cliente, 'PREN-' + pid);

    let extraMeta = {};
    let prezzoFinaleStr = entry.prezzo;

    if (serviziExtra && serviziExtra.length > 0) {
        const totale = pNum(entry.prezzo) + serviziExtra.reduce((s, x) => s + x.prezzo, 0);
        prezzoFinaleStr = String(totale);
        extraMeta.serviziAggiuntivi = serviziExtra;
        extraMeta.prezzoLavaggio = entry.prezzo;
    }

    // Sconto referral automatico (no-op se già applicato o assente).
    // L'operatore l'ha già visto nel modal "Servizi aggiuntivi", non rialertiamo.
    const sc = applicaScontoReferral(entry, prezzoFinaleStr);
    if (sc.meta) {
        prezzoFinaleStr = String(sc.prezzoFinale);
        Object.assign(extraMeta, sc.meta);
    }
    // Sconto voucher (cumulativo con il referral)
    const sv = await applicaScontoVoucher(entry, prezzoFinaleStr);
    if (sv.meta) {
        prezzoFinaleStr = String(sv.prezzoFinale);
        Object.assign(extraMeta, sv.meta);
    }
    // 💳 Caparra pagata online: in sede si incassa solo il resto (i €10 li conta la chiusura)
    if (pNum(entry.caparraImporto) > 0 && entry.caparraScalata !== true) {
        const base = pNum(prezzoFinaleStr);
        const cap = Math.min(pNum(entry.caparraImporto), base);
        prezzoFinaleStr = String(Math.max(0, base - cap));
        Object.assign(extraMeta, { caparraScalata: true, caparraScalataImporto: cap });
    }

    // Il cliente può chiedere la fattura anche al momento del pagamento:
    // popup rapido (No = un click). Se la prenotazione era già flaggata 🧾, salta.
    if ((mod === 'CONTANTI' || mod === 'POS') && !entry.richiedeFattura) {
        const rf = await chiediFatturaAlPagamento(entry);
        if (rf === null) return; // annullato: non incassare
        if (rf.fattura) {
            try {
                await fsUpdateDoc(fsDoc(db, 'prenotazioni', pid), { richiedeFattura: true, datiFattura: rf.dati });
                entry.richiedeFattura = true;
                entry.datiFattura = rf.dati;
                await salvaDatiFiscaliCRM(entry.cliente, rf.dati);
            } catch (e) { console.warn('flag fattura al pagamento:', e?.message); }
        }
    }

    if (mod === 'CONTANTI') {
        const prezzoEur = pNum(prezzoFinaleStr);
        const r = await gestisciCassaContanti(prezzoEur, pid);
        if (r.abort) return;
        if (r.ok) {
            extraMeta = { ...extraMeta, ...r.meta };
            if (r.effettivo) prezzoFinaleStr = String(r.effettivo);
        }
    }

    try {
        const upd = { saldato: 'SI', saldo: mod, ...extraMeta };
        if (prezzoFinaleStr !== entry.prezzo) upd.prezzo = prezzoFinaleStr;
        await fsUpdateDoc(fsDoc(db, "prenotazioni", pid), upd);
        Object.assign(entry, upd);

        // Codice amico non valido (cliente già nostro): niente conferma né voucher,
        // i contatori del referrer tornano come prima della prenotazione.
        if (entry.referral && entry.referralNonValido && entry.referralNonValidoSalvato !== true) {
            await rollbackReferralNonConfermato(entry);
            try {
                await fsUpdateDoc(fsDoc(db, "prenotazioni", pid), { referralNonValido: entry.referralNonValido, referralNonValidoSalvato: true });
                entry.referralNonValidoSalvato = true;
            } catch (e) { console.warn('referralNonValido flag fail:', e?.message); }
        }
        // Conferma referral (no-op se assente, non valido o già confermato)
        if (entry.referral && !entry.referralNonValido && entry.referralConfermato !== true) {
            await confermaReferral(entry);
            try {
                await fsUpdateDoc(fsDoc(db, "prenotazioni", pid), { referralConfermato: true });
            } catch (e) { console.warn('referralConfermato flag fail:', e?.message); }
        }

        // Marca voucher come utilizzato e rimuovi da indice referral
        if (entry.voucherCodice && entry.voucherApplicato === true && entry.voucherSegnato !== true) {
            const ok = await marcaVoucherUtilizzato(entry.voucherCodice, pid);
            if (ok) {
                try {
                    await fsUpdateDoc(fsDoc(db, "prenotazioni", pid), { voucherSegnato: true });
                    entry.voucherSegnato = true;
                } catch (e) { console.warn('voucherSegnato flag fail:', e?.message); }
            }
        }

        // Fattura immediata: prenotazione flaggata 🧾 → fattura FIC al saldo
        if (entry.richiedeFattura && !entry.ficDocId && (mod === 'CONTANTI' || mod === 'POS')) {
            await creaFatturaImmediata(entry, pid, pNum(prezzoFinaleStr));
        }

        renderPren();
        showThankYouToast(entry.cliente, pNum(prezzoFinaleStr));
        if (mod !== 'SOSPESO') mostraSuDisplay({ telefono: entry.telefono, nome: entry.cliente, importo: pNum(prezzoFinaleStr) });

        // Anagrafica CRM: le prenotazioni dal sito arrivano senza cliente in
        // anagrafica (il sito non può scrivere in `clienti`). Al pagamento il
        // cliente è reale → lo creiamo (o completiamo telefono/vettura se esiste).
        // Idempotente, vale anche per le prenotazioni manuali. (18/09/2026)
        try {
            const isNew = await autoSalvaCliente(entry.cliente, entry.vettura, entry.targa || '', entry.telefono || '');
            if (isNew) showWelcomeToast(entry.cliente);
            // Email + consenso marketing presi dal sito con il codice amico (23/10/2026)
            if (entry.email) {
                const crm = (state.clientiDB || []).find(c => (c.nome || '').toUpperCase() === String(entry.cliente || '').toUpperCase());
                if (crm?._id && (!crm.email || (entry.consensoMarketing === true && crm.consensoMarketing !== true))) {
                    const upd = { email: crm.email || entry.email };
                    if (entry.consensoMarketing === true) Object.assign(upd, { consensoMarketing: true, consensoMarketingTs: entry.consensoMarketingTs || Date.now(), consensoMarketingFonte: 'sito-codice-amico' });
                    await fsUpdateDoc(fsDoc(db, 'clienti', crm._id), upd);
                    Object.assign(crm, upd);
                }
            }
        } catch (e) { console.warn('CRM da pagamento:', e?.message); }
    } catch(e) { alert("Errore Cloud"); }
}

// ─── NO-SHOW: cliente non presentato (01/10/2026) ───
// Prima non esisteva uno stato: la prenotazione restava "da incassare" (sembrava un
// incasso dimenticato) o veniva forzata a €0 pagata POS (sporcava cassa, meteo e CRM).
// Ora: stato 'NO_SHOW', prezzo intatto, fuori da conteggi/incassi, visibile nel CRM.
export function isNoShow(e) { return e?.stato === 'NO_SHOW'; }

// Quanti no-show ha il cliente (per avvisare Skippa quando chiede conferma il giorno prima)
export function noShowCliente(nome, escludiPid = null) {
    const up = (nome || '').toUpperCase();
    if (!up) return 0;
    let n = 0;
    for (const entries of Object.values(state.prenDB || {}))
        for (const p of entries) if (isNoShow(p) && p._pid !== escludiPid && (p.cliente || '').toUpperCase() === up) n++;
    return n;
}

function noShowBadge(e) {
    const n = noShowCliente(e?.cliente, e?._pid);
    if (!n) return '';
    return ` <span title="${n} appuntament${n === 1 ? 'o' : 'i'} non presentato — chiedi conferma" style="font:700 9px var(--f);color:#fff;background:var(--tx3);padding:2px 7px;border-radius:10px;white-space:nowrap;vertical-align:middle">👻 ${n} NO-SHOW</span>`;
}

async function markNoShow(date, pid) {
    const entry = state.prenDB[date]?.find(e => e._pid === pid);
    if (!entry || entry.saldato === 'SI') return;
    if (!confirm(`${entry.cliente} non si è presentato?\nLa prenotazione resta in calendario (barrata) e nello storico cliente, ma non conta come lavaggio né come incasso.`)) return;
    const upd = { stato: 'NO_SHOW', noShowData: new Date().toLocaleDateString('it-IT'), noShowTs: Date.now(), saldato: '', saldo: '' };
    try {
        await fsUpdateDoc(fsDoc(db, "prenotazioni", pid), upd);
        Object.assign(entry, upd);
        renderPren();
    } catch(e) { alert("Errore Cloud"); return; }
    // 🛡️ Carta a garanzia (Stripe): penale solo se l'operatore conferma
    if (entry.stripePaymentMethodId && !entry.garanziaAddebitata) await addebitaPenale(entry);
}

async function addebitaPenale(entry) {
    const imp = pNum(entry.garanziaImporto) || 10;
    if (!confirm(`${entry.cliente} aveva lasciato la carta a garanzia.\n\nAddebito la penale di €${imp} per la mancata presentazione?\n(Se ha avvisato o c'è un motivo valido, premi Annulla.)`)) return;
    try {
        const r = await garanziaAddebitaCall(entry._pid);
        Object.assign(entry, { garanziaAddebitata: true, garanziaAddebitoImporto: r.importo });
        alert(r.giaFatto ? `Penale già addebitata in precedenza (€${r.importo}).` : `✅ Penale di €${r.importo} addebitata sulla carta del cliente.`);
        renderPren();
    } catch (e) { alert('⚠️ ' + (e?.message || 'Addebito non riuscito')); }
}

async function unmarkNoShow(date, pid) {
    const entry = state.prenDB[date]?.find(e => e._pid === pid);
    if (!entry || !isNoShow(entry)) return;
    try {
        await fsUpdateDoc(fsDoc(db, "prenotazioni", pid), { stato: '', noShowData: '', noShowTs: 0 });
        entry.stato = ''; entry.noShowData = ''; entry.noShowTs = 0;
        renderPren();
    } catch(e) { alert("Errore Cloud"); }
}

async function unmarkPaid(date, pid) {
    const entry = state.prenDB[date]?.find(e => e._pid === pid);
    if (!entry) return;
    try {
        await fsUpdateDoc(fsDoc(db, "prenotazioni", pid), { saldato: '', saldo: '' });
        entry.saldato = ''; entry.saldo = '';

        // Rollback referral se la prenotazione era stata confermata
        if (entry.referral && entry.referralConfermato === true) {
            await rollbackReferral(entry);
            try {
                await fsUpdateDoc(fsDoc(db, "prenotazioni", pid), { referralConfermato: false });
            } catch (e) { console.warn('referralConfermato rollback fail:', e?.message); }
        }

        renderPren();
    } catch(e) { alert("Errore Cloud"); }
}

async function delPren(date, pid) {
    const entry = state.prenDB[date]?.find(e => e._pid === pid);
    if (!entry) return;
    const motivazione = prompt(`Motivo cancellazione per ${entry.cliente}?`);
    if (!motivazione) return;

    try {
        await logDelete('PRENOTAZIONI', `${entry.cliente} - ${entry.vettura}`, motivazione);

        // Rollback contatori referral sulla prenotazione cancellata.
        // - non confermata → decrement totale + inAttesa
        // - confermata     → log warning, NON tocco (il voucher è già stato emesso
        //                    e il referrer potrebbe averlo già usato; l'admin
        //                    può eventualmente invalidare a mano dal pannello Voucher).
        if (entry.referral) {
            if (entry.referralConfermato === true) {
                console.warn('[delPren] prenotazione confermata cancellata, voucher gia\' emesso non viene revocato:', entry.referral);
            } else {
                try {
                    await rollbackReferralNonConfermato(entry);
                } catch (e) { console.warn('[delPren] rollback referral fail:', e?.message); }
            }
        }

        await fsDeleteDoc(fsDoc(db, "prenotazioni", pid));
        state.prenDB[date] = state.prenDB[date].filter(e => e._pid !== pid);
        renderPren();
    } catch(e) { alert("Errore Cloud"); }
}

async function editPren(date, pid) {
    const entry = state.prenDB[date]?.find(e => e._pid === pid);
    if (!entry) return;
    
    const nuovoCliente = prompt('Nominativo:', entry.cliente);
    if (nuovoCliente === null) return;
    const nuovaVettura = prompt('Vettura:', entry.vettura);
    if (nuovaVettura === null) return;
    const nuovoPrezzo = prompt('Prezzo €:', entry.prezzo);
    if (nuovoPrezzo === null) return;
    // Validazione numerica (accetta "25", "25,50", "25.50")
    const prezzoTrim = nuovoPrezzo.trim();
    const prezzoNum = parseFloat(prezzoTrim.replace(',', '.'));
    if (prezzoTrim && (isNaN(prezzoNum) || prezzoNum < 0)) {
        alert("⚠️ Prezzo non valido! Usa un numero (es. 25 oppure 25,50).");
        return;
    }
    const nuoveNote = prompt('Note:', entry.note || '');
    if (nuoveNote === null) return;

    const updates = {
        cliente: normalizeName(nuovoCliente),
        vettura: normalizeName(nuovaVettura),
        prezzo: prezzoTrim,
        note: nuoveNote.trim()
    };

    // Sconto referral automatico (idempotente).
    // Si applica solo se la prenotazione ha un codice referral e non è già stato applicato.
    const sc = applicaScontoReferral(entry, prezzoTrim);
    if (sc.meta) {
        updates.prezzo = String(sc.prezzoFinale);
        Object.assign(updates, sc.meta);
        alert(`💰 Sconto referral applicato\n\nCodice amico: ${entry.referral}\nPrezzo inserito: €${pNum(prezzoTrim)}\nSconto: −€${sc.meta.scontoReferral}\nPrezzo finale: €${sc.prezzoFinale}`);
    }

    try {
        await fsUpdateDoc(fsDoc(db, "prenotazioni", pid), updates);
        Object.assign(entry, updates);
        renderPren();
    } catch(e) { alert("Errore Cloud"); }
}

function _parseIta(s) {
    if (!s) return null;
    const [d, m, y] = s.split('/');
    return y ? new Date(+y, +m - 1, +d) : null;
}

// Applica lo sconto -€5 per chi usa un codice referral altrui (best effort,
// idempotente: se già applicato non rifa). Ritorna prezzo finale + meta da
// salvare insieme alla prenotazione.
function applicaScontoReferral(entry, prezzoBase) {
    const base = pNum(prezzoBase);
    if (!entry?.referral || entry.referralNonValido) return { prezzoFinale: base, meta: null };
    if (entry.scontoReferralApplicato === true) return { prezzoFinale: base, meta: null };
    if (base <= 0) return { prezzoFinale: base, meta: null };

    const sconto = Math.min(SCONTO_REFERRAL_EUR, base);
    const finale = Math.max(0, base - sconto);
    return {
        prezzoFinale: finale,
        meta: {
            prezzoOrigine: base,
            scontoReferral: sconto,
            scontoReferralApplicato: true
        }
    };
}

// Applica lo sconto del voucher €5 (best effort, idempotente).
// Async perché deve fetchare /vouchers/{codice} per leggere il valore.
async function applicaScontoVoucher(entry, prezzoBase) {
    const base = pNum(prezzoBase);
    if (!entry?.voucherCodice) return { prezzoFinale: base, meta: null };
    if (entry.voucherApplicato === true) return { prezzoFinale: base, meta: null };
    if (base <= 0) return { prezzoFinale: base, meta: null };

    const v = await getVoucher(entry.voucherCodice);
    if (!v) return { prezzoFinale: base, meta: null };
    if (v.stato !== 'attivo') return { prezzoFinale: base, meta: null };
    if (v.dataScadenza && v.dataScadenza < Date.now()) return { prezzoFinale: base, meta: null };

    const valoreV = pNum(v.valore);
    const sconto = Math.min(valoreV, base);
    const finale = Math.max(0, base - sconto);
    return {
        prezzoFinale: finale,
        meta: {
            scontoVoucher: sconto,
            voucherApplicato: true
        }
    };
}

export function renderTap() {
    const tb = document.getElementById('tapTb');
    if (!tb) return;

    // Usa la data selezionata nel selettore, non la data di sistema
    const iso = document.getElementById('prenData')?.value;
    const selDataIta = iso ? iso.split('-').reverse().join('/') : new Date().toLocaleDateString('it-IT');
    const selDate = iso ? new Date(iso + 'T00:00:00') : new Date();
    selDate.setHours(0, 0, 0, 0);

    // In lavorazione: status=IN (qualunque giorno), oppure OUT ma usciti DOPO la data selezionata
    const inLav = state.tapDB.filter(t => {
        if (t.status === 'IN') return true;
        if (t.status === 'OUT') {
            const dOut = _parseIta(t.dataOut);
            return dOut && dOut > selDate;
        }
        return false;
    });

    // Prenotate (ingresso futuro o arrivo da confermare): sezione "In arrivo" sopra la tabella
    const inArrivo = state.tapDB.filter(t => t.status === 'PRENOTATA').sort((a, b) => toISO(a.dataIn).localeCompare(toISO(b.dataIn)));
    let arrSection = document.getElementById('tapArrSection');
    if (!arrSection) {
        arrSection = document.createElement('div');
        arrSection.id = 'tapArrSection';
        tb.closest('.tbl-wrap')?.before(arrSection);
    }
    const oggiISO = fmtDI(new Date());
    arrSection.innerHTML = !inArrivo.length ? '' : `
        <div style="margin-bottom:6px;font:600 11px var(--mono);color:var(--blu);text-transform:uppercase;letter-spacing:0.5px">📅 In arrivo (${inArrivo.length})</div>
        <div class="tbl-wrap" style="margin-bottom:14px"><table class="tbl"><thead><tr><th>Ingresso</th><th>Cliente</th><th>Modello</th><th>Targa</th><th>Prezzo</th><th>Note</th><th></th><th></th></tr></thead><tbody>
        ${inArrivo.map(t => {
            const di = toISO(t.dataIn);
            const badge = di < oggiISO ? '<span class="badge r">in ritardo</span>' : di === oggiISO ? '<span class="badge a">arriva oggi</span>' : '';
            return `<tr>
                <td style="font:500 11px var(--mono)">${esc(t.dataIn)} ${badge}</td>
                <td><strong>${esc(t.cliente)}</strong></td>
                <td>${esc(t.modello)}</td>
                <td style="font:500 11px var(--mono)">${esc(t.targa)}</td>
                <td style="font-weight:600">€${pNum(t.prezzo)}</td>
                <td style="font-size:11px;color:var(--tx2)">${esc(t.note || '')}</td>
                <td><button class="btn arr-tap" data-id="${t._id}" title="L'auto è arrivata: passa in lavorazione con la data di oggi">🚗 Arrivata</button></td>
                <td><button class="act-btn del del-tap" data-id="${t._id}">✕</button></td></tr>`;
        }).join('')}</tbody></table></div>`;

    // Completate nel giorno selezionato
    const outData = state.tapDB.filter(t => t.status === 'OUT' && t.dataOut === selDataIta && !nascondiContante(t.pagamento, toISO(t.dataOut)));

    let html = '';
    if (inLav.length === 0) {
        html = '<tr><td colspan="8" class="empty">Nessuna tappezzeria in lavorazione</td></tr>';
    } else {
        inLav.forEach(t => {
            html += `<tr>
                <td style="font:400 11px var(--mono)">${t.dataIn}</td>
                <td><strong>${esc(t.cliente)}</strong>${t.richiedeFattura ? (t.ficNumero ? ` <span title="Fattura n. ${esc(String(t.ficNumero))} creata su FIC">🧾✅</span>` : ' <span title="Richiesta fattura — verrà creata al pagamento">🧾</span>') : ''}</td>
                <td>${esc(t.modello)}</td>
                <td style="font:500 11px var(--mono)">${esc(t.targa)}</td>
                <td style="font-weight:600">€${pNum(t.prezzo)}</td>
                <td style="font-size:11px;color:var(--tx2)">${esc(t.note || '')}</td>
                <td>
                    <button class="btn pay-tap" data-id="${t._id}" data-mod="CONTANTI">💵</button>
                    <button class="btn pay-tap" data-id="${t._id}" data-mod="POS">💳</button>
                    <button class="btn pay-tap" data-id="${t._id}" data-mod="SOSPESO" style="border-color:var(--amb);color:var(--amb)">⏳</button>
                </td>
                <td><button class="act-btn del del-tap" data-id="${t._id}">✕</button></td></tr>`;
        });
    }
    tb.innerHTML = html;

    // Sezione completate oggi
    let outSection = document.getElementById('tapOutSection');
    if (!outSection) {
        outSection = document.createElement('div');
        outSection.id = 'tapOutSection';
        tb.closest('.tbl-wrap')?.after(outSection);
    }

    if (outData.length > 0) {
        let outHtml = `<div style="margin-top:14px;margin-bottom:6px;font:600 11px var(--mono);color:var(--tx3);text-transform:uppercase;letter-spacing:0.5px">✅ Completate ${selDataIta}</div>
        <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Entrata</th><th>Uscita</th><th>Cliente</th><th>Modello</th><th>Targa</th><th>Prezzo</th><th>Note</th><th>Pagamento</th></tr></thead><tbody>`;
        outData.forEach(t => {
            outHtml += `<tr style="opacity:0.6">
                <td>${t.dataIn}</td>
                <td>${t.dataOut || '—'}</td>
                <td>${esc(t.cliente)}${t.ficNumero ? ` <span title="Fattura n. ${esc(String(t.ficNumero))}">🧾✅</span>` : ''}</td>
                <td>${esc(t.modello)}</td>
                <td>${esc(t.targa)}</td>
                <td style="font-weight:600">€${pNum(t.prezzo)}</td>
                <td style="font-size:11px;color:var(--tx2)">${esc(t.note || '')}</td>
                <td><span class="badge ${t.pagamento === 'SOSPESO' ? 'a' : 'b'}">${t.pagamento || '—'}</span></td>
            </tr>`;
        });
        outHtml += '</tbody></table></div>';
        outSection.innerHTML = outHtml;
    } else {
        outSection.innerHTML = '';
    }
}

async function addTap() {
    const msg = document.getElementById('tapMsg');
    const inputNome = document.getElementById('tCliente').value;
    const modelloRaw = document.getElementById('tModello').value;
    const prezzoRaw = document.getElementById('tPrezzo').value.trim();

    const targaRaw = document.getElementById('tTarga').value.trim();
    if(!inputNome.trim() || !modelloRaw.trim() || !prezzoRaw || !targaRaw) {
        if(msg) { msg.style.color = 'var(--red)'; msg.textContent = '⚠️ Compila Cliente, Modello, Targa e Prezzo!'; }
        if(!targaRaw) document.getElementById('tTarga').focus();
        return;
    }

    // Hard autocomplete: scelta obbligata se ci sono simili
    const clienteFinale = await checkClienteDuplicato(inputNome);
    if (clienteFinale === null) return;

    const telefono = (document.getElementById('tTelefono')?.value || '').trim();
    if (telefono && !validaTelefono(telefono)) {
        if(msg) { msg.style.color = 'var(--red)'; msg.textContent = '⚠️ Telefono non valido — inserisci almeno 9 cifre'; }
        document.getElementById('tTelefono')?.focus();
        return;
    }
    // Data ingresso: oggi di default; se futura è una tappezzeria prenotata (stato PRENOTATA),
    // non ancora in lavorazione (non pesa sul carico personale meteo) — 02/10/2026
    const oggiISO = fmtDI(new Date());
    const dataInISO = document.getElementById('tDataIn')?.value || oggiISO;
    const prenotata = dataInISO > oggiISO;
    const obj = {
        dataIn: dataInISO.split('-').reverse().join('/'),
        cliente: clienteFinale,
        modello: normalizeName(modelloRaw),
        targa: normalizeName(document.getElementById('tTarga').value),
        telefono,
        prezzo: prezzoRaw,
        note: (document.getElementById('tNote')?.value || '').trim(),
        status: prenotata ? 'PRENOTATA' : 'IN', pagamento: '', dataOut: '',
        sedeId: state.sedeAttiva
    };
    try {
        const ref = await fsAddDoc(fsCollection(db, "tappezzeria"), obj);
        obj._id = ref.id;
        state.tapDB.push(obj);
        
        // Auto-salva cliente nel CRM. Tappezzeria non raccoglie tel:
        // se il cliente era già nel CRM con tel noto, il toast benvenuto può
        // comunque scattare (in caso di prima interazione con noi).
        const isNewClient = await autoSalvaCliente(obj.cliente, obj.modello, obj.targa, '');

        renderTap();
        ['tCliente','tModello','tTarga','tTelefono','tPrezzo','tNote','tDataIn'].forEach(id => { const el = document.getElementById(id); if(el) el.value = ''; });

        // Se è un nuovo cliente con telefono valido nel CRM, propone benvenuto
        if (isNewClient) showWelcomeToast(obj.cliente);
        if(msg) { msg.style.color = 'var(--grn)'; msg.textContent = prenotata ? `📅 Tappezzeria prenotata per il ${obj.dataIn}` : 'Tappezzeria registrata!'; setTimeout(() => msg.textContent = '', 2500); }
    } catch(e) { console.error(e); if(msg) { msg.style.color = 'var(--red)'; msg.textContent = '⚠️ Errore connessione Cloud'; } }
}

async function handleTapActions(e) {
    const btn = e.target.closest('button');
    const id = btn?.dataset.id;
    if (!id) return;
    if (btn.classList.contains('pay-tap')) {
        btn.disabled = true;
        try { await markPaidTap(id, btn.dataset.mod); } finally { btn.disabled = false; }
    } else if (btn.classList.contains('del-tap')) {
        delTap(id);
    } else if (btn.classList.contains('arr-tap')) {
        btn.disabled = true;
        try { await arrivataTap(id); } finally { btn.disabled = false; }
    }
}

// Tappezzeria prenotata → auto arrivata: in lavorazione con la data reale d'ingresso
async function arrivataTap(id) {
    const t = state.tapDB.find(x => x._id === id);
    if (!t || t.status !== 'PRENOTATA') return;
    const oggi = new Date().toLocaleDateString('it-IT');
    const upd = { status: 'IN', dataIn: oggi, ...(t.dataIn !== oggi ? { dataInPrevista: t.dataIn } : {}) };
    try {
        await fsUpdateDoc(fsDoc(db, 'tappezzeria', id), upd);
        Object.assign(t, upd);
        renderTap();
    } catch (e) { alert('Errore Cloud'); }
}

async function markPaidTap(id, modDefault) {
    const t = state.tapDB.find(x => x._id === id);
    if (!t) return;

    await avvisaSospesiCliente(t.cliente, 'TAP-' + id);

    // Popup richiesta fattura al pagamento (come i lavaggi)
    if ((modDefault === 'CONTANTI' || modDefault === 'POS') && !t.richiedeFattura) {
        const rf = await chiediFatturaAlPagamento(t);
        if (rf === null) return; // annullato: non incassare
        if (rf.fattura) {
            try {
                await fsUpdateDoc(fsDoc(db, 'tappezzeria', id), { richiedeFattura: true, datiFattura: rf.dati });
                t.richiedeFattura = true;
                t.datiFattura = rf.dati;
                await salvaDatiFiscaliCRM(t.cliente, rf.dati);
            } catch (e) { console.warn('flag fattura tappezzeria:', e?.message); }
        }
    }

    let modUp = modDefault;
    let extraMeta = {};
    let prezzoFinaleStr = t.prezzo;

    if (modUp === 'CONTANTI') {
        const pag = await richiediPagamento(parseFloat(t.prezzo) || 0, t.cliente + ' — ' + t.modello, 'TAP-' + id);
        if (!pag) return;
        modUp = pag.mod;
        prezzoFinaleStr = String(pag.prezzoFinale);
        extraMeta = pag.meta || {};
    } else if (modUp === 'POS') {
        modUp = 'POS';
    }

    const dataOut = new Date().toLocaleDateString('it-IT');
    const dataISO = fmtDI(new Date());
    const upd = { status: 'OUT', pagamento: modUp, dataOut, ...extraMeta };
    if (prezzoFinaleStr !== t.prezzo) upd.prezzo = prezzoFinaleStr;

    try {
        await fsUpdateDoc(fsDoc(db, "tappezzeria", id), upd);
        Object.assign(t, upd);

        if (modUp !== 'SOSPESO') {
            showThankYouToast(t.cliente, parseFloat(prezzoFinaleStr) || 0);
            const imp = parseFloat(prezzoFinaleStr) || 0;
            if (modUp !== 'FATTURATO') mostraSuDisplay({ telefono: t.telefono, nome: t.cliente, importo: imp });
            await fsAddDoc(fsCollection(db, "primaNota"), {
                DATA: dataOut, dataISO,
                'CENTRO DI COSTO': 'LAVAGGIO', Categoria: 'LAVAGGIO',
                'PRIMANOTA CLIENTI/FORNITORI': 'TAPPEZZERIA ' + (t.cliente || '') + ' ' + (t.modello || ''),
                Descrizione: 'TAPPEZZERIA ' + (t.cliente || '') + ' ' + (t.modello || ''),
                ENTRATA: imp, Entrata: imp,
                USCITE: 0, Uscite: 0, SOSPESO: 0, Sospeso: 0,
                "MODALITA'": modUp, timestamp: Date.now(),
                sedeId: state.sedeAttiva
            }).catch(e => console.warn("Errore Prima Nota tappezzeria:", e));
        }

        // Fattura immediata anche per tappezzeria flaggata 🧾
        if (t.richiedeFattura && !t.ficDocId && (modUp === 'CONTANTI' || modUp === 'POS')) {
            await creaFatturaImmediata(t, id, parseFloat(prezzoFinaleStr) || 0, { collection: 'tappezzeria', label: 'Tappezzeria' });
        }

        renderTap();
        renderCassa();
    } catch(e) { alert("Errore Cloud"); }
}

async function delTap(id) {
    const t = state.tapDB.find(x => x._id === id);
    if (!t) return;
    const motivazione = prompt("Motivo cancellazione tappezzeria?");
    if (!motivazione || motivazione.trim() === '') { alert("❌ Cancellazione annullata: motivazione mancante."); return; }
    try {
        await logDelete('TAPPEZZERIA', `${t.cliente} - ${t.modello}`, motivazione.trim());
        await fsDeleteDoc(fsDoc(db, "tappezzeria", id));
        state.tapDB = state.tapDB.filter(x => x._id !== id);
        renderTap();
        renderCassa();
    } catch(e) { alert("Errore Cloud"); }
}
