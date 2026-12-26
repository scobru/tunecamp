# Federazione e Decentralizzazione in TuneCamp

TuneCamp sfrutta principalmente due tecnologie per abilitare un ecosistema musicale decentralizzato: **ActivityPub** per la federazione sociale e la **scoperta federata tramite HTTP/NodeInfo** per trovare altre istanze. Offre inoltre piena compatibilità con l'**API Subsonic** per i client mobili e desktop.

## Scoperta Federata (Gossip HTTP / NodeInfo)

TuneCamp individua le altre istanze tramite un meccanismo di **gossip su HTTP** — non esiste un relay centrale né un registro condiviso. Ciascuna istanza effettua una scansione a partire da un gruppo di istanze seed (i siti TuneCamp seguiti tramite ActivityPub più quelli elencati in `TUNECAMP_FEDERATION_SEEDS`), verifica che ogni peer corrisponda a un'istanza TuneCamp attiva leggendo il suo NodeInfo e ne memorizza i dati nel database SQLite locale (`federated_instances`). Implementato in `src/server/modules/network/federated-discovery.service.ts`.

> **Note storiche**: le versioni precedenti utilizzavano il grafo decentralizzato **Zen** per le comunicazioni tra istanze, e ancora prima per l'identità utente (coppie di chiavi SEA), autenticazione Zen-first, derivazione dei wallet e roaming tra istanze. **Zen è stato rimosso del tutto** (PR #369/#370/#372): l'autenticazione avviene tramite nome utente/password (JWT), la scoperta si basa sul gossip HTTP sopra descritto e lo scambio dei cataloghi avviene direttamente tramite chiamate HTTP. La dipendenza `zen` e tutte le variabili d'ambiente `TUNECAMP_ZEN_*` sono state eliminate. Anche l'identità FID tra istanze è stata rimossa (2026-12).

### Aspetti Chiave

