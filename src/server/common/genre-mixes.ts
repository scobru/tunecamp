import { VisibilityProfile } from "./visibility.js";
import type { DatabaseService } from "../core/database.js";

/** JSON array of the genres an admin enabled as playlists. Empty or missing = automatic. */
export const GENRE_MIXES_SETTING = "genreMixes";

/** Automatic mode: genres with fewer public tracks than this get no mix. */
const MIN_GENRE_MIX_TRACKS = 3;

/** Validates a genreMixes value sent by a client. Returns what to store, or null if malformed. */
export function normalizeGenreMixes(value: unknown): string | null {
    if (value === "" || value === null) return "";
    let list = value;
    if (typeof value === "string") {
        try {
            list = JSON.parse(value);
        } catch {
            return null;
        }
    }
    if (!Array.isArray(list) || !list.every((g) => typeof g === "string")) return null;
    return JSON.stringify([...new Set(list.map((g) => g.trim()).filter(Boolean))]);
}

/** The genres chosen by the admin, lowercased, or null in automatic mode. */
export function getSelectedGenres(database: Pick<DatabaseService, "getSetting">): Set<string> | null {
    const stored = normalizeGenreMixes(database.getSetting(GENRE_MIXES_SETTING) ?? "");
    if (!stored) return null;
    return new Set((JSON.parse(stored) as string[]).map((g) => g.toLowerCase()));
}

/** Every genre of the public catalog, with its number of public tracks. */
export function listPublicGenres(
    library: Pick<DatabaseService, "getGenres" | "getGenreTrackCounts">,
): { name: string; trackCount: number }[] {
    const counts = library.getGenreTrackCounts(VisibilityProfile.PUBLIC_STAGE);
    return library
        .getGenres(VisibilityProfile.PUBLIC_STAGE)
        .map((name) => ({ name, trackCount: counts.get(name.toLowerCase()) || 0 }));
}

/** The genres that get a `<Genre> Mix` playlist: the admin's choice, or every genre with enough public tracks. */
export function listGenreMixes(
    library: Pick<DatabaseService, "getGenres" | "getGenreTrackCounts">,
    database: Pick<DatabaseService, "getSetting">,
): { name: string; trackCount: number }[] {
    const selected = getSelectedGenres(database);
    return listPublicGenres(library).filter(({ name, trackCount }) =>
        selected ? selected.has(name.toLowerCase()) : trackCount >= MIN_GENRE_MIX_TRACKS,
    );
}
