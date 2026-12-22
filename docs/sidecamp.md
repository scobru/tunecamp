# Sidecamp

[Sidecamp](https://github.com/scobru/sidecamp) is a separate desktop app (with a command-line version) that searches, downloads and records music on your own computer. It does not connect to TuneCamp: it saves ordinary audio files in a local folder.

## Getting Sidecamp files into TuneCamp

- **Upload** them from the web interface, see [Adding music](./adding-music.md).
- **Copy** them into the instance's music folder, then run **Admin → Maintenance → Rescan Library** (or let the library watcher pick them up, if it is enabled).

## Peer sharing was removed in 8.0.0

Up to TuneCamp 7.x, Sidecamp could share local folders through an instance over a WebSocket tunnel. That feature is gone from both projects:

- For peer-to-peer file sharing use [Spore](https://github.com/scobru/spore), which connects users directly instead of relaying files through a server.
- Tracks already imported into `<musicDir>/peer-imports/` are normal library files and stay where they are.
- Tracks that were only shared, never imported, are no longer listed. The files are still on the computer that shared them.
- Sidecamp 0.35 and earlier can no longer share folders with an instance running 8.0.0.
- Federation between instances is unchanged: discovery, the Network page and public catalogs work as before.
