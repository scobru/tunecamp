# Internazionalizzazione (i18n) di TuneCamp — Piano Agile

**Obiettivo:** Rilasciare TuneCamp con supporto completo dell'interfaccia utente per almeno **due lingue — Inglese (`en`) e Italiano (`it`)** — con un'architettura che consenta di aggiungere ulteriori localizzazioni in seguito senza modificare il codice dei componenti.

**Stato:** Implementato (piano storico — `react-i18next` e `webapp/src/i18n/locales/{en,it}/` sono attivi; mantenuto come riferimento e backlog residuo)  
**Proprietario:** _TBD_  
**Target:** 3 sprint (~6 settimane, 1 dev part-time)

---

## 1. Contestualizzazione & Stato Attuale

- La webapp è basata su **React 19 + Vite + TypeScript**, con store Zustand, TanStack Query e React Router (`webapp/src`, ~113 file `.tsx`, 42 pagine, 69 componenti).
- **Attualmente non è installato alcun framework i18n.** Tutti i testi dell'interfaccia sono hardcoded in linea nel JSX.
- I testi rappresentano una **miscela di inglese e italiano** (ad esempio la configurazione guidata admin era in italiano; ora tradotta in inglese). Questa incoerenza è esattamente ciò che il piano risolve a livello strutturale.
- Le documentazioni offrono già una versione speculare in italiano in `docs/it/`, dimostrando che l'intento bilingue è presente — lo estendiamo ora all'interfaccia utente del prodotto.

**Principio di progettazione:** L'inglese è la **lingua sorgente/predefinita** (fallback). L'italiano è il primo target tradotto. Ogni stringa risiede in un file risorsa associato a una chiave identificativa stabile, mai inline.

---

## 2. Stack Consigliato

| Ambito | Scelta | Motivazione |
|---|---|---|
| Framework | **`react-i18next` + `i18next`** | Standard di fatto per React, basato su hook (`useTranslation`), integrato con Vite, supporta interpolazione/plurali/namespace, caricamento pigro. |
| Rilevamento lingua | `i18next-browser-languagedetector` | Legge `localStorage` → lingua browser `navigator.language`, con catena di fallback appropriata. |
| Formattazione (date/numeri/valute) | `Intl` (integrato) via formattatori `Intl` i18next | Nessuna dipendenza aggiuntiva; la valuta è fondamentale per lo Store. |
| Archiviazione preferenza utente | Chiave `localStorage` `tc_lang` **+** salvataggio per-utente via API impostazioni (opzionale, Sprint 3) | Gli utenti anonimi ottengono una preferenza locale; gli utenti autenticati la salvano sul profilo. |

---

## 3. Epiche e Struttura dei File Risorsa

### EPIC A — Fondamenta i18n
Installare e collegare il framework; l'app renderizza attraverso il layer di traduzione con l'inglese come unica lingua (completamente coperta). Nessun cambiamento visibile all'avvio.

### EPIC B — Estrazione Stringhe e Catalogo Inglese
Sostituire ogni stringa UI hardcoded con `t('chiave')` e popolare il catalogo `en`. È la parte più corposa e procede **incrementalmente, namespace per namespace**, senza bloccare le release.

### EPIC C — Traduzione Italiana
Produrre il catalogo `it` per ogni chiave estratta, con revisione linguistica e verifica di valute, date e pluralizzazione.

### EPIC D — Selettore Lingua e Persistenza
Selettore lingua nell'interfaccia (header/impostazioni), rilevamento, persistenza, sincronizzazione di `<html lang>` e preferenza opzionale lato server per utente.

### EPIC E — QA, Guardrail e Documentazione
Regola lint per bloccare nuove stringhe hardcoded, report delle chiavi mancanti, test pseudo-localizzazione e documentazione per i contributori per evitare regressioni.

```
webapp/src/i18n/
  index.ts                 # Configurazione e inizializzazione i18next
  locales/
    en/
      common.json          # pulsanti, etichette generiche, navigazione
      admin.json           # pannelli admin + configurazione guidata
      auth.json            # login / registrazione / password
      player.json          # player, in riproduzione, coda
      store.json           # negozio, checkout, pagamenti
      errors.json          # errori + messaggi di toast
    it/
      common.json
      admin.json
      ...
```

---

## 4. Articolazione degli Sprint