- **Scansione basata su Seed**: la scoperta di nuove istanze inizia dagli attori TuneCamp seguiti tramite ActivityPub e da `TUNECAMP_FEDERATION_SEEDS`, propagandosi poi a cascata (con limiti sulla profondità/ampiezza e rimozione delle istanze non più attive).
- **Controllo di Attività (Liveness)**: un peer viene aggiunto solo se risponde confermando di essere un'istanza TuneCamp attiva (verifica del tipo tramite NodeInfo), non semplicemente restituendo uno stato HTTP 200.
- **Scoperta Musicale**: la pagina "Network" legge l'elenco delle istanze federate, quindi ne scarica i cataloghi direttamente tramite HTTP (`/api/catalog`), salvandoli in cache con strategia stale-while-revalidate.
- **La scaricabilità è dichiarata, non presunta**: ogni release e traccia in `/api/catalog/full` porta un flag `downloadable`, valutato come farebbe un estraneo anonimo — cioè il chiamante che una fetch federata è davvero. Una release in vendita, pubblicata come solo-streaming o che rimanda a uno store esterno dichiara `false`, e un client (una pagina Network remota, Sidecamp) non offre alcun download. Lo streaming non cambia in nessun caso: viene negato solo il trasferimento del file, e le rotte di download del venditore lo applicano comunque a ogni richiesta, qualunque cosa faccia il client. Un'istanza più vecchia del flag pubblica comunque modalità e prezzo della release, sufficienti al consumatore per applicare localmente la stessa policy.
- **La licenza è dichiarata per release e traccia**: ogni release in `/api/catalog/full` porta `license` (`cc-by`, `cc-by-sa`, `cc-by-nc`, `cc-by-nc-sa`, `cc-by-nd`, `cc-by-nc-nd`, `public-domain`, `copyright`, oppure `null` se l'artista non ne ha scelta una), e ogni sua traccia la ripete. Un consumatore come una radio Creative Commons può filtrare il catalogo senza aprire ogni release. `null` significa sconosciuta: va trattata come tutti i diritti riservati.
- **Seguire con un clic**: un amministratore può seguire un'istanza direttamente digitando il suo URL.

### Endpoint Pubblici

- `GET /api/community/instance` — Descrittore di questa istanza.
- `GET /api/community/peers` — I peer conosciuti (la base per il gossip).
- `GET /api/community/sites` — Elenco aggregato dei siti rilevabili (locali + federati + ActivityPub). Abilitato a livello CORS per directory esterne.
- `POST /api/community/register` — auto-registrazione: invia l'URL della tua istanza a un'istanza directory e appari immediatamente, senza attendere il prossimo crawl (ogni 6 ore). Vedi sotto.

### Auto-registrazione presso una directory

Invece di attendere fino a 6 ore che il gossip raggiunga un'istanza directory, gli admin possono auto-registrarsi:

```http
POST /api/community/register
Content-Type: application/json

{ "url": "https://tua-istanza.esempio.com" }
```

L'istanza directory:
1. Verifica il tuo URL tramite NodeInfo (`/.well-known/nodeinfo`) per confermare che sia un'istanza TuneCamp raggiungibile.
2. Memorizza subito i metadati — la tua istanza appare immediatamente in `GET /api/community/sites`.

**Risposte:**

| Stato | Significato |
| :----- | :------ |
| `200 OK` | Registrata. Appare subito in `/api/community/sites`. |
| `400` | Campo `url` mancante o non valido. |
| `422` | L'URL non è un'istanza TuneCamp raggiungibile (controllo NodeInfo fallito). |
| `429` | Rate limit superato — 1 registrazione per IP all'ora. Header `Retry-After` incluso. |

L'endpoint è pubblico (nessuna autenticazione richiesta) e abilitato a livello CORS — wildcard, senza credenziali, indipendente da `TUNECAMP_CORS_ORIGINS` — così il [sito web della community](https://github.com/scobru/tunecamp-website) può chiamarlo direttamente dal browser. Il rate limit è applicato per IP per prevenire abusi.

Attenzione: qui conta la policy CORS dell'istanza **directory**. L'URL che si registra è solo un payload, e l'istanza a cui punta viene contattata server-to-server (NodeInfo), dove il CORS non entra in gioco. Un'istanza che fallisce il controllo (`422`) è irraggiungibile o non risponde a NodeInfo — non le manca un header CORS.

### Configurazione

- `TUNECAMP_FEDERATION_SEEDS` (backend): URL dei nodi seed (separati da virgola o spazio) per avviare il processo di scoperta. Opzionale — i siti TuneCamp seguiti via ActivityPub fungono anch'essi da seed.

---

## ActivityPub: Integrazione con il Fediverso

ActivityPub consente a TuneCamp di comunicare con altre piattaforme quali Mastodon, Pleroma, Funkwhale e Lemmy.

### Aspetti Chiave

- **Profili Artista**: Ogni artista su TuneCamp è un attore di tipo "Person" in ActivityPub.
- **Account Ascoltatore**: *Anche* ogni account è un attore "Person" su `/users/{username}`, con o senza profilo artista: l'essere seguibili dal Fediverso non dipende dai permessi di pubblicazione. L'attore di un ascoltatore è un profilo spoglio: gli ascoltatori non possono pubblicare (vedi `ROLES.md`), quindi da lì non viene mai trasmesso nulla.
- **Follower e Preferiti**: Gli utenti di altre istanze del Fediverso possono seguire gli artisti di TuneCamp e mettere "mi piace" o aggiungere ai preferiti i loro post e pubblicazioni.
- **Annunci (Broadcast)**: Quando un artista pubblica una nuova release o un post, TuneCamp invia un'attività "Create Note" a tutti i follower.
- **Interoperabilità**: TuneCamp supporta WebFinger e i box di inbox/outbox standard di ActivityPub.

### Dettagli di Implementazione

- **Chiavi**: Coppie di chiavi RSA a 4096 bit vengono generate automaticamente per ogni artista. Anche gli account ascoltatore ricevono la propria coppia di chiavi, scritta alla registrazione, o al login (`ensureUserKeys`).
- **L'attore esiste solo quando esistono le sue chiavi**: il dispatcher restituisce `null` per un account senza `ap_public_key`, quindi sia `/users/{handle}` sia il suo record WebFinger rispondono 404. Per questo la webapp interroga il server invece di indovinare l'handle: `GET /api/users/me/fediverse` restituisce `{ hasActor, handle, actorUri }` e la pagina Profilo nasconde il pannello Fediverse Identity quando `hasActor` è `false`.
- **Allegati**: Gli annunci trasmessi includono allegati di tipo "Audio" (link diretti allo streaming) e "Image" (copertina).
- **URL Pubblico**: La federazione richiede la corretta configurazione di `TUNECAMP_PUBLIC_URL` con protocollo `https`.

### Configurazione

- `TUNECAMP_PUBLIC_URL`: Richiesto per la federazione.
- **Relay ActivityPub** (opzionale): Per trasmettere annunci oltre i propri follower diretti, imposta l'URL del relay a runtime dal pannello di amministrazione (salvato nell'impostazione `relayUrl`). **Non** si tratta di una variabile d'ambiente.

