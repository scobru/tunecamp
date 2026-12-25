import path from "path";
import fs from "fs-extra";
import { Router } from "express";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
    ErrorCode,
    McpError
} from "@modelcontextprotocol/sdk/types.js";
import { taskManager } from "../../modules/workers/task-manager.js";
import { VisibilityProfile } from "../../common/visibility.js";
import { sanitizeFilename } from "../../../utils/audioUtils.js";
import type { ServiceContainer } from "../../core/container.js";
import type { AuthenticatedRequest } from "../../middleware/auth.js";

const AUDIO_EXTENSIONS = new Set([".mp3", ".flac", ".ogg", ".wav", ".m4a", ".aac", ".opus"]);

interface McpSessionUser {
    username?: string;
    userId?: number;
    isAdmin?: boolean;
    isSuperUser?: boolean;
    isActive?: boolean;
}

function sanitizeSubdir(subdir?: string): string {
    if (!subdir || typeof subdir !== "string") return "tracks";
    const parts = subdir
        .replace(/\\/g, "/")
        .split("/")
        .map(p => p.trim())
        .filter(p => p && p !== "." && p !== "..")
        .map(p => sanitizeFilename(p))
        .filter(Boolean);
    return parts.length > 0 ? path.join(...parts) : "tracks";
}

async function collectAudioFiles(
    inputPaths: string[],
    recursive: boolean
): Promise<{ files: string[]; errors: string[] }> {
    const files: string[] = [];
    const errors: string[] = [];
    const seen = new Set<string>();

    const walk = async (targetPath: string, depth: number) => {
        let stat: fs.Stats;
        try {
            stat = await fs.stat(targetPath);
        } catch (err: any) {
            errors.push(`${targetPath}: ${err.message || "Path not found"}`);
            return;
        }

        if (stat.isFile()) {
            const ext = path.extname(targetPath).toLowerCase();
            if (AUDIO_EXTENSIONS.has(ext)) {
                const resolved = path.resolve(targetPath);
                if (!seen.has(resolved)) {
                    seen.add(resolved);
                    files.push(resolved);
                }
            }
            return;
        }

        if (stat.isDirectory()) {
            const entries = await fs.readdir(targetPath, { withFileTypes: true });
            entries.sort((a, b) => a.name.localeCompare(b.name));
            for (const entry of entries) {
                if (entry.name.startsWith(".")) continue;
                const fullPath = path.join(targetPath, entry.name);
                if (entry.isFile()) {
                    const ext = path.extname(entry.name).toLowerCase();
                    if (AUDIO_EXTENSIONS.has(ext)) {
                        const resolved = path.resolve(fullPath);
                        if (!seen.has(resolved)) {
                            seen.add(resolved);
                            files.push(resolved);
                        }
                    }
                } else if (entry.isDirectory() && recursive && depth < 10) {
                    await walk(fullPath, depth + 1);
                }
            }
        }
    };

    for (const p of inputPaths) {
        if (typeof p === "string" && p.trim()) {
            await walk(p.trim(), 0);
        }
    }

    return { files, errors };
}

async function resolveUniqueDestPath(destDir: string, originalFilename: string): Promise<string> {
    const sanitized = sanitizeFilename(originalFilename) || "track.mp3";
    const ext = path.extname(sanitized);
    const base = path.basename(sanitized, ext);
    let candidate = path.join(destDir, sanitized);
    let counter = 1;
    while (await fs.pathExists(candidate)) {
        candidate = path.join(destDir, `${base}-${counter}${ext}`);
        counter++;
    }
    return candidate;
}