### Sprint 1 — Fondamenta + Primo Slice Verticale
- [ ] **A1** Aggiungere le dipendenze (`i18next`, `react-i18next`, `i18next-browser-languagedetector`); creare `src/i18n/index.ts`; avvolgere il provider `<App>` in `main.tsx`.
- [ ] **A2** Definire la lista dei namespace + struttura vuota `en`/`it`; tipi TS per le chiavi.
- [ ] **B1** Estrarre **`common.json`** (navigazione, pulsanti: Salva/Annulla/Avanti/Indietro, etichette generiche).
- [ ] **B2** Estrarre **`admin.json`** a partire dalla **Configurazione Guidata** + `auth.json`.
- [ ] **C0** Fornire valori `it` per tutte le chiavi estratte in questo sprint.
- [ ] **D1** Selettore lingua essenziale (EN/IT) nell'header, collegato a `i18n.changeLanguage` + `localStorage`.

### Sprint 2 — Estrazione Estesa
- [ ] **B3** `player.json` — player, coda, in riproduzione.
- [ ] **B4** `store.json` — negozio, pagine pubblicazioni/album, checkout, stati di pagamento.
- [ ] **B5** `errors.json` — toast, validazione form, errori API.
- [ ] **B6** Copertura delle pagine/componenti rimanenti (social, playlist, profili, pannelli admin).
- [ ] **C1** Catalogo italiano per tutte le chiavi dello Sprint 2 + revisione linguistica.
- [ ] **D2** Date/ore relative tramite formattatori `Intl`.

### Sprint 3 — Indurimento, Persistenza & Guardrail
- [ ] **D3** Salvare la lingua per utente autenticato via API impostazioni; sincronizzare `<html lang>`.
- [ ] **E1** Regola ESLint per bloccare nuove stringhe hardcoded nel JSX.
- [ ] **E2** Controllo CI / script che segnala chiavi mancanti nelle traduzioni.
- [ ] **E3** Dev toggle per pseudo-localizzazione.
- [ ] **B7** Passata finale sulla coda lunga (pannelli admin secondari, stati vuoti, tooltip, `aria-label`, `<title>`/meta).
- [ ] **C2** Revisione finale QA in italiano con madrelingua (scobru) per tono e terminologia.
- [ ] **E4** Documentazione per contributori: `docs/i18n.md` e nota in `docs/development-guide.md`.

---

## 5. Backlog / Futuro (fuori dallo scope MVP bilingue)

- Ulteriori lingue (ES, FR, DE) — immediate una volta pronta la pipeline.
- Stringhe renderizzate lato server / esposte in federazione e template email/notifiche.
- Localizzazione dei **contenuti generati dagli utenti** (descrizioni release, bio) — esplicitamente **fuori scope**: si localizza l'interfaccia, non il catalogo.
- Integrazione con piattaforme di traduzione (Crowdin/Weblate) se si uniscono traduttori della community.
- Supporto layout RTL (solo quando verrà aggiunta una lingua RTL).

---

## 6. Decisioni Chiave e Convenzioni

1. **Lingua sorgente = `en`.** Tutte le chiavi nascono prima in inglese; `en` è sempre il fallback.
2. **Nessuna stringa inline.** Ogni testo visibile usa `t('namespace:key')`, verificato da lint.
3. **Chiavi semantiche stabili** (`wizard.step.profile.title`), non testo inglese usato come chiave.
4. **Namespace per area funzionale**, caricati in lazy-load per rotta per contenere i bundle.
5. **Interpolazione al posto della concatenazione** per variabili e plurali (`t('store.items', { count })`).
6. **Definition of Done per ogni PR UI:** le nuove stringhe devono esistere in `en` **e** `it`.

---

## 7. Rischi e Mitigazioni

| Rischio | Mitigazione |
|---|---|
| L'estrazione è ampia (113 file) e può fermarsi a metà | Procedere per namespace, rilasciabile a ogni passo; il fallback inglese evita rotture UI. |
| Nuove PR reintroducono stringhe hardcoded | Guardrail ESLint (E1) + checklist DoD. |
| L'italiano resta indietro rispetto all'inglese | Report CI delle chiavi mancanti (E2) + fallback su inglese. |
| Errori su valute/numeri/date nello Store | Centralizzare sui formattatori `Intl` con test dedicati per EUR/USD e formato date IT. |
| Regressione della dimensione bundle | Lazy loading per namespace monitorato con il report di `vite build`. |

---

## 8. Primo Passo Concreto

Sprint 1 / A1: aggiungere le dipendenze e `src/i18n/index.ts`, avvolgere l'app e migrare il **Setup Wizard** come namespace pilota — è auto-contenuto e valida l'intero giro EN + IT prima della passata estesa.