### Risoluzione dei Problemi: "Public key not found" all'invio

I server remoti (es. Mastodon) memorizzano la chiave pubblica di un attore la prima volta che lo rilevano, continuando a verificare le firme a partire da quella copia memorizzata. Se in seguito la chiave dell'attore cambia — o se lo stesso URL `/users/{nomeutente}` serviva in precedenza un'identità *diversa* (ad esempio un **account ascoltatore prima che diventasse artista**) — il server remoto mantiene la chiave non più valida e rifiuta qualsiasi attività con l'errore `401 {"error":"Public key not found for key .../users/{nomeutente}#main-key"}`.

Per risolvere questo problema, vai in **Admin → Identity → scheda dell'artista → "Refresh federation"** (`POST /api/admin/artists/:id/refresh-identity`). Questo assicura che l'artista possieda una coppia di chiavi RSA valida e trasmette una richiesta `Update(Person)` firmata ai follower e al relay, forzando i nodi remoti a scaricare nuovamente il descrittore dell'attore aggiornando la chiave memorizzata. L'azione è idempotente e sicura da rieseguire.

### Sostituire chiavi che potrebbero essere trapelate

**Admin → Federation → Federation Signing Keys → "Rotate all keys"** (disponibile anche in **Social → Identity → Site Actor → "Rotate all keys"** quando Social è attivo; `POST /api/admin/system/rotate-ap-keys`, solo root admin) genera nuove coppie di chiavi per l'attore dell'istanza e per ogni artista, poi trasmette un `Update` firmato ai follower. Follower e post restano. Un server remoto che conserva ancora la vecchia chiave può rifiutare gli invii finché non scarica quella nuova; se il problema persiste, riesegui "Refresh federation" per quell'artista. I vecchi backup contengono ancora le vecchie chiavi.

---

## Cosa accetta l'inbox

Fedify verifica la firma HTTP di ogni attività in arrivo e che la chiave appartenga all'attore dell'attività. La firma prova chi l'ha inviata, non chi ha scritto l'oggetto contenuto, quindi l'inbox aggiunge regole proprie (`src/server/modules/fedify/inbox-guard.ts`, `src/server/modules/fedify/fedify.ts`):

- **Solo attori remoti.** Le richieste in ingresso a `POST /inbox` e `POST /users/:handle/inbox` firmate con un `keyId` appartenente all'host locale vengono rifiutate (`403`) prima di raggiungere Fedify, i loader outbound bloccano il `publicUrl` locale e ogni listener dell'inbox scarta le attività che dichiarano un attore o un id oggetto locale.
- **Stesso server e corrispondenza dell'autore.** Un `Create`, un `Update`, una risposta o una release annunciata vengono attribuiti a un autore solo se l'id dell'oggetto sta sul server di quell'autore e l'eventuale `attributedTo` corrisponde all'attore verificato dell'attività. Una nota attribuita a un altro account viene scartata.
- **Contenuti solo da chi segui.** Post e release vengono salvati solo da attori seguiti da qualcuno qui, o da istanze TuneCamp conosciute (`federated_instances`). Un `Update` aggiorna solo il profilo del mittente stesso o contenuti già salvati sotto quell'attore.
- **Cancella solo ciò che hai scritto.** Un `Delete` rimuove una risposta o un contenuto in cache solo se chi lo invia è l'autore salvato. La cancellazione di un attore lo rimuove come follower ovunque.
- **Move** viene applicato solo se il nuovo account elenca quello vecchio tra i suoi alias (`alsoKnownAs`).

