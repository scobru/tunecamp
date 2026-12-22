# Sidecamp

[Sidecamp](https://github.com/scobru/sidecamp) è un'app desktop separata (con una versione a riga di comando) che cerca, scarica e registra musica sul tuo computer. Non si collega a TuneCamp: salva normali file audio in una cartella locale.

## Portare i file di Sidecamp in TuneCamp

- **Caricali** dall'interfaccia web, vedi [Aggiungere musica](./adding-music.md).
- **Copiali** nella cartella musicale dell'istanza, poi avvia **Admin → Maintenance → Rescan Library** (oppure lascia fare al controllo automatico della libreria, se è attivo).

## La condivisione peer è stata rimossa nella 8.0.0

Fino a TuneCamp 7.x, Sidecamp poteva condividere cartelle locali attraverso un'istanza con un tunnel WebSocket. Questa funzione non esiste più in nessuno dei due progetti:

- Per la condivisione di file tra utenti usa [Spore](https://github.com/scobru/spore), che collega gli utenti direttamente invece di far passare i file da un server.
- Le tracce già importate in `<musicDir>/peer-imports/` sono normali file di libreria e restano dove sono.
- Le tracce solo condivise, mai importate, non compaiono più. I file sono ancora sul computer che li condivideva.
- Sidecamp 0.35 e precedenti non può più condividere cartelle con un'istanza 8.0.0.
- La federazione tra istanze non cambia: scoperta, pagina Network e cataloghi pubblici funzionano come prima.
