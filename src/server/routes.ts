import type express from "express";
import { integrateFederation } from "@fedify/express";
import type { ServiceContainer } from "./core/container.js";
import { createAuthRoutes } from "./routes/auth/auth.js";
import { createAdminRoutes } from "./routes/admin/admin.js";
import { createCatalogRoutes } from "./routes/library/catalog.js";
import { createAlbumsRoutes } from "./routes/library/albums.js";
import { createTracksRoutes } from "./routes/library/tracks.js";
import { createSamplesRoutes } from "./routes/library/samples.js";
import { createSamplePacksRoutes } from "./routes/library/sample-packs.js";
import { createCollabRoutes } from "./routes/library/collab.js";
import { createArtistsRoutes } from "./routes/library/artists.js";
import { createPlaylistsRoutes } from "./routes/library/playlists.js";
import { createUploadRoutes } from "./routes/library/upload.js";
import { createReleaseRouter } from "./routes/library/releases.js";
import { createImportRoutes } from "./routes/library/import.js";
import { createStatsRoutes } from "./routes/admin/stats.js";
import { createUsersRoutes } from "./routes/auth/users.js";
import { createLibraryRoutes } from "./routes/auth/library.js";
import { createMcpRoutes } from "./routes/api/mcp.js";
import { createAiRoutes } from "./routes/api/ai.js";
import { createCommentsRoutes } from "./routes/network/comments.js";
import { createCommunityRoutes } from "./routes/network/community.js";
import { createLibraryStatsRoutes } from "./routes/admin/library-stats.js";
import { createBrowserRoutes } from "./routes/admin/browser.js";
import { createMetadataRoutes } from "./routes/admin/metadata.js";
import { createUnlockRoutes } from "./routes/api/unlock.js";
import { createPaymentsRoutes } from "./routes/api/payments.js";
import { createActivityPubRoutes } from "./routes/network/activitypub.js";
import { createAccountMigrationRoutes } from "./routes/network/account-migration.js";
import { createBackupRoutes } from "./routes/admin/backup.js";
import { createSubsonicRouter } from "./routes/api/subsonic.js";
import { createProxyRoutes } from "./routes/network/proxy.js";
import { createMiscRoutes } from "./routes/api/misc.js";
import { createBoardRoutes } from "./routes/api/board.js";
import { createLiveRoutes } from "./routes/api/live.js";
import { createNowPlayingRoutes } from "./routes/api/now-playing.js";
import { createSearchRoutes } from "./routes/network/search.js";
import { createTaskRoutes } from "./routes/admin/tasks.js";
import { createRadioRoutes } from "./routes/api/radio.js";
import { createLifecycleRoutes } from "./routes/api/lifecycle.js";
import { requireModuleEnabled } from "./middleware/moduleGuard.js";
import { rateLimit } from "./middleware/rateLimit.js";
import { createInboxLocalActorGuard } from "./modules/fedify/inbox-guard.js";

import { createEmbedRoutes } from "./routes/embed/embed.routes.js";

