# Cartelle Google Drive

Collega una o più cartelle di Google Drive e ascolta da TuneCamp la musica che
contengono. Il collegamento è in sola lettura: su Drive non cambia nulla e i file
non vengono copiati sul tuo server.

## Configurazione

Serve un service account di Google: un'identità tecnica che vede solo ciò che
condividi con lei. A differenza di un accesso personale, non scade.

1. Nella [console Google Cloud](https://console.cloud.google.com/) crea un
   progetto e attiva la **Google Drive API** (*API e servizi → Libreria*).
2. In *IAM e amministrazione → Service account* crea un service account. Non gli
   servono ruoli. Aprilo, poi *Chiavi → Aggiungi chiave → Crea nuova chiave →
   JSON*, e conserva il file scaricato in un posto privato.
3. Su Google Drive condividi la cartella della musica con l'email del service
   account (`…@….iam.gserviceaccount.com`) come **Visualizzatore**.
4. In TuneCamp apri **`/admin` → Storage → Google Drive Folders**, incolla il link
   della cartella e il contenuto del file JSON, e premi **Connect**.

Per collegare un'altra cartella condividila con la stessa email, incolla il link
sotto quelle già collegate e premi **Add folder**. La chiave non serve di nuovo.
**Remove** scollega una sola cartella.

Le organizzazioni Google Workspace possono bloccare la creazione delle chiavi: in
quel caso deve permetterla un amministratore. La chiave è salvata nel database
dell'istanza, quindi è anche nei tuoi backup. Per revocare l'accesso elimina la
chiave su Google Cloud o smetti di condividere le cartelle.

## Cosa aspettarsi

- **Le sottocartelle sono incluse.** Titolo, artista, album, numero di traccia,
  anno e genere vengono dai tag del file. Gli album vengono creati solo se il
  file ha il tag `album` (e sono sempre privati); i file senza tag album restano
  brani sciolti. I nomi delle cartelle servono solo per le playlist.
- **Gli album e i brani Drive senza album sono privati.** Gli ascoltatori non li
  vedono finché non pubblichi un album o non rendi pubblica una playlist che li
  contiene.
- **Ogni sottocartella di primo livello diventa una playlist**, con tutta la
  musica che contiene in ordine di nome del file. I file sciolti in una cartella
  collegata non finiscono in nessuna playlist. Le playlist sono private;
  rendendone una pubblica, gli ascoltatori possono sentirne i brani. Ogni
  sincronizzazione le riallinea a Drive, nomi delle cartelle compresi, ma mantiene
  il nome che hai cambiato in TuneCamp e i brani locali che hai aggiunto, e non
  ricrea una playlist che hai eliminato.
- **Le cartelle vengono controllate ogni ora**, o subito con **Sync now**. I file
  nuovi si aggiungono e quelli tolti escono dalla libreria, playlist comprese. Se
  una delle cartelle non è leggibile, la libreria resta com'è e il pannello ne
  indica il nome: condividila di nuovo o rimuovila.
- **Formati**: MP3, FLAC, OGG, Opus, WAV, M4A e AAC, inviati così come sono. Non
  c'è transcodifica, quindi i file ALAC (alcuni `.m4a`) si sentono solo dove il
  browser o l'app li supporta.
- **L'ascolto usa due volte la banda del server**: da Drive al server e dal
  server a te.
- **Non disponibili per i brani di Drive**: copertine, forme d'onda, download,
  modifica dei tag nel file e la radio, che richiede file locali.
- **Consultazione in TuneCamp**: i brani Drive, gli artisti di sola libreria,
  gli album Drive privati e le playlist generate dalle cartelle restano fuori da
  **Explore → Artists** e **Explore → Releases → Tracks**, e sono riuniti in
  **Studio → Archive** con un'interfaccia minimalista senza copertine vuote
  (filtrabile per **All / Local Server / Google Drive**). Anche **Home →
  Library Additions** omette gli album Drive privi di copertina e le pagine degli
  artisti di sola libreria mostrano un'intestazione compatta senza `RSS Feed`.
- **I brani che elimini in TuneCamp restano fuori**, anche se i file sono ancora su
  Drive. Per farli tornare, rimuovi la cartella e collegala di nuovo (se è
  l'unica: **Disconnect**, poi ricollega; serve di nuovo la chiave JSON).
- **Rescan Library include Google Drive.** Avviando **Admin → Maintenance →
  Rescan Library**, i tag di tutti i brani Drive collegati vengono riletti sul
  posto (senza perdere le playlist né la cronologia), aggiornando eventuali file
  ri-taggati e rimuovendo gli album-cartella vuoti creati dalle versioni
  precedenti.
- **Per toglierli in blocco** apri **My Catalog → Tracks**, premi **Google Drive**
  accanto a *Select private tracks on*, poi **Batch Delete**.

**Disconnect** cancella la chiave e toglie dalla libreria i brani e le playlist di tutte le cartelle.
I tuoi file su Drive restano dove sono.
