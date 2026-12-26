[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Documentazione IT](https://img.shields.io/badge/Docs%20IT-GitHub%20Pages-blue)](https://scobru.github.io/tunecamp/it/)
[![Website](https://img.shields.io/badge/Website-Tunecamp-blue)](https://www.tunecamp.org)

> 🌐 **Lingua**: [English](README.md) | **Italiano** — [Documentazione completa (IT)](https://scobru.github.io/tunecamp/it/)

## Perché esiste TuneCamp

Le piattaforme di streaming trattengono percentuali elevate dagli artisti e chiudono le community in giardini recintati. TuneCamp ti permette di ospitare la tua musica con un'interfaccia web moderna, pienamente compatibile con le app mobili Subsonic esistenti. Ti collega al Fediverso (tramite ActivityPub) come broadcaster e usa il gossip HTTP federato per la scoperta tra istanze, restituendo agli artisti il controllo sulla propria distribuzione senza rinunciare alla visibilità.

## Avvio Rapido

Il modo più veloce per avviare TuneCamp è tramite Docker Compose.

```bash
# 1. Clona il repository
git clone https://github.com/scobru/tunecamp.git
cd tunecamp

# 2. Opzionale: crea il tuo .env per segreti e integrazioni
#    (il server parte anche senza — ogni valore ha un default)
cp .env.example .env

# 3. Opzionale: copia subito i tuoi file audio — la prima scansione li rileverà
#    (oppure punta TUNECAMP_MUSIC_PATH a una cartella esistente nel .env)
mkdir -p music && cp -r ~/Albums/* music/

# 4. Avvia il server
docker compose up -d --build

# 5. Accedi alla dashboard
# Apri http://localhost:1970 nel browser (Login: admin / admin)
```

> **Primo Avvio**: TuneCamp crea un account amministratore predefinito (`admin`/`admin`, configurabile tramite `TUNECAMP_ADMIN_USER` / `TUNECAMP_ADMIN_PASS`). Cambia subito la password dopo il login dalle impostazioni di amministrazione.
>
> Il wizard forzato di "cambio password" si attiva per qualsiasi account che usi ancora una password predefinita integrata — la sentinella temporanea `tunecamp` (impostata dopo un reset password da parte di un admin, vedi [docs/it/ROLES.md](docs/it/ROLES.md)) oppure la password iniziale `admin`. Il server registra inoltre un avviso di sicurezza all'avvio finché l'account admin, il CORS aperto o un segreto JWT auto-generato rimangono sui valori predefiniti.

## Aggiungere la tua Musica

Inserisci i tuoi file audio nella cartella della musica — una cartella per album, prima o dopo il primo avvio — poi vai su **`/admin` → scheda Maintenance** e premi **`Rescan Library`**. Le cartelle scansionate arrivano come **album bozza privati** in **`/my-music`**; da lì `Promote` trasforma una bozza in una release formale, che potrai completare e pubblicare da **`/admin` → scheda Releases**. Se invece preferisci caricare dal browser, **`/admin/release/new`** crea una release e importa l'audio in un solo passaggio leggendo i metadati direttamente dai tag dei file.

**[docs/it/adding-music.md](docs/it/adding-music.md) è la guida di riferimento** per tutto questo: le due variabili di percorso musica, la struttura attesa dallo scanner, lo scopo di ogni sottocartella in `music/` e come modificare la libreria su disco senza disallineare il database.

## Funzionalità

### Modalità dell'Istanza
TuneCamp supporta tre modalità operative distinte, selezionabili dal wizard di configurazione o dalle impostazioni Admin:
- 🎸 **Single Artist (Portfolio)**: modalità sovrana in stile Bandcamp ottimizzata per un singolo artista. La homepage funge da portfolio, mettendo in risalto l'ultima release e la discografia. Le funzioni community (Board, Network) vengono rimosse per concentrarsi solo sulla musica e sulle vendite dirette ai fan.
- 🏢 **Record Label**: vetrina curata in cui gli amministratori gestiscono un roster di artisti. Le vendite sono centralizzate e la homepage mostra le ultime uscite dell'intera etichetta.
- 🌍 **Community**: modalità aperta in cui gli ascoltatori possono registrarsi, interagire e (opzionalmente) autopubblicare la propria musica. Funzionalità come bacheche e scoperta federata della rete sono pienamente attive.

### Core

- 🎵 **Audio-first**: legge automaticamente i metadati, genera le forme d'onda ed elabora le copertine dai tuoi file audio (MP3, FLAC, WAV, ecc.).
- 🖥️ **Server di Streaming**: server personale con interfaccia web moderna e responsive.
- 🎨 **Personalizzabile**: temi, immagini di sfondo, copertine, branding del sito e profili per singolo artista.
- 🔍 **Ricerca Full-text**: ricerca tra artisti, album e tracce con fuzzy matching.
- 📈 **Scrobbling**: scrobbling opzionale su Last.fm e ListenBrainz (configurabile per utente nelle impostazioni).
- 🧩 **Provider Metadati**: Discogs, MusicBrainz, iTunes, TheAudioDB, Spotify, Bandcamp e SoundCloud per tagging e arricchimento.
- 🔊 **Streaming Esterno**: riproduci tracce collegate da SoundCloud e Bandcamp accanto alla tua libreria locale.

### Decentralizzazione e Federazione

- 🔐 **Identità dell'Istanza**: ogni server possiede una coppia di chiavi crittografiche per firmare la propria presenza.
- 📡 **ActivityPub**: connettiti al Fediverso (Mastodon, Funkwhale, Pleroma) come broadcaster. Gli artisti sono attori ActivityPub con follower, post e annunci di nuove release.
- 🌐 **Rete Community**: scopri altre istanze TuneCamp tramite gossip HTTP federato e scarica i cataloghi direttamente via HTTP REST per contenuti sempre aggiornati.
- 🔗 **Federazione HTTP**: le istanze espongono un endpoint pubblico `/api/catalog` per la scoperta diretta tra istanze senza repliche intermedie.

### Streaming e Client

- 🔊 **API Subsonic/OpenSubsonic**: piena compatibilità (v1.16.1) con app mobili come DSub, Symfonium, Tempo, Substreamer, Amuse e play:Sub.
- 📻 **Stazione Radio**: trasmetti una radio sempre attiva generata dalle tue playlist e da mix dinamici di genere. Distribuisce uno stream HLS continuo, playlist M3U e feed RSS in stile podcast. Vedi [radio.md](docs/it/radio.md).
- 🎧 **Player Integrato**: visualizzazione waveform, gestione coda, testi e scorciatoie da tastiera.
- 📋 **Playlist**: crea e condividi playlist (pubbliche o private).
- 🎙️ **Live Streaming (HLS)**: gli artisti trasmettono audio dal vivo dal browser; il server transcodifica in HLS (segmenti AAC) con FFmpeg e serve una playlist continua a tutti gli ascoltatori.
- 💬 **Interazioni Social**: aggiungi commenti alle tracce, pubblica post artista e diffondili nella rete federata via ActivityPub. Vedi [social-features.md](docs/it/social-features.md).

### Web3 e Monetizzazione

- 💰 **Pagamenti On-chain**: acquisti basati su NFT (ERC-1155) in USDC ed ETH su rete Base.
- 💳 **Pagamenti Fiat**: checkout Stripe opzionale per acquisti non-crypto.
- 🏭 **Factory Contract**: i self-hoster effettuano il deploy dei propri contratti NFT + Checkout tramite minimal proxy EIP-1167.
- 🔑 **Codici di Sblocco**: genera e distribuisci codici di accesso per release riservate.
- 👛 **Integrazione Wallet**: collega un wallet browser (MetaMask o qualsiasi provider EIP-1193) per gli acquisti on-chain.

### Amministrazione

- 🛡️ **Controllo Accessi basato sui Ruoli (RBAC)**: ruoli Root Admin, Admin e Artist/User con permessi granulari. Vedi [ROLES.md](docs/it/ROLES.md).
- 🤖 **Model Context Protocol (MCP)**: server MCP integrato che consente ad assistenti IA (come Claude Desktop) di collegarsi in sicurezza per ispezionare o gestire il catalogo dell'istanza. Vedi [mcp-setup-guide.md](docs/it/mcp-setup-guide.md).
- 🧠 **Assistente IA**: assistente opzionale basato su OpenRouter per attività sulla libreria. Vedi [ai-integrations.md](docs/it/ai-integrations.md).
- 📤 **Caricamento Massivo**: upload multi-file con estrazione automatica dei metadati e assegnazione agli album.
- ✏️ **Modifica in Blocco**: aggiorna copertine, metadati e prezzi su più tracce contemporaneamente.
- 📁 **File Browser**: esplora il filesystem del server e collega i file alla libreria.
- 🤖 **Bot Telegram**: acquisizione rapida di file musicali e gestione remota. Vedi [telegram.md](docs/it/telegram.md).
- 💾 **Backup e Ripristino**: backup/ripristino completo del database dal pannello admin o da CLI.
- 📊 **Statistiche**: conteggio ascolti, tempo di riproduzione, top tracce/artisti e metriche della libreria.
- 📟 **Monitoraggio e Diagnostica**: metriche live di CPU, memoria, spazio su disco e task in background nel pannello Admin → System, oltre agli endpoint `/health` e al reporting Sentry. Vedi [monitoring.md](docs/it/monitoring.md).

### Acquisizione Contenuti

- 🏷️ **Metadati Discogs**: abbina le tracce al database Discogs per un tagging accurato.
- 🔌 **Acquisizione con Sidecamp**: l'acquisizione musicale (Soulseek, BitTorrent, yt-dlp, Internet Archive) risiede in [Sidecamp](#ecosistema-tunecamp), un'app desktop separata — il server rimane un host puro.

### Deploy

- 📦 **Pronto per Docker**: Dockerfile multi-stage con health check, ottimizzato per la produzione.
- 🚀 **Pronto per Cloud e PaaS**: funziona dietro Nginx, Traefik, CapRover e Railway (template one-click). Vedi [railway.md](docs/it/railway.md).
- 📱 **Supporto PWA**: installabile come Progressive Web App con service worker offline.

## Ecosistema TuneCamp

Oltre al server principale, l'ecosistema TuneCamp comprende diversi progetti complementari:

- [**sidecamp**](https://github.com/scobru/sidecamp): app desktop Electron separata per cercare, scaricare e registrare musica sul tuo computer (Soulseek, BitTorrent, yt-dlp, Internet Archive). Salva file locali e non si collega a TuneCamp.
- [**sidecamp-cli**](https://github.com/scobru/sidecamp/tree/main/apps/sidecamp-cli): versione a riga di comando di Sidecamp: ricerca e download multi-sorgente. Pubblicata come binario globale `sidecamp`.
- [**spore**](https://github.com/scobru/spore): condivisione musicale peer-to-peer tra utenti, senza server. Sostituisce il peer sharing presente in TuneCamp prima della 8.0.0.
- [**tunecamp-website**](https://github.com/scobru/tunecamp-website): sito web, directory globale della community e web player federato.
- **Design System**: `tunecamp-design-system` è stato deprecato. I design token sono ora inclusi direttamente negli stili delle app.

## Installazione e Configurazione

### Con Docker Compose (Produzione)

**Prerequisiti**: Docker 20+, Docker Compose v2.24+ (il compose file segna `.env` come opzionale, il che richiede la sintassi lunga di `env_file`)

```bash
git clone https://github.com/scobru/tunecamp.git
cd tunecamp

# Imposta TUNECAMP_MUSIC_PATH ed eventuali chiavi di integrazione in .env (vedi .env.example)
docker compose up -d --build
```

#### Personalizzazioni Compose per singola istanza

`docker-compose.yml` è gestito dal repository: modificarlo direttamente significa avere conflitti a ogni `git pull`. I valori vanno in `.env`; tutto ciò che `.env` non può esprimere — un nome container diverso, una rete reverse-proxy esterna, label Traefik, mount extra in sola lettura, limiti di risorse — va in un file di override:

```bash
cp docker-compose.override.yml.example docker-compose.override.yml
```

Compose unisce automaticamente `docker-compose.override.yml` sopra `docker-compose.yml` senza flag `-f`. È ignorato da git e il file di esempio documenta i blocchi più comuni.

#### URL pubblico senza dominio

Se la macchina è dietro un router senza port forwarding e senza dominio, avvia il profilo opzionale `tunnel` per ottenere un indirizzo gratuito `https://<id>.srv.us` tramite reverse tunnel SSH:

```bash
docker compose --profile tunnel up -d
```

L'indirizzo viene stampato nei log del container tunnel:

```bash
docker compose --profile tunnel logs tunnel
```

Rimane invariato tra i riavvii perché è derivato da una chiave SSH conservata nel volume `tunecamp_data` — perdere quel volume cambia l'indirizzo e invalida tutti i link già condivisi. La federazione non viene configurata automaticamente: incolla l'URL nelle Impostazioni se vuoi federare l'istanza.

**Limiti, dalla documentazione ufficiale di srv.us.** Il servizio non registra il contenuto del traffico, ma logga IP e porte, username/chiavi SSH, connessioni, tunnel e byte scambiati fino a un giorno, e si riserva di raggiungere l'endpoint in caso di segnalazioni di abuso. La banda viene conteggiata due volte lato loro e l'uso intenso può subire throttling salvo contributo economico. Lo streaming di una libreria musicale è un caso intenso: va bene per pochi ascoltatori, non per un sito musicale pubblico. Usa un dominio reale e la configurazione reverse-proxy di `install.sh` prima di crescere.

### Con Node.js (Sviluppo)

**Prerequisiti**: Node.js 18+, npm 9+, FFmpeg installato

```bash
# Clona il repository
git clone https://github.com/scobru/tunecamp.git
cd tunecamp

# Installa tutte le dipendenze (root e workspace webapp)
npm install

# Compila backend e frontend
npm run build
npm run build -w webapp

# Avvia il server (esegue automaticamente le migrazioni)
npm start
```

Per lo sviluppo con hot-reload:

```bash
# Terminale 1: Watch TypeScript backend e CSS
npm run dev

# Terminale 2: Avvia il server backend
npm start

# Terminale 3: Avvia il frontend (Vite dev server con HMR)
cd webapp && npm run dev
```

### Uso da CLI

Dopo la build (`npm run build`), il server e gli strumenti di manutenzione girano con Node. Percorsi e porte si configurano tramite variabili d'ambiente (vedi [Configurazione](#configurazione)), non con flag.

```bash
# Avvia il server
npm start

# Backup del database (scrive tunecamp-<timestamp>.db nella cartella di destinazione)
node dist/tools/backup.js ./backups

# Ripristino da backup (usa --force per sovrascrivere un database esistente)
node dist/tools/restore.js ./backups/tunecamp-2026-01-01.db --force
```

Vedi [backup-migration.md](docs/it/backup-migration.md) per altri script di manutenzione.

### Configurazione

La configurazione è gestita tramite variabili d'ambiente (o un file `.env`).

**Core**

| Variabile                | Descrizione                                            | Predefinito                                              |
| :----------------------- | :----------------------------------------------------- | :------------------------------------------------------- |
| `TUNECAMP_PORT`          | Porta di ascolto del server                            | `1970`                                                   |
| `TUNECAMP_MUSIC_DIR`     | Percorso da cui il **server** legge la libreria musicale. Con Docker il compose file la fissa a `/music`; impostala solo eseguendo da sorgenti | `./music`                                                |
| `TUNECAMP_MUSIC_PATH`    | **Solo Docker Compose.** Cartella sull'**host** da montare come libreria. È questa da impostare in un deploy Docker | `./music`                                                |
| `TUNECAMP_WATCH_LIBRARY` | Monitora `TUNECAMP_MUSIC_DIR` per nuovi file e li importa automaticamente come album bozza (`false` per disabilitare) | `true`                                                   |
| `TUNECAMP_DB_PATH`       | Percorso del database SQLite                           | `./tunecamp.db`                                          |
| `TUNECAMP_JWT_SECRET`    | Segreto di firma JWT (auto-generato se non impostato)  | _auto_                                                   |
| `TUNECAMP_ADMIN_USER`    | Username admin predefinito                             | `admin`                                                  |
| `TUNECAMP_ADMIN_PASS`    | Password admin predefinita                             | `admin`                                                  |
| `TUNECAMP_PUBLIC_URL`    | URL HTTPS pubblico (richiesto per la federazione ActivityPub) | —                                                 |
| `TUNECAMP_SITE_NAME`     | Nome leggibile dell'istanza                            | `My TuneCamp Server`                                     |
| `TUNECAMP_CORS_ORIGINS`  | Origini separate da virgola autorizzate a chiamare l'API cross-origin | _solo same-origin_                        |
| `TUNECAMP_TRUST_PROXY`   | Numero di reverse proxy davanti al server (`false` per connessione diretta). I rate limit usano l'IP client riportato dai proxy | `1`                                                      |
| `TUNECAMP_DOWNLOAD_DIR`  | Directory per i plugin di download                     | `./music/downloads` (locale) / `/data/downloads` (Docker) |

> `TUNECAMP_CORS_ORIGINS` non impostato è il default **restrittivo**, non aperto: non viene inviato alcun header `Access-Control-Allow-Origin`, quindi un browser su un'altra origine non può leggere l'API. La tua webapp è servita dalla stessa origine e non è interessata — imposta questa variabile solo quando un altro sito (un frontend separato o un player incorporato) deve accedere all'API da un dominio diverso. La superficie pubblica di federazione (`/api/catalog`, `/api/community`, `/api/tracks`, `/api/albums`, `/api/releases`, `/api/samples`, `/rest`) resta comunque leggibile cross-origin per sole richieste GET senza credenziali — è ciò che permette alle altre istanze e ai client Subsonic di funzionare.

**Federazione e Rete**

| Variabile                   | Descrizione                                                                 | Predefinito |
| :-------------------------- | :-------------------------------------------------------------------------- | :---------- |
| `TUNECAMP_FEDERATION_SEEDS` | URL di istanze seed separati da virgola/spazio per avviare il gossip HTTP   | —           |

> La diffusione tramite relay ActivityPub si configura a runtime dal pannello admin (impostazione `relayUrl`), non tramite variabile d'ambiente.

**Integrazioni**

| Variabile                     | Descrizione                                                              | Predefinito       |
| :---------------------------- | :----------------------------------------------------------------------- | :---------------- |
| `TUNECAMP_TELEGRAM_BOT_TOKEN` | Token API del Bot Telegram per l'acquisizione                            | —                 |
| `TUNECAMP_TELEGRAM_MASTER_ID` | Telegram User ID dell'amministratore principale                          | —                 |
| `OPENROUTER_API_KEY`          | Chiave API OpenRouter per l'Assistente IA della libreria                 | —                 |
| `OPENROUTER_MODEL`            | ID del modello OpenRouter                                                | `openrouter/free` |
| `DISCOGS_TOKEN`               | Token API Discogs per il matching metadati (impostabile anche in admin)  | —                 |

> Lo scrobbling su Last.fm e ListenBrainz si configura per singolo utente nelle impostazioni dell'app (nessuna variabile d'ambiente necessaria).

**Pagamenti (Web3 e Fiat)**

| Variabile                  | Descrizione                                                                | Predefinito |
| :------------------------- | :------------------------------------------------------------------------- | :---------- |
| `TUNECAMP_RPC_URL`         | Endpoint RPC rete Base (backend)                                           | —           |
| `TUNECAMP_OWNER_ADDRESS`   | Indirizzo wallet del proprietario dell'istanza per i pagamenti             | —           |
| `STRIPE_SECRET_KEY`        | Chiave segreta Stripe per il checkout fiat                                 | —           |
| `STRIPE_WEBHOOK_SECRET`    | Segreto di firma webhook Stripe                                            | —           |
| `STRIPE_ONRAMP_SECRET_KEY` | Chiave Stripe per crypto on-ramp (usa `STRIPE_SECRET_KEY` come fallback)   | —           |

**Build Frontend (Vite — `VITE_*`)**

| Variabile                         | Descrizione                                      | Predefinito                                  |
| :-------------------------------- | :----------------------------------------------- | :------------------------------------------- |
| `VITE_TUNECAMP_RPC_URL`           | Endpoint RPC Base usato dal wallet nel browser   | `https://mainnet.base.org`                   |
| `VITE_TUNECAMP_CURRENCY_CONTRACT` | Contratto token ERC-20 (USDC su Base)            | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |

## API e Integrazioni

### API Subsonic

TuneCamp espone un'API Subsonic completa (versione 1.16.1) su `/rest`. Questo ti permette di usare la tua libreria TuneCamp con i principali client mobili come DSub, Symfonium, Tempo e Substreamer.

**Parametri di connessione per la tua app:**

- **Server URL**: `https://tuo-server.com`
- **Username/Password**: le tue credenziali TuneCamp

Consulta il [Riferimento API Subsonic →](./docs/it/subsonic.md)

### REST API

La piattaforma è alimentata da un'API REST JSON sotto `/api/`.

Consulta la [Specifica OpenAPI →](./docs/openapi.yml) e i [Contratti API →](./docs/it/api-contracts.md)

### Reverse Proxy Nginx

Per i deploy in produzione si consiglia di usare Nginx come reverse proxy per SSL e supporto WebSocket.

Consulta la [Guida alla Configurazione Nginx →](./docs/it/NGINX.md)

### Architettura di Federazione e Rete

TuneCamp utilizza un **modello di federazione ibrido**:

| Livello       | Protocollo  | Scopo                                                           |
| :------------ | :---------- | :-------------------------------------------------------------- |
| **Scoperta**  | HTTP Gossip | Scoperta basata su NodeInfo — annuncia la presenza alla rete    |
| **Contenuti** | HTTP REST   | Recupero diretto del catalogo tra istanze (`/api/catalog`)      |
| **Social**    | ActivityPub | Federazione artisti, follower, annunci release, post            |

Le istanze si scoprono a vicenda tramite crawling HTTP gossip. La pagina Network recupera poi i cataloghi direttamente da ogni istanza scoperta via HTTP, garantendo contenuti sempre freschi. ActivityPub gestisce le funzioni social a livello artista ed è compatibile con Mastodon e Funkwhale tramite un modello Broadcaster leggero.

Consulta la [Guida alla Federazione →](./docs/it/FEDERATION.md)

### Smart Contract

Il sistema di pagamenti Web3 utilizza tre contratti Solidity distribuiti su rete Base:

- **TuneCampFactory**: distribuisce i contratti NFT + Checkout per istanza tramite minimal proxy EIP-1167.
- **TuneCampNFT**: token ERC-1155 multi-ruolo (Licenza, Proprietà, Collezionabile) per le tracce musicali.
- **TuneCampCheckout**: gestisce gli acquisti in ETH o USDC con divisione configurabile tra artista e piattaforma (85/15 di default, 100% per artisti Pro).

Consulta la directory [contracts/](./contracts/) e la [Guida agli Smart Contract →](./docs/it/smart-contracts.md).

## Ruoli e Permessi

TuneCamp usa un sistema di controllo accessi basato sui ruoli (RBAC) a livelli:

- **Instance Owner (Root Admin)**: controllo completo del sistema, identità del server e configurazione globale.
- **Manager (Full Admin)**: gestione utenti, federazione e controllo dei contenuti tra artisti.
- **Curator (Super User)**: gestione avanzata della libreria, correzione metadati e visibilità globale dei contenuti.
- **Listener (Utente Standard)**: streaming, playlist, preferiti, commenti e profilo personale (caricare/pubblicare richiede un profilo Listener-Artist approvato — vedi [docs/it/ROLES.md](docs/it/ROLES.md)).

Consulta la [Guida Ruoli e Permessi →](docs/it/ROLES.md)

## Contribuire

I contributi sono benvenuti! Apri una issue o una pull request su GitHub.

1. Fai un fork del repository
2. Crea un branch per la feature (`git checkout -b feature/mia-feature`)
3. Fai commit delle modifiche (`git commit -m 'Add my feature'`)
4. Fai push sul branch (`git push origin feature/mia-feature`)
5. Apri una Pull Request

Consulta la [Guida alla Contribuzione →](./docs/it/CONTRIBUTING.md)

## Licenza

Licenza MIT — consulta il file [LICENSE](LICENSE) per i dettagli.