export function registerRoutes(
	app: express.Express,
	container: ServiceContainer,
	federation: any,
): void {
	const { authMiddleware } = container;
	const isSolo = container.catalogService.isSingleArtist();

	// Mounted before every router: an account still on a built-in default
	// password may not use the instance beyond changing that password. Must stay
	// ahead of the route table so no endpoint can be added outside its reach.
	app.use("/api", authMiddleware.requirePasswordChanged);
	app.use("/rest", authMiddleware.requirePasswordChanged);


	app.use(
		"/api/admin/upload",
		authMiddleware.requireUser,
		createUploadRoutes(container),
	);
	app.use(
		"/api/admin/backup",
		authMiddleware.requireAdmin,
		createBackupRoutes(container, () => {
			process.exit(0);
		}),
	);

	// Health endpoint MUST be before fedify middleware to avoid blocking
	app.get("/health", (req, res) => {
		res.status(200).json({ status: "ok", timestamp: new Date().toISOString() });
	});

	// Scope fedify to federation paths only — global use() was blocking ALL requests.
	// Rate-limit ActivityPub inbox POSTs to blunt unauthenticated keyId fetch abuse,
	// and reject any inbound request signed with a local actor's keyId before Fedify runs.
	const fedifyMiddleware = integrateFederation(federation, () => undefined);
	const inboxRateLimiter = rateLimit({
		windowMs: 60 * 1000,
		max: 60,
		message: "Too many inbox requests, please try again later.",
	});
	const inboxLocalActorGuard = createInboxLocalActorGuard(
		() => container.database.getSetting("publicUrl") || container.config.publicUrl,
	);
	app.use((req, res, next) => {
		const p = req.path;
		if (
			p === "/.well-known" ||
			p.startsWith("/.well-known/") ||
			p === "/users" ||
			p.startsWith("/users/") ||
			p === "/ap" ||
			p.startsWith("/ap/") ||
			p === "/audio" ||
			p.startsWith("/audio/") ||
			p === "/nodeinfo" ||
			p.startsWith("/nodeinfo/") ||
			p === "/inbox"
		) {
			if (req.method === "POST" && (p === "/inbox" || /^\/users\/[^/]+\/inbox$/.test(p))) {
				return inboxRateLimiter(req, res, () =>
					inboxLocalActorGuard(req, res, () => fedifyMiddleware(req, res, next)),
				);
			}
			return fedifyMiddleware(req, res, next);
		}
		next();
	});
	app.use(
		"/api/payments",
		authMiddleware.optionalAuth,
		createPaymentsRoutes(container),
	);

	app.use("/", createMiscRoutes(container));
	app.use("/rest", createSubsonicRouter(container));

	app.use(
		"/api/auth",
		authMiddleware.optionalAuth,
		createAuthRoutes(container),
	);
	app.use("/api/library", createLibraryRoutes(container));
	app.use(
		"/api/admin",
		authMiddleware.requireUser,
		createAdminRoutes(container),
	);
	app.use(
		"/api/catalog",
		authMiddleware.optionalAuth,
		createCatalogRoutes(container),
	);
	app.use(
		"/api/artists",
		authMiddleware.optionalAuth,
		createArtistsRoutes(container),
	);
	app.use(
		"/api/albums",
		authMiddleware.optionalAuth,
		createAlbumsRoutes(container),
	);
	app.use(
		"/api/tracks",
		authMiddleware.optionalAuth,
		createTracksRoutes(container),
	);
	if (!isSolo) {
		app.use(
			"/api/samples",
			authMiddleware.optionalAuth,
			requireModuleEnabled(container, "hideSamples", { allowAdmin: true }),
			createSamplesRoutes(container),
		);
		app.use(
			"/api/sample-packs",
			authMiddleware.optionalAuth,
			requireModuleEnabled(container, "hideSamples", { allowAdmin: true }),
			createSamplePacksRoutes(container),
		);
	}
	app.use(
		"/api/playlists",
		authMiddleware.optionalAuth,
		createPlaylistsRoutes(container),
	);
	if (!isSolo) {
		app.use(
			"/api/collab",
			authMiddleware.requireUser,
			requireModuleEnabled(container, "hideCollab", { allowAdmin: true }),
			createCollabRoutes(container),
		);
	}

	app.use(
		"/api/import",
		authMiddleware.requireUser,
		createImportRoutes(container),
	);

	const releaseRouter = createReleaseRouter(container);
	app.use("/api/releases", authMiddleware.optionalAuth, releaseRouter);
	app.use("/api/admin/releases", authMiddleware.requireUser, releaseRouter);
	app.use("/api/stats", createStatsRoutes(container));
	app.use("/api/stats/library", createLibraryStatsRoutes(container));
	app.use("/api/community", createCommunityRoutes(container));
	app.use(
		"/api/browser",
		authMiddleware.requireRootAdmin,
		createBrowserRoutes(container),
	);
	app.use(
		"/api/metadata",
		authMiddleware.requireRootAdmin,
		createMetadataRoutes(container),
	);
	app.use("/api/users", createUsersRoutes(container));
	app.use("/api/mcp", authMiddleware.requireUser, createMcpRoutes(container));
	app.use("/api/ai", authMiddleware.requireUser, createAiRoutes(container));
	app.use("/api/comments", createCommentsRoutes(container));
	if (!isSolo) {
		app.use(
			"/api/board",
			authMiddleware.optionalAuth,
			requireModuleEnabled(container, "boardEnabled", {
				invert: true,
				allowAdmin: true,
			}),
			createBoardRoutes(container),
		);
	}
	app.use(
		"/api/live",
		requireModuleEnabled(container, "hideLive", { allowAdmin: true }),
		createLiveRoutes(container),
	);
	app.use("/api/radio", createRadioRoutes(container));
	app.use("/api/now-playing", createNowPlayingRoutes(container));
	app.use("/api/unlock", createUnlockRoutes(container));

	app.use(
		"/api/lifecycle",
		authMiddleware.requireUser,
		createLifecycleRoutes(container),
	);
	app.use("/api/ap", createActivityPubRoutes(container));
	app.use(
		"/api/account",
		authMiddleware.requireUser,
		createAccountMigrationRoutes(container),
	);
	app.use("/api/proxy", createProxyRoutes(container));
	app.use(
		"/api/admin/tasks",
		authMiddleware.requireAdmin,
		createTaskRoutes(container),
	);
	app.use(
		"/api/search",
		authMiddleware.optionalAuth,
		createSearchRoutes(container),
	);
	app.use("/embed", createEmbedRoutes(container));

}
