import { state } from '../state.js';

export function initNavigazione() {
    // Usa l'overlay già presente nell'HTML (id="sidebarOverlay")
    const overlay = document.getElementById('sidebarOverlay');
    const sidebar = document.getElementById('sidebar');
    const closeBtn = document.getElementById('sbClose');

    // --- Funzioni apri/chiudi ---
    function openSidebar() {
        if (!sidebar) return;
        sidebar.classList.add('open');
        if (overlay) overlay.classList.add('show');
        document.body.style.overflow = 'hidden';
    }

    function closeSidebar() {
        if (!sidebar) return;
        sidebar.classList.remove('open');
        if (overlay) overlay.classList.remove('show');
        document.body.style.overflow = '';
    }

    // --- Hamburger ---
    document.querySelectorAll('.mob-toggle').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (sidebar && sidebar.classList.contains('open')) {
                closeSidebar();
            } else {
                openSidebar();
            }
        });
    });

    // --- Overlay chiude ---
    if (overlay) overlay.addEventListener('click', closeSidebar);

    // --- Bottone ✕ chiude ---
    if (closeBtn) closeBtn.addEventListener('click', closeSidebar);

    // --- Swipe left chiude ---
    let touchStartX = 0;
    let touchStartY = 0;
    if (sidebar) {
        sidebar.addEventListener('touchstart', (e) => {
            touchStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
        }, { passive: true });

        sidebar.addEventListener('touchend', (e) => {
            const dx = e.changedTouches[0].clientX - touchStartX;
            const dy = Math.abs(e.changedTouches[0].clientY - touchStartY);
            if (dx < -60 && dy < 100) closeSidebar();
        }, { passive: true });
    }

    // --- Click su voci di menu ---
    document.querySelectorAll('.sb-item').forEach(item => {
        item.addEventListener('click', (e) => {
            e.preventDefault();
            let pageId = item.getAttribute('data-page');
            if (!pageId) {
                const idAttr = item.getAttribute('id');
                if (idAttr) pageId = idAttr.replace('nav-', '');
            }
            if (pageId) goPage(pageId);
        });
    });

    // --- Blocco presenze del mattino: ricontrolla a dati aggiornati e allo scattare del giorno ---
    document.addEventListener('presenzeAggiornate', verificaBloccoPresenze);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) verificaBloccoPresenze(); });
    setInterval(() => {
        if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
        verificaBloccoPresenze();
    }, 60000);

    // --- Logout ---
    const logoutBtn = sidebar?.querySelector('.sb-logout');
    if (logoutBtn) {
        logoutBtn.addEventListener('click', closeSidebar);
    }
}

// ─── BLOCCO DEL MATTINO: PRIMA LE PRESENZE ───
// L'operatore a Lungomare (lun–sab) non apre nessun'altra sezione finché non ha salvato le
// presenze di oggi. L'admin non è mai bloccato. Se le presenze non sono state lette (rete,
// permessi) non si blocca: meglio lavorare senza controllo che restare chiusi fuori.
const SEDI_BLOCCO_PRESENZE = ['lungomare'];

export function presenzeMancanti() {
    if (!state.currentUser || state.currentUser.role === 'admin') return false;
    if (!SEDI_BLOCCO_PRESENZE.includes(state.sedeAttiva)) return false;
    if (state._presenzeSede !== state.sedeAttiva) return false;
    const d = new Date();
    if (d.getDay() === 0) return false; // domenica chiuso
    const oggi = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return !(state.presenzeDB || []).some(p => p.dataISO === oggi && (Number(p.costoTotale) > 0 || p.chiuso));
}

