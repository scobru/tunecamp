import { Router, json } from "express";
import type { AuthenticatedRequest } from "../../middleware/auth.js";
import { validatePassword, validateEmail } from "../../common/validators.js";
import { UserRole } from "../../common/visibility.js";
import { rateLimit } from "../../middleware/rateLimit.js";
import { sendBrevoEmail } from "../../utils/mailer.js";
import { FidChallengeManager } from "fid";

const authChallengeManager = new FidChallengeManager(10, 5);

import type { ServiceContainer } from "../../core/container.js";

export function createAuthRoutes(container: ServiceContainer): Router {
	const authService = container.authService;
	const authMiddleware = container.authMiddleware;
	const config = container.config;
	const identity = container.identity;
	const database = container.database;
	const apService: ServiceContainer["apService"] =
		(container as any).apService || null;
	const router = Router();
	router.use(json({ limit: "10mb" }));

	/**
	 * GET /api/auth/challenge
	 * Generates a cryptographic challenge for Zero-Knowledge login
	 */
	router.get(
		"/challenge",
		rateLimit({ windowMs: 15 * 60 * 1000, max: 30 }),
		(req, res) => {
			const username = req.query.username as string;
			if (!username) {
				return res.status(400).json({ error: "username required" });
			}

			const challenge = authChallengeManager.createChallenge(
				username,
				req.hostname || (config as any).host || "localhost",
			);

			return res.json({ success: true, challenge });
		},
	);

	/**
	 * POST /api/auth/login
	 * Login with admin password or ZK signature, returns JWT token
	 */
	router.post(
		"/login",
		rateLimit({ windowMs: 15 * 60 * 1000, max: 20 }),
		async (req, res) => {
			try {
				const { username, password, zenPubKey, challenge, signature } =
					req.body;

				// Check if first run
				if (authService.isFirstRun()) {
					return res.status(400).json({
						error: "No admin account set up",
						firstRun: true,
					});
				}

				// Default to 'admin' if no username provided (legacy/default support)
				const userToAuth = username || "admin";
				let result: any;

				if (zenPubKey && challenge && signature) {
					// Zero-Knowledge Authentication Flow

					// Verify the signature against the nonce
					const isValid = await authChallengeManager.consumeChallenge(
						userToAuth,
						challenge.nonce,
						signature,
						zenPubKey,
					);

					if (!isValid) {
						return res
							.status(401)
							.json({ error: "Invalid ZK signature or expired challenge" });
					}

					// Check if user exists and zenPubKey matches
					result = await authService.authenticateByFid(zenPubKey);

					if (result && result.success) {
						const dbUser = authService.getUserByZenPubKey(zenPubKey);
						if (
							!dbUser ||
							dbUser.username.toLowerCase() !== userToAuth.toLowerCase()
						) {
							result = false;
						} else {
							const fullUser = authService.getUserByUsername(userToAuth) as any;
							if (fullUser) {
								result.zenPub = zenPubKey;
								result.zenAuthMode = fullUser.zen_auth_mode;
							}
						}
					}
				} else if (password) {
					// Legacy Password Flow
					result = await authService.authenticateUser(userToAuth, password);
					if (result && result.success) {
						const dbUser = authService.getUserByUsername(userToAuth) as any;
						result.zenAuthMode = dbUser?.zen_auth_mode || "local";
						result.zenPub = dbUser?.zen_pub || null;
					}
				} else {
					return res
						.status(400)
						.json({ error: "Password or ZK signature required" });
				}

				if (!result || !result.success) {
					return res.status(401).json({ error: "Invalid credentials" });
				}

				// Phase 4: lazily generate AP keys for this user (fire-and-forget)
				apService
					?.ensureUserKeys(result.id)
					.catch((e: any) => console.error("[AP] User key gen failed:", e));

				const token = authService.generateToken({
					isAdmin: result.isAdmin || false,
					username: userToAuth,
					artistId: result.artistId || null,
					role: result.role || UserRole.NORMAL_USER,
					isActive: result.isActive ?? true,
					userId: result.id,
					tokenVersion: result.tokenVersion || 0,
				});

				res.json({
					token,
					expiresIn: "7d",
					username: userToAuth,
					isRootAdmin: authService.isRootAdmin(userToAuth),
					artistId: result.artistId || null,
					userId: result.id,
					role: result.role || UserRole.NORMAL_USER,
					mustChangePassword: await authService.isDefaultPassword(userToAuth),
					isActive: result.isActive,
					zenPub: result.zenPub,
					zenAuthMode: result.zenAuthMode,
				});
			} catch (error) {
				console.error("Login error:", error);
				res.status(500).json({ error: "Login failed" });
			}
		},
	);

	/**
	 * POST /api/auth/setup
	 * Set initial admin password (first run only)
	 */
	router.post(
		"/setup",
		rateLimit({ windowMs: 15 * 60 * 1000, max: 20 }),
		async (req, res) => {
			try {
				if (!authService.isFirstRun()) {
					return res
						.status(400)
						.json({ error: "Admin account already set up" });
				}

				const { username, password, zenPubKey } = req.body;

				if (!password && !zenPubKey) {
					return res
						.status(400)
						.json({ error: "Password or zenPubKey required" });
				}

				if (password) {
					const passwordValidation = validatePassword(password);
					if (!passwordValidation.valid) {
						return res.status(400).json({ error: passwordValidation.error });
					}
				}

				const userToCreate = username || "admin";

				const result = await authService.createAdmin(
					userToCreate,
					password || null,
					null,
					UserRole.ROOT_ADMIN,
					zenPubKey,
				);
				// New root admin has no artist link
				const token = authService.generateToken({
					isAdmin: true,
					username: userToCreate,
					artistId: null,
					role: UserRole.ROOT_ADMIN,
					isActive: true,
					userId: result.id,
					tokenVersion: 0,
				});

				res.json({
					message: "Admin account created successfully",
					token,
					expiresIn: "7d",
					username: userToCreate,
					userId: result.id,
					isRootAdmin: true,
				});
			} catch (error) {
				console.error("Setup error:", error);
				res.status(500).json({ error: "Setup failed" });
			}
		},
	);

	/**
	 * POST /api/auth/logout-all
	 * Ends every session of the caller's account, on every device. Signing out of
	 * one browser alone only forgets the token there; it stays valid for 7 days.
	 */
	router.post("/logout-all", authMiddleware.requireUser, (req: AuthenticatedRequest, res) => {
		if (!req.userId) return res.status(401).json({ error: "Session required" });
		authService.revokeTokens(req.userId);
		res.status(204).end();
	});

	/**
	 * POST /api/auth/url-token
	 * A 10-minute token for URLs the browser loads by itself (<audio>, download
	 * links, EventSource), which cannot send the Authorization header.
	 */
	router.post("/url-token", authMiddleware.requireUser, async (req, res) => {
		const header = req.headers.authorization || "";
		const token = header.startsWith("Bearer ") ? await authService.issueUrlToken(header.substring(7)) : null;
		if (!token) return res.status(401).json({ error: "Session required" });
		res.json({ token, expiresIn: 600 });
	});

	/**
	 * POST /api/auth/password
	 * Change own password (any authenticated user)
	 */
	router.post(
		"/password",
		rateLimit({ windowMs: 15 * 60 * 1000, max: 20 }),
		authMiddleware.requireUser,
		async (req: AuthenticatedRequest, res) => {
			try {
				const { currentPassword, newPassword } = req.body;
				// Get username from the token (injected by middleware)
				const username = req.username;
				// We should also preserve the artistId in the new token
				const artistId = req.artistId || null;

				if (!username) {
					return res.status(401).json({ error: "User context not found" });
				}

				// FID-only accounts have no local password, so authenticateUser below
				// would reject them with a misleading "current password is incorrect".
				// Checked by id, not username: the token's username may be an alias.
				if (req.userId && authService.isFidOnlyAccount(req.userId)) {
					return res.status(400).json({
						error:
							"This account signs in with its FID identity and has no password to change.",
					});
				}

				if (!currentPassword || !newPassword) {
					return res.status(400).json({
						error: "Current and new password required",
					});
				}

				const passwordValidation = validatePassword(newPassword);
				if (!passwordValidation.valid) {
					return res.status(400).json({ error: passwordValidation.error });
				}

				const valid = await authService.authenticateUser(
					username,
					currentPassword,
				);
				if (!valid || !valid.success) {
					return res
						.status(401)
						.json({ error: "Current password is incorrect" });
				}

				await authService.changePassword(username, newPassword);

				const authResult = await authService.authenticateUser(
					username,
					newPassword,
				);
				const tokenVersion =
					authResult && authResult.success ? authResult.tokenVersion : 0;

				const token = authService.generateToken({
					isAdmin: req.isAdmin ?? false,
					username,
					artistId,
					role: req.role || UserRole.NORMAL_USER,
					isActive: req.isActive ?? true,
					userId: req.userId || 0,
					tokenVersion: tokenVersion,
				});

				res.json({
					message: "Password changed successfully",
					token,
					expiresIn: "7d",
				});
			} catch (error) {
				console.error("Password change error:", error);
				res.status(500).json({ error: "Password change failed" });
			}
		},
	);

	/**
	 * POST /api/auth/forgot-password
	 * Request a password reset email via Brevo. Always responds with a generic
	 * message regardless of whether the email is registered, to avoid leaking
	 * which accounts exist.
	 */
	router.post(
		"/forgot-password",
		rateLimit({ windowMs: 15 * 60 * 1000, max: 5 }),
		async (req, res) => {
			const { email } = req.body;
			if (!email || typeof email !== "string") {
				return res.status(400).json({ error: "Email required" });
			}

			try {
				// The link must point at the configured public URL, never the request's
				// Host header: a forged Host would mail a real token to the attacker's site.
				const base = String(
					(identity || database)?.getSetting?.("publicUrl") || config?.publicUrl || "",
				).replace(/\/$/, "");
				const result = base ? authService.createPasswordResetToken(email) : null;
				if (!base) {
					console.warn("[Auth] Password reset requested, but no public URL is configured; no link sent.");
				}
				if (result) {
					const resetUrl = `${base}/reset-password?token=${result.token}`;
					await sendBrevoEmail(
						config,
						email,
						"Reset your password",
						`<p>Hi ${result.username},</p><p>Click the link below to reset your password. This link expires in 30 minutes.</p><p><a href="${resetUrl}">${resetUrl}</a></p><p>If you didn't request this, you can ignore this email.</p>`,
						identity || database,
					);
				}
			} catch (error) {
				console.error("Forgot-password error:", error);
				// Don't leak success/failure — fall through to the generic response.
			}

			res.json({
				message: "If that email is registered, a reset link has been sent.",
			});
		},
	);

	/**
	 * POST /api/auth/reset-password
	 * Complete a password reset using the token emailed by /forgot-password.
	 */
	router.post(
		"/reset-password",
		rateLimit({ windowMs: 15 * 60 * 1000, max: 10 }),
		async (req, res) => {
			const { token, newPassword } = req.body;
			if (!token || !newPassword) {
				return res
					.status(400)
					.json({ error: "Token and new password required" });
			}

			const passwordValidation = validatePassword(newPassword);
			if (!passwordValidation.valid) {
				return res.status(400).json({ error: passwordValidation.error });
			}

			const success = await authService.resetPasswordWithToken(
				token,
				newPassword,
			);
			if (!success) {
				return res.status(400).json({ error: "Invalid or expired reset link" });
			}

			res.json({ message: "Password reset successfully. You can now log in." });
		},
	);

	/**
	 * GET /api/auth/security-questions
	 */
	router.get(
		"/security-questions",
		rateLimit({ windowMs: 15 * 60 * 1000, max: 10 }),
		(req, res) => {
			const username = req.query.username as string;
			if (!username)
				return res.status(400).json({ error: "Username required" });
			const qs = authService.getSecurityQuestions(username);
			if (!qs)
				return res
					.status(404)
					.json({ error: "No security questions set for this user" });
			res.json(qs);
		},
	);

	/**
	 * POST /api/auth/security-questions
	 */
	router.post(
		"/security-questions",
		rateLimit({ windowMs: 15 * 60 * 1000, max: 20 }),
		authMiddleware.requireUser,
		async (req: AuthenticatedRequest, res) => {
			try {
				const { q1, a1, q2, a2 } = req.body;
				// a1 and a2 can now be encrypted payloads instead of answers
				if (!q1 || !a1 || !q2 || !a2)
					return res
						.status(400)
						.json({ error: "Both questions and answers/payloads required" });
				await authService.setSecurityQuestions(req.userId!, q1, a1, q2, a2);
				res.json({ success: true });
			} catch (error) {
				console.error("Set security questions error:", error);
				res.status(500).json({ error: "Failed to set security questions" });
			}
		},
	);

	/**
	 * GET /api/auth/subsonic-password
	 * Reports whether an app password exists. The value itself is never
	 * re-served: it is shown once, at creation.
	 */
	router.get(
		"/subsonic-password",
		authMiddleware.requireUser,
		async (req: AuthenticatedRequest, res) => {
			const username = req.username;
			if (!username) return res.status(401).json({ error: "Unauthorized" });
			res.json({ configured: authService.hasSubsonicAppPassword(username) });
		},
	);

	/**
	 * POST /api/auth/subsonic-password
	 * Mints a Subsonic app password for the caller and returns it once.
	 * Replaces any previous one, so existing clients must be reconfigured.
	 */
	router.post(
		"/subsonic-password",
		rateLimit({ windowMs: 15 * 60 * 1000, max: 10 }),
		authMiddleware.requireUser,
		async (req: AuthenticatedRequest, res) => {
			try {
				const username = req.username;
				if (!username) return res.status(401).json({ error: "Unauthorized" });
				const appPassword = authService.createSubsonicAppPassword(username);
				if (!appPassword)
					return res.status(404).json({ error: "User not found" });
				res.json({ appPassword });
			} catch (error) {
				console.error("Subsonic app password creation error:", error);
				res.status(500).json({ error: "Failed to create app password" });
			}
		},
	);

	/**
	 * DELETE /api/auth/subsonic-password
	 */
	router.delete(
		"/subsonic-password",
		authMiddleware.requireUser,
		async (req: AuthenticatedRequest, res) => {
			try {
				const username = req.username;
				if (!username) return res.status(401).json({ error: "Unauthorized" });
				authService.revokeSubsonicAppPassword(username);
				res.json({ success: true });
			} catch (error) {
				console.error("Subsonic app password revocation error:", error);
				res.status(500).json({ error: "Failed to revoke app password" });
			}
		},
	);

	/**
	 * POST /api/auth/reset-password-security
	 */
	// shortcut: in-memory per process, like the IP limiter; fine for one process.
	const SECURITY_RESET_MAX = 5;
	const SECURITY_RESET_WINDOW_MS = 60 * 60 * 1000;
	const securityResetAttempts = new Map<string, number[]>();

	router.post(
		"/reset-password-security",
		rateLimit({ windowMs: 15 * 60 * 1000, max: 10 }),
		async (req, res) => {
			try {
				const { username, a1, a2, newPassword } = req.body;
				if (!username || !a1 || !a2 || !newPassword)
					return res.status(400).json({ error: "All fields required" });

				// Two short answers are easy to guess: cap attempts per account, not
				// only per IP (an attacker can rotate addresses).
				const key = String(username).toLowerCase();
				const now = Date.now();
				if (securityResetAttempts.size > 10_000) {
					for (const [k, times] of securityResetAttempts) {
						if (!times.some((t) => now - t < SECURITY_RESET_WINDOW_MS)) securityResetAttempts.delete(k);
					}
				}
				const recent = (securityResetAttempts.get(key) || []).filter((t) => now - t < SECURITY_RESET_WINDOW_MS);
				if (recent.length >= SECURITY_RESET_MAX) {
					return res.status(429).json({ error: "Too many attempts for this account. Try again later." });
				}
				recent.push(now);
				securityResetAttempts.set(key, recent);

				const passwordValidation = validatePassword(newPassword);
				if (!passwordValidation.valid) {
					return res.status(400).json({ error: passwordValidation.error });
				}

				const success = await authService.resetPasswordWithSecurityQuestions(
					username,
					a1,
					a2,
					newPassword,
				);
				if (!success) {
					return res.status(400).json({ error: "Incorrect answers" });
				}
				res.json({
					message: "Password reset successfully. You can now log in.",
				});
			} catch (error) {
				console.error("Reset password security error:", error);
				res.status(500).json({ error: "Reset failed" });
			}
		},
	);

	/**
	 * GET /api/auth/status
	 * Check authentication status
	 */
	router.get("/status", async (req: AuthenticatedRequest, res) => {
		const username = req.username || "";
		const dbUser = username ? authService.getUserByUsername(username) : null;
		const profile = username ? authService.getUserProfile(username) : null;
		const brevoApiKey =
			(identity || database)?.getSetting("brevo_api_key") ||
			config?.brevoApiKey;
		const brevoSenderEmail =
			(identity || database)?.getSetting("brevo_sender_email") ||
			config?.brevoSenderEmail;
		const brevoConfigured = !!(brevoApiKey && brevoSenderEmail);

		res.json({
			authenticated: req.role !== UserRole.GUEST,
			username: username,
			isRootAdmin: username ? authService.isRootAdmin(username) : false,
			artistId: dbUser ? dbUser.artist_id : req.artistId || null,
			userId: dbUser ? dbUser.id : req.userId || null,
			role: dbUser ? dbUser.role : req.role || null,
			isActive: dbUser ? dbUser.is_active === 1 : req.isActive !== false,
			alias: profile?.alias || null,
			avatar:
				profile?.avatar ||
				(username ? authService.getZenAvatar(username) : null),
			email: profile?.email || null,
			firstRun: authService.isFirstRun(),
			mustChangePassword: username
				? await authService.isDefaultPassword(username)
				: false,
			brevoConfigured,
			zenAuthMode: dbUser?.zen_auth_mode || null,
		});
	});

	/**
	 * PATCH /api/auth/profile
	 * Update alias and/or avatar for the authenticated user.
	 */
	router.patch(
		"/profile",
		authMiddleware.requireUser,
		async (req: AuthenticatedRequest, res) => {
			try {
				const { alias, avatar, email } = req.body;
				if (
					alias === undefined &&
					avatar === undefined &&
					email === undefined
				) {
					return res
						.status(400)
						.json({ error: "alias, avatar or email required" });
				}

				if (email !== undefined && email !== null) {
					const emailValidation = validateEmail(email);
					if (!emailValidation.valid) {
						return res.status(400).json({ error: emailValidation.error });
					}
				}
				if (email !== undefined) {
					authService.setEmail(req.username!, email || null);
				}

				authService.updateUserProfile(req.username!, { alias, avatar });
				res.json({ success: true });
			} catch (err: any) {
				if (String(err?.message).includes("UNIQUE")) {
					return res.status(409).json({ error: "Email already in use" });
				}
				console.error("Profile update error:", err);
				res.status(500).json({ error: "Failed to update profile" });
			}
		},
	);

	return router;
}