export function createMcpServer(
    container: ServiceContainer,
    getSessionUser: () => McpSessionUser | null
): Server {
    const { library, database, scannerService, config } = container;

    // Create the MCP server instance
    const mcpServer = new Server(
        {
            name: "tunecamp-mcp-server",
            version: "1.0.0"
        },
        {
            capabilities: {
                tools: {}
            }
        }
    );

    // Register ListTools request handler
    mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
        return {
            tools: [
                {
                    name: "search_music",
                    description: "Search for tracks, albums, or artists in the TuneCamp library.",
                    inputSchema: {
                        type: "object",
                        properties: {
                            query: {
                                type: "string",
                                description: "The search query (e.g. artist name, track title, album title)"
                            }
                        },
                        required: ["query"]
                    }
                },
                {
                    name: "list_recent_albums",
                    description: "Retrieve a list of the most recently added library albums.",
                    inputSchema: {
                        type: "object",
                        properties: {
                            limit: {
                                type: "integer",
                                description: "Maximum number of albums to return (default: 20)",
                                minimum: 1,
                                maximum: 100
                            }
                        }
                    }
                },
                {
                    name: "scan_library",
                    description: "Trigger a background scan of the local music directory to find new audio files.",
                    inputSchema: {
                        type: "object",
                        properties: {}
                    }
                },
                {
                    name: "get_system_stats",
                    description: "Get general system statistics including tracks count, albums count, and disk space usage.",
                    inputSchema: {
                        type: "object",
                        properties: {}
                    }
                },
                {
                    name: "list_playlists",
                    description: "List playlists in the TuneCamp library.",
                    inputSchema: {
                        type: "object",
                        properties: {
                            includeDynamic: {
                                type: "boolean",
                                description: "Whether to also include dynamic genre-based playlists (default: false)"
                            }
                        }
                    }
                },
                {
                    name: "create_playlist",
                    description: "Create a new playlist in TuneCamp.",
                    inputSchema: {
                        type: "object",
                        properties: {
                            name: {
                                type: "string",
                                description: "Name of the playlist"
                            },
                            description: {
                                type: "string",
                                description: "Optional playlist description"
                            },
                            isPublic: {
                                type: "boolean",
                                description: "Whether the playlist is publicly visible (default: false)"
                            }
                        },
                        required: ["name"]
                    }
                },
                {
                    name: "add_tracks_to_playlist",
                    description: "Add one or more existing library tracks to a playlist by their IDs.",
                    inputSchema: {
                        type: "object",
                        properties: {
                            playlistId: {
                                type: "integer",
                                description: "Target playlist ID"
                            },
                            trackIds: {
                                type: "array",
                                items: { type: "integer" },
                                description: "Array of track IDs to add to the playlist",
                                minItems: 1
                            }
                        },
                        required: ["playlistId", "trackIds"]
                    }
                },
                {
                    name: "import_tracks",
                    description: "Import local audio files or folders into TuneCamp's music directory, index them, and optionally add them to a playlist.",
                    inputSchema: {
                        type: "object",
                        properties: {
                            paths: {
                                type: "array",
                                items: { type: "string" },
                                description: "Local file paths or directory paths containing audio files (.mp3, .flac, .ogg, .wav, .m4a, .aac, .opus)",
                                minItems: 1
                            },
                            recursive: {
                                type: "boolean",
                                description: "Recursively scan subdirectories when a directory path is provided (default: false)"
                            },
                            genre: {
                                type: "string",
                                description: "Optional genre metadata hint to apply to imported tracks when missing from file tags"
                            },
                            playlistId: {
                                type: "integer",
                                description: "Optional existing playlist ID to add all imported tracks to"
                            },
                            playlistName: {
                                type: "string",
                                description: "Optional playlist name; reuses an existing playlist with this name or creates a new one, then adds all imported tracks"
                            },
                            isPublic: {
                                type: "boolean",
                                description: "Visibility if creating a new playlist via playlistName (default: false)"
                            },
                            targetSubdir: {
                                type: "string",
                                description: "Subdirectory inside TuneCamp's musicDir where files will be copied (default: 'tracks')"
                            }
                        },
                        required: ["paths"]
                    }
                }
            ]
        };
    });

    // Register CallTool request handler
    mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
        const { name, arguments: args } = request.params;
        if (!getSessionUser()?.username) {
            throw new McpError(ErrorCode.InvalidRequest, "Authentication required");
        }

        try {
            switch (name) {
                case "search_music": {
                    const query = String(args?.query || "").trim();
                    if (!query) {
                        throw new McpError(ErrorCode.InvalidParams, "Query parameter is required");
                    }

                    const results = library.search(query, VisibilityProfile.ALL_ACCESS);
                    
                    // Format results nicely as readable text
                    let responseText = `Search results for "${query}":\n\n`;

                    if (results.artists.length > 0) {
                        responseText += `Artists (${results.artists.length}):\n`;
                        results.artists.forEach(a => {
                            responseText += `- ${a.name} (Slug: ${a.slug})\n`;
                        });
                        responseText += "\n";
                    }

                    if (results.albums.length > 0) {
                        responseText += `Albums (${results.albums.length}):\n`;
                        results.albums.forEach(a => {
                            responseText += `- ${a.title} by ${a.artist_name || "Unknown"} (Slug: ${a.slug}, Year: ${a.year || "N/A"})\n`;
                        });
                        responseText += "\n";
                    }

                    if (results.tracks.length > 0) {
                        responseText += `Tracks (${results.tracks.length}):\n`;
                        results.tracks.forEach(t => {
                            responseText += `- [ID: ${t.id}] "${t.title}" by ${t.artist_name || "Unknown"} (Album: ${t.album_title || "N/A"}, Duration: ${Math.round(t.duration || 0)}s)\n`;
                        });
                    }

                    if (results.artists.length === 0 && results.albums.length === 0 && results.tracks.length === 0) {
                        responseText += "No results found.";
                    }

                    return {
                        content: [
                            {
                                type: "text",
                                text: responseText
                            }
                        ]
                    };
                }

                case "list_recent_albums": {
                    const limit = Number(args?.limit ?? 20);
                    const albums = database.db.prepare(`
                        SELECT a.id, a.title, a.slug, a.genre, a.year, a.created_at, ar.name as artist_name 
                        FROM albums a 
                        LEFT JOIN artists ar ON a.artist_id = ar.id 
                        ORDER BY a.created_at DESC 
                        LIMIT ?
                    `).all(limit) as any[];

                    let responseText = `Recent albums (limit ${limit}):\n\n`;
                    if (albums.length === 0) {
                        responseText += "No albums in library.";
                    } else {
                        albums.forEach((a, index) => {
                            responseText += `${index + 1}. "${a.title}" by ${a.artist_name || "Unknown Artist"} (${a.year || "N/A"}) - Added: ${a.created_at}\n`;
                        });
                    }

                    return {
                        content: [
                            {
                                type: "text",
                                text: responseText
                            }
                        ]
                    };
                }

                case "scan_library": {
                    const isRunning = taskManager.getStatus("library-rescan")?.status === "running";
                    if (isRunning) {
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: "A library scan is already in progress."
                                }
                            ]
                        };
                    }

                    const musicDir = config.musicDir;
                    const started = taskManager.run("library-rescan", async () => {
                        console.log(`🔍 [MCP] Starting manual library scan: ${musicDir}`);
                        const result = await scannerService.scanDirectory(musicDir, (processed, total, message) => {
                            taskManager.updateProgress("library-rescan", processed, total, message || `Scanning library: ${processed}/${total} files`);
                        });
                        console.log(`✅ [MCP] Scan complete. Processed ${result.successful.length} files.`);
                        return { processed: result.successful.length, failed: result.failed.length };
                    });

                    return {
                        content: [
                            {
                                type: "text",
                                text: started 
                                    ? "Library scan successfully started in the background." 
                                    : "Failed to start library scan."
                            }
                        ]
                    };
                }

                case "get_system_stats": {
                    const stats = await library.getStats();
                    
                    // Format byte sizes into readable MB/GB
                    const formatBytes = (bytes: number) => {
                        if (bytes === 0) return "0 Bytes";
                        const k = 1024;
                        const sizes = ["Bytes", "KB", "MB", "GB", "TB"];
                        const i = Math.floor(Math.log(bytes) / Math.log(k));
                        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
                    };

                    const responseText = [
                        "TuneCamp System Statistics:",
                        `- Total Artists: ${stats.artists}`,
                        `- Total Albums: ${stats.albums} (${stats.publicAlbums} public)`,
                        `- Total Tracks: ${stats.tracks}`,
                        `- Total Storage Used: ${formatBytes(stats.storageUsed)}`,
                        `- Different Genres: ${stats.genresCount}`
                    ].join("\n");

                    return {
                        content: [
                            {
                                type: "text",
                                text: responseText
                            }
                        ]
                    };
                }

                case "list_playlists": {
                    const currentSessionUser = getSessionUser();
                    const includeDynamic = Boolean(args?.includeDynamic);
                    const isAdmin = Boolean(currentSessionUser?.isAdmin || currentSessionUser?.isSuperUser);
                    const profile = isAdmin ? VisibilityProfile.ALL_ACCESS : VisibilityProfile.PUBLIC_STAGE;
                    const playlists = isAdmin || !currentSessionUser?.username
                        ? library.getPlaylists(undefined, VisibilityProfile.ALL_ACCESS)
                        : (() => {
                            const own = library.getPlaylists(currentSessionUser.username, VisibilityProfile.ALL_ACCESS);
                            const pub = library.getPlaylists(undefined, VisibilityProfile.PUBLIC_STAGE);
                            const seenIds = new Set(own.map(p => p.id));
                            return [...own, ...pub.filter(p => !seenIds.has(p.id))];
                        })();

                    const lines: string[] = [`Playlists (${playlists.length}):`];
                    if (playlists.length === 0) {
                        lines.push("- None");
                    } else {
                        for (const p of playlists) {
                            const trackCount = library.getPlaylistTracks(Number(p.id)).length;
                            lines.push(`- [ID: ${p.id}] "${p.name}" by ${p.username} (${p.isPublic ? "public" : "private"}, ${trackCount} tracks)${p.description ? ` - ${p.description}` : ""}`);
                        }
                    }

                    if (includeDynamic) {
                        const genres = library.getGenres(profile);
                        const genreCounts = library.getGenreTrackCounts(profile);
                        lines.push("", `Dynamic Genre Playlists (${genres.length}):`);
                        for (const genre of genres) {
                            const count = genreCounts.get(genre.toLowerCase()) || 0;
                            lines.push(`- [genre:${genre}] "${genre}" (${count} tracks)`);
                        }
                    }

                    return {
                        content: [{ type: "text", text: lines.join("\n") }]
                    };
                }

                case "create_playlist": {
                    const currentSessionUser = getSessionUser();
                    if (currentSessionUser && !currentSessionUser.isAdmin && !currentSessionUser.isActive) {
                        throw new McpError(ErrorCode.InvalidRequest, "Account not active");
                    }

                    const name = typeof args?.name === "string" ? args.name.trim() : "";
                    if (!name) {
                        throw new McpError(ErrorCode.InvalidParams, "Playlist name is required");
                    }

                    const description = typeof args?.description === "string" ? args.description.trim() : undefined;
                    const isPublic = Boolean(args?.isPublic);
                    const username = currentSessionUser?.username || "admin";
                    const id = library.createPlaylist(name, username, description, isPublic);

                    return {
                        content: [
                            {
                                type: "text",
                                text: `Created playlist "${name}" (ID: ${id}, owner: ${username}, public: ${isPublic}).`
                            }
                        ]
                    };
                }

                case "add_tracks_to_playlist": {
                    const currentSessionUser = getSessionUser();
                    if (currentSessionUser && !currentSessionUser.isAdmin && !currentSessionUser.isActive) {
                        throw new McpError(ErrorCode.InvalidRequest, "Account not active");
                    }

                    const playlistId = Number(args?.playlistId);
                    if (!Number.isInteger(playlistId) || playlistId <= 0) {
                        throw new McpError(ErrorCode.InvalidParams, "Valid playlistId is required");
                    }

                    const rawTrackIds = Array.isArray(args?.trackIds) ? args.trackIds : [];
                    const trackIds = rawTrackIds.map(Number).filter(id => Number.isInteger(id) && id > 0);
                    if (trackIds.length === 0) {
                        throw new McpError(ErrorCode.InvalidParams, "trackIds must be a non-empty array of positive integers");
                    }

                    const playlist = library.getPlaylist(playlistId);
                    if (!playlist) {
                        throw new McpError(ErrorCode.InvalidParams, `Playlist ${playlistId} not found`);
                    }

                    if (currentSessionUser && !currentSessionUser.isAdmin && playlist.username !== currentSessionUser.username) {
                        throw new McpError(ErrorCode.InvalidRequest, "Cannot modify another user's playlist");
                    }

                    const added: number[] = [];
                    const notFound: number[] = [];

                    for (const trackId of trackIds) {
                        const track = library.getTrack(trackId);
                        if (!track) {
                            notFound.push(trackId);
                            continue;
                        }
                        library.addTrackToPlaylist(playlistId, trackId);
                        added.push(trackId);
                    }

                    const summary = [
                        `Playlist "${playlist.name}" (ID: ${playlistId}): added ${added.length} track(s).`
                    ];
                    if (notFound.length > 0) {
                        summary.push(`Not found track IDs: ${notFound.join(", ")}`);
                    }

                    return {
                        content: [{ type: "text", text: summary.join("\n") }]
                    };
                }

                case "import_tracks": {
                    const currentSessionUser = getSessionUser();
                    if (currentSessionUser && !currentSessionUser.isAdmin && !currentSessionUser.isSuperUser) {
                        throw new McpError(ErrorCode.InvalidRequest, "Admin or superuser privileges are required to import local paths");
                    }

                    const rawPaths = Array.isArray(args?.paths) ? args.paths.map(String) : [];
                    if (rawPaths.length === 0) {
                        throw new McpError(ErrorCode.InvalidParams, "paths must be a non-empty array of file or directory paths");
                    }

                    const recursive = Boolean(args?.recursive);
                    const genre = typeof args?.genre === "string" && args.genre.trim() ? args.genre.trim() : undefined;
                    const isPublic = Boolean(args?.isPublic);
                    const subdir = sanitizeSubdir(typeof args?.targetSubdir === "string" ? args.targetSubdir : undefined);

                    let targetPlaylistId: number | undefined;
                    let targetPlaylistName: string | undefined;
                    let createdPlaylist = false;

                    if (args?.playlistId !== undefined && args?.playlistId !== null) {
                        const pid = Number(args.playlistId);
                        if (!Number.isInteger(pid) || pid <= 0) {
                            throw new McpError(ErrorCode.InvalidParams, "Invalid playlistId");
                        }
                        const existing = library.getPlaylist(pid);
                        if (!existing) {
                            throw new McpError(ErrorCode.InvalidParams, `Playlist ${pid} not found`);
                        }
                        targetPlaylistId = pid;
                        targetPlaylistName = existing.name;
                    } else if (typeof args?.playlistName === "string" && args.playlistName.trim()) {
                        const desiredName = args.playlistName.trim();
                        const allPlaylists = library.getPlaylists(undefined, VisibilityProfile.ALL_ACCESS);
                        const match = allPlaylists.find(p => p.name.trim().toLowerCase() === desiredName.toLowerCase());
                        if (match) {
                            targetPlaylistId = Number(match.id);
                            targetPlaylistName = match.name;
                        } else {
                            const username = currentSessionUser?.username || "admin";
                            targetPlaylistId = library.createPlaylist(desiredName, username, undefined, isPublic);
                            targetPlaylistName = desiredName;
                            createdPlaylist = true;
                        }
                    }

                    const { files, errors: pathErrors } = await collectAudioFiles(rawPaths, recursive);
                    if (files.length === 0) {
                        const detail = pathErrors.length > 0 ? `\nErrors:\n- ${pathErrors.join("\n- ")}` : "";
                        return {
                            content: [{ type: "text", text: `No supported audio files found in the provided paths.${detail}` }]
                        };
                    }

                    const musicDirResolved = path.resolve(config.musicDir);
                    const destDir = path.join(musicDirResolved, subdir);
                    await fs.ensureDir(destDir);

                    const importedTrackIds: number[] = [];
                    const failedFiles: string[] = [];

                    for (const srcPath of files) {
                        try {
                            const isInsideMusicDir =
                                srcPath.toLowerCase().startsWith((musicDirResolved + path.sep).toLowerCase());
                            const destPath = isInsideMusicDir
                                ? srcPath
                                : await resolveUniqueDestPath(destDir, path.basename(srcPath));

                            if (!isInsideMusicDir) {
                                await fs.copy(srcPath, destPath);
                            }

                            const result = await scannerService.processAudioFile(
                                destPath,
                                config.musicDir,
                                undefined,
                                currentSessionUser?.userId,
                                undefined,
                                undefined,
                                genre ? { genre } : undefined
                            );

                            if (result?.success && result.trackId) {
                                importedTrackIds.push(result.trackId);
                                if (targetPlaylistId !== undefined) {
                                    library.addTrackToPlaylist(targetPlaylistId, result.trackId);
                                }
                            } else {
                                failedFiles.push(`${path.basename(srcPath)}: ${result?.message || "Failed to index"}`);
                            }
                        } catch (err: any) {
                            failedFiles.push(`${path.basename(srcPath)}: ${err.message || err}`);
                        }
                    }

                    const lines = [
                        `Import complete:`,
                        `- Audio files found: ${files.length}`,
                        `- Imported & indexed: ${importedTrackIds.length}`,
                        `- Failed: ${failedFiles.length}`
                    ];

                    if (genre) {
                        lines.push(`- Genre hint: ${genre}`);
                    }
                    if (targetPlaylistId !== undefined) {
                        lines.push(`- Playlist: "${targetPlaylistName}" (ID: ${targetPlaylistId}, ${createdPlaylist ? "created" : "existing"})`);
                    }
                    if (importedTrackIds.length > 0) {
                        lines.push(`- Track IDs: ${importedTrackIds.join(", ")}`);
                    }
                    if (pathErrors.length > 0) {
                        lines.push(`- Path errors: ${pathErrors.join("; ")}`);
                    }
                    if (failedFiles.length > 0) {
                        lines.push(`- File errors:\n  - ${failedFiles.slice(0, 20).join("\n  - ")}`);
                    }

                    return {
                        content: [{ type: "text", text: lines.join("\n") }]
                    };
                }

                default:
                    throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
            }
        } catch (error: any) {
            console.error(`[MCP] Tool ${name} error:`, error);
            return {
                content: [
                    {
                        type: "text",
                        text: `Error executing tool: ${error.message || error}`
                    }
                ],
                isError: true
            };
        }
    });

    return mcpServer;
}