function avvisoBloccoPresenze(mostra, evidenzia) {
    let box = document.getElementById('prezBlocco');
    document.body.classList.toggle('blocco-presenze', mostra);
    if (!mostra) { box?.remove(); return; }
    if (!box) {
        box = document.createElement('div');
        box.id = 'prezBlocco';
        box.style.cssText = 'margin:0 0 14px;padding:14px 16px;border-radius:12px;border:2px solid var(--red);background:var(--red1);color:var(--tx);font:600 15px var(--f);transition:transform .15s';
        box.textContent = `🔒 Prima di iniziare inserisci le presenze di oggi (${new Date().toLocaleDateString('it-IT')}): scrivi la paga di chi è presente e premi Salva. Le altre sezioni si aprono subito dopo.`;
        // Giornata di chiusura (pioggia, festivo): sblocca senza presenze, resta scritto sul giorno
        const btn = document.createElement('button');
        btn.className = 'btn';
        btn.textContent = '🚫 Oggi chiusi';
        btn.title = 'Oggi non si lavora: segna la giornata come chiusa e sblocca la dashboard';
        btn.style.cssText = 'display:block;margin-top:10px';
        btn.addEventListener('click', () => document.dispatchEvent(new Event('presenzeOggiChiuso')));
        box.appendChild(btn);
        document.getElementById('page-presenze')?.prepend(box);
    }
    if (evidenzia) {
        box.style.transform = 'scale(1.02)';
        setTimeout(() => { box.style.transform = ''; }, 250);
        box.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
}

// Da chiamare quando cambiano i dati (avvio, cambio sede, presenze salvate) o passa il tempo
export function verificaBloccoPresenze() {
    const mancanti = presenzeMancanti();
    const pagina = document.querySelector('.page.show')?.id;
    if (mancanti && pagina !== 'page-presenze') goPage('presenze');
    else avvisoBloccoPresenze(mancanti, false);
}

export function goPage(id) {
    const bloccato = presenzeMancanti();
    const respinto = bloccato && id !== 'presenze';
    if (respinto) id = 'presenze';
    avvisoBloccoPresenze(bloccato, respinto);

    document.querySelectorAll('.page').forEach(p => p.classList.remove('show'));
    document.querySelectorAll('.sb-item').forEach(i => i.classList.remove('on'));

    const pageTarget = document.getElementById('page-' + id);
    if (pageTarget) pageTarget.classList.add('show');

    const nav = document.getElementById('nav-' + id);
    if (nav) nav.classList.add('on');

    const titles = {
        cassa: ['💶', 'Incasso Giornaliero'],
        dashboard: ['📈', 'Dashboard Analitica'],
        abbonamenti: ['🅿️', 'Abbonamenti'],
        giornalieri: ['🎟️', 'Parcheggio a Ore'],
        parchsmart: ['🔐', 'Parcheggio Smart'],
        prenotazioni: ['📋', 'Prenotazioni'],
        sospesi: ['⏳', 'Sospesi'],
        presenze: ['👷', 'Presenze Dipendenti'],
        clienti: ['👥', 'Clienti / CRM'],
        fidelai: ['💎', 'FidelAI — Riscatti & Card'],
        magazzino: ['📦', 'Magazzino'],
        report: ['💰', 'Report Finanziario'],
        cancellazioni: ['🗑️', 'Registro Cancellazioni'],
        servizi: ['⭐', 'Servizi Aggiuntivi'],
        marketing: ['📲', 'SMS Reminder'],
        referral: ['🤝', 'Porta un Amico'],
        vouchers: ['🎫', 'Voucher Sconto']
    };
    const t = titles[id] || ['', ''];

    const pIcon = document.getElementById('pageIcon');
    const pTitle = document.getElementById('pageTitle');
    if (pIcon) pIcon.textContent = t[0];
    if (pTitle) pTitle.textContent = t[1];

    // Chiudi sidebar mobile
    const sidebar = document.getElementById('sidebar');
    const overlay = document.getElementById('sidebarOverlay');
    if (sidebar) sidebar.classList.remove('open');
    if (overlay) overlay.classList.remove('show');
    document.body.style.overflow = '';

    document.dispatchEvent(new CustomEvent('pageChanged', { detail: { pageId: id } }));
}
