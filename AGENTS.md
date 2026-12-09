# TuneCamp

## Purpose

Federated, self-hosted music platform: personal music server + Fediverse (ActivityPub) social protocols + HTTP-gossip instance discovery + web3 monetization on Base.

## Ownership

Monorepo, three subprojects:

- `src/server/` — Express/TypeScript backend (SQLite, federation, catalog, auth, community, blockchain integration)
- `webapp/` — React/Vite SPA frontend
- `contracts/` — Solidity contracts (Base network)

`docs/` holds technical docs (architecture, API contracts, data models); `scripts/` holds one-off install/patch scripts. Neither is a durable code boundary — no child AGENTS.md.

## Local Contracts

Session rules that must not be violated:

- **Branching**: `dev` is the integration branch. Never commit to `main` or branch off `main`. Feature/fix branches merge into `dev`; `dev` promotes to `main` for releases.
- **Before every push**: update `CHANGELOG.md` and bump `package.json` version (semver: patch/minor/major).
- **Database**: SQLite (`better-sqlite3`, WAL) only. No Postgres/Redis while single-machine.
- **Filesystem**: files are never moved or renamed. `consolidateFiles()` was removed — do not reintroduce file-moving logic.
- **ZEN/ZEN and FID**: fully removed. Never re-import `zen`, `zendb.service`, `zen.worker`, `gun` or `fid`. The `zen_*` / `fid_*` DB columns and tables stay only so old databases open; no code reads them for auth.
- **Auth**: username + password + JWT, per-instance. No cross-instance identity: the website player signs in to one instance (`/api/library/login`, library-scoped token).
- **Publishing gate**: use `VisibilityGuardian.canPublishContent()`, never a raw `artistId` check.
- **Playlists**: members-only, not restricted above `user` role.
- **End of every feature**: update `CHANGELOG.md`, update `tunecamp-website` (landing/docs pages if the feature is user-facing), update `docs/` (architecture/API/data-model docs this repo owns), update `tunecamp-ecosystem` (Components table / relevant vendored doc under `docs/tunecamp/`). Do this alongside the changelog+version bump above, not as a separate pass.

## Work Guidance

- Root `package.json` workspaces include `webapp` — installing at repo root covers both.
- `postinstall` runs `scripts/patch-ffmpeg.js`; don't remove without checking why it exists (native module patch).

## Verification

- Backend: `npm test` (Jest, ESM via `--experimental-vm-modules`)
- Webapp: `npm --prefix webapp test` (Vitest) / `npm --prefix webapp run lint`

## Child DOX Index

- [src/server/AGENTS.md](src/server/AGENTS.md) — backend
- [webapp/AGENTS.md](webapp/AGENTS.md) — frontend
- [contracts/AGENTS.md](contracts/AGENTS.md) — smart contracts