export function createMcpRoutes(container: ServiceContainer): Router {
    const router = Router();

    // One MCP server + transport per SSE connection, so each client keeps its own user
    const sessions = new Map<string, { transport: SSEServerTransport; user: McpSessionUser }>();

    // Establish the SSE connection channel
    router.get("/sse", (req: AuthenticatedRequest, res) => {
        console.log(`🔌 [MCP] SSE client connection opened for user ${req.username}`);

        const user: McpSessionUser = {
            username: req.username,
            userId: req.userId,
            isAdmin: req.isAdmin,
            isSuperUser: req.isSuperUser,
            isActive: req.isActive,
        };
        const transport = new SSEServerTransport("/api/mcp/message", res);
        sessions.set(transport.sessionId, { transport, user });

        createMcpServer(container, () => user).connect(transport).catch(err => {
            console.error("[MCP] Connection error:", err);
        });

        // Clean up session reference when the request finishes
        res.on("close", () => {
            console.log(`🔌 [MCP] SSE connection closed for user ${req.username}`);
            sessions.delete(transport.sessionId);
        });
    });

    // Client posts messages to the server through this channel
    router.post("/message", async (req: AuthenticatedRequest, res) => {
        const session = sessions.get(String(req.query.sessionId || ""));
        if (!session) {
            res.status(400).json({ error: "No active MCP SSE session found. Connect to /sse first." });
            return;
        }
        if (session.user.username !== req.username) {
            res.status(403).json({ error: "MCP session belongs to another user" });
            return;
        }

        try {
            await session.transport.handlePostMessage(req, res);
        } catch (error) {
            console.error("[MCP] Message handling failed:", error);
            if (!res.headersSent) {
                res.status(500).json({ error: "Failed to process MCP message" });
            }
        }
    });

    return router;
}
