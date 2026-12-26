/**
 * Centralized query keys for the cached catalog lists. Use these when reading
 * and when invalidating / patching the cache after a mutation so cache
 * entries line up across the app.
 */
export const queryKeys = {
    artists: ["artists"] as const,
    artistsByScope: (scope: "all" | "instance" | "library" = "all") => ["artists", scope] as const,
    albums: ["albums"] as const,
    releases: ["releases"] as const,
    catalog: ["catalog"] as const,
    playlists: ["playlists"] as const,
    playlist: (id = "") => ["playlist", id] as const,
    tracks: (mine = false, scope: "all" | "public" | "private" = "all") =>
        scope === "all" ? (["tracks", { mine }] as const) : (["tracks", { mine, scope }] as const),
};