---

## Feed RSS / Atom

Oltre ad ActivityPub, TuneCamp può seguire semplici **feed RSS/Atom** (podcast, stream Owncast, blog) in modo che i loro elementi compaiano all'interno dei contenuti federati.

- **Seguire un feed**: `POST /api/admin/network/rss/follow` specificando l'URL del feed.
- **Archiviazione**: un feed seguito viene registrato come attore remoto con `type = 'rss'`; ogni elemento diventa una riga in `remote_content`.
- **Aggiornamento**: i feed sono aggiornati dal servizio RSS (`src/server/modules/network/rss.service.ts`), in maniera indipendente dal recupero dell'outbox di ActivityPub.

---

## Compatibilità con Funkwhale

TuneCamp è compatibile con le istanze **Funkwhale** per la federazione musicale specifica.

### Come Funziona

- **NodeInfo**: TuneCamp espone metadati all'indirizzo `/.well-known/nodeinfo`, includendo campi compatibili con Funkwhale (`library.federationEnabled`, `supportedUploadExtensions`, `funkwhaleVersion`).
- **Librerie di Federazione**: `GET /api/v1/federation/libraries` restituisce il catalogo musicale di TuneCamp nel formato richiesto da Funkwhale.
- **API NodeInfo 2.0**: `GET /api/v1/instance/nodeinfo/2.0` fornisce i metadati dell'istanza per la scoperta in stile Funkwhale.
- **Tipi di Attore**: Gli artisti sono esposti come `["Person", "Artist", "MusicArtist"]` utilizzando estensioni del namespace di Funkwhale.
- **Allegati Audio**: Gli annunci delle release includono oggetti `Audio` con proprietà `funkwhale:bitrate` e `funkwhale:duration`.

---

## API Subsonic: Compatibilità con i Client

TuneCamp espone un'API REST **Subsonic completa** su `/rest` (versione API 1.16.1), consentendo il collegamento da qualsiasi client compatibile.

### Metodi di Autenticazione

| Metodo | Formato | Descrizione |
| :--- | :--- | :--- |
| Testo in chiaro | `p=password` | Password in chiaro nella query |
| Codificato esadecimale | `p=enc:hex` | Password codificata in esadecimale |
| Token + Salt | `t=md5(password+salt)&s=salt` | Autenticazione sicura basata su token |

### Scrobbling e Statistiche

Quando un client Subsonic registra la riproduzione di una traccia (`scrobble.view`), TuneCamp registra l'ascolto nel database SQLite locale (tabella `play_history`). Tutte le statistiche di ascolto e riproduzione sono memorizzate sul server locale.

---

## Riepilogo Architettura

| Funzionalità | Tecnologia | Ambito |
| :--- | :--- | :--- |
| Seguire gli Artisti | ActivityPub | Esterno (Mastodon, ecc.) |
| Mi Piace / Preferiti | ActivityPub | Esterno (Mastodon, ecc.) |
| Notifiche delle Release | ActivityPub | Esterno (Mastodon, ecc.) |
| Federazione Funkwhale | ActivityPub | Esterno (Funkwhale) |
| Scoperta delle Istanze | Gossip HTTP / NodeInfo federato | Interno (Nodi TuneCamp) |
| Streaming su Dispositivi Mobili | API Subsonic | Esterno (Qualsiasi client) |
| Stellati / Preferiti | API Subsonic | Locale (per utente) |
