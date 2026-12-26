# Google Drive Folders

Link one or more Google Drive folders and listen to their music from TuneCamp. The
link is read-only: nothing on Drive is changed, and the files are not copied to
your server.

## Set it up

You need a Google service account: a technical identity that can only see what
you share with it. Unlike a personal login, it does not expire.

1. In the [Google Cloud console](https://console.cloud.google.com/), create a
   project and enable the **Google Drive API** (*APIs & Services → Library*).
2. In *IAM & Admin → Service Accounts*, create a service account. It needs no
   roles. Open it, then *Keys → Add key → Create new key → JSON*, and keep the
   downloaded file private.
3. On Google Drive, share your music folder with the service account's email
   (`…@….iam.gserviceaccount.com`) as **Viewer**.
4. In TuneCamp, open **`/admin` → Storage → Google Drive Folders**, paste the
   folder link and the content of the JSON file, and press **Connect**.

To link another folder, share it with the same email, paste its link under the
ones already linked and press **Add folder**. The key is not needed again.
**Remove** unlinks a single folder.

Google Workspace organisations may block the creation of service account keys;
an administrator has to allow it. The key is stored in the instance database, so
it is also inside your backups. To revoke access, delete the key in Google Cloud
or stop sharing the folders.

## What to expect

- **Subfolders are included.** Title, artist, album, track number, year and
  genre come from the file's tags. Albums are created only when the file carries
  an `album` tag (and are always private); files without one stay standalone.
  Folder names are used only for playlists.
- **Albums and standalone Drive tracks are private.** Listeners do not see them
  until you publish an album or make a playlist containing them public.
- **Each first-level subfolder becomes a playlist**, with all the music below it
  in file name order. Files directly in a linked folder get no playlist. The
  playlists are private; making one public lets listeners play its tracks. Each
  sync brings them back in line with Drive, folder names included, but keeps a
  name you changed in TuneCamp and local tracks you added, and does not re-create
  a playlist you deleted.
- **The folders are checked every hour**, or at once with **Sync now**. New files
  are added and removed files leave the library, playlists included. If one
  of the folders cannot be read, the library stays as it is and the panel names
  that folder: share it again or remove it.
- **Formats**: MP3, FLAC, OGG, Opus, WAV, M4A and AAC, sent as they are. There is
  no transcoding, so ALAC files (some `.m4a`) play only where the browser or app
  supports them.
- **Listening uses your server's bandwidth twice**: from Drive to the server and
  from the server to you.
- **Not available for Drive tracks**: cover art, waveforms, downloads, tag
  editing on the file, and the radio, which needs local files.
- **Browsing in TuneCamp**: Drive tracks, library-only artists, private Drive
  albums, and auto-synced folder playlists are kept out of **Explore → Artists**
  and **Explore → Releases → Tracks**, and live in **Studio → Archive** in a
  minimal, cover-less interface (filterable by **All / Local Server / Google
  Drive**). **Home → Library Additions** also skips cover-less Drive albums, and
  library-only artist pages show a compact header without `RSS Feed`.
- **Tracks you delete in TuneCamp stay out**, even though the files are still on
  Drive. To bring them back, remove the folder and link it again (with a single
  folder: **Disconnect**, then connect; you need the JSON key again).
- **Rescan Library includes Google Drive.** Running **Admin → Maintenance →
  Rescan Library** re-reads tags from every linked Drive file in place (keeping
  playlists and track history intact), picks up re-tagged files, and cleans up
  empty folder-named albums from earlier versions.
- **To clear them out in bulk**, open **My Catalog → Tracks**, press **Google Drive**
  next to *Select private tracks on*, then **Batch Delete**.

**Disconnect** deletes the key and removes the tracks and playlists of every folder from the library.
Your files on Drive stay where they are.
