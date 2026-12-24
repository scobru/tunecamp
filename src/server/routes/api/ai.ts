import { Router, json } from "express";
import type { ServiceContainer } from "../../core/container.js";
import type { AuthenticatedRequest } from "../../middleware/auth.js";
import type { AssistantCaller } from "../../modules/ai/assistant.service.js";
import { UserRole } from "../../common/visibility.js";
import { invalidateListCacheOnMutation } from "../../common/list-cache.js";
import { rateLimit } from "../../middleware/rateLimit.js";

function toCaller(req: AuthenticatedRequest): AssistantCaller {
    return {
        userId: req.userId ?? 0,
        username: req.username,
        artistId: req.artistId,
        role: req.role,
        // Only actual admins count for admin-level access; super_user (Curator)
        // is a publishing role, not an admin — do not treat it as isAdmin.
        isAdmin: Boolean(
            req.isAdmin ||
            req.isRootAdmin ||
            req.role === UserRole.ROOT_ADMIN ||
            req.role === UserRole.ADMIN
        ),
        isRootAdmin: Boolean(req.isRootAdmin || req.role === UserRole.ROOT_ADMIN),
        isSuperUser: Boolean(req.isSuperUser || req.role === UserRole.SUPER_USER),
        context: req.context
    };
}

export function createAiRoutes(container: ServiceContainer): Router {
    const router = Router();
    router.use(json());

    router.get("/status", (req: AuthenticatedRequest, res) => {
        const assistant = container.assistantService;
        const openRouter = container.openRouterService;
        const caller = toCaller(req);
        if (!assistant || !caller.userId || !assistant.canUseAssistant(caller)) {
            return res.status(403).json({ error: "Access denied" });
        }
        return res.json({
            configured: Boolean(openRouter?.isEnabled()),
            model: openRouter?.getModel() || "openrouter/free"
        });
    });

    // Dedicated rate limiter for AI chat: 30 req/min per IP
    router.post(
        "/chat",
        rateLimit({ windowMs: 60_000, max: 30, message: "Too many AI chat requests, please slow down." }),
        async (req: AuthenticatedRequest, res) => {
            const assistant = container.assistantService;
            if (!assistant) {
                return res.status(503).json({ error: "Assistant service unavailable" });
            }
            const caller = toCaller(req);
            if (!caller.userId || !assistant.canUseAssistant(caller)) {
                return res.status(403).json({ error: "Access denied: AI Assistant requires curator, publisher, or admin permissions" });
            }
            const { messages, context } = req.body ?? {};
            if (!Array.isArray(messages) || messages.length === 0) {
                return res.status(400).json({ error: "messages array is required" });
            }
            // Cap messages to prevent unbounded text expansion; the newest ones carry the request
            const cappedMessages = messages.slice(-8).map((m: any) => ({
                role: m.role,
                content: m.content?.slice(0, 2000) || ""
            }));
            try {
                const result = await assistant.chat(cappedMessages, caller, context);
                return res.json(result);
            } catch (err: any) {
                const status = typeof err?.status === "number" ? err.status : (err?.toolUseUnsupported ? 400 : 502);
                return res.status(status).json({
                    error: err?.message || "AI assistant request failed",
                    toolUseUnsupported: Boolean(err?.toolUseUnsupported)
                });
            }
        }
    );

    // Dedicated rate limiter for AI apply: 10 req/min per IP
    router.post(
        "/apply",
        invalidateListCacheOnMutation,
        rateLimit({ windowMs: 60_000, max: 10, message: "Too many AI apply requests, please slow down." }),
        async (req: AuthenticatedRequest, res) => {
            const assistant = container.assistantService;
            if (!assistant) {
                return res.status(503).json({ error: "Assistant service unavailable" });
            }
            const caller = toCaller(req);
            if (!caller.userId || !assistant.canUseAssistant(caller)) {
                return res.status(403).json({ error: "Access denied: AI Assistant requires curator, publisher, or admin permissions" });
            }
            const { proposalId, actionIds } = req.body ?? {};
            if (typeof proposalId !== "string" || !proposalId.trim()) {
                return res.status(400).json({ error: "proposalId string is required" });
            }
            if (actionIds !== undefined && !Array.isArray(actionIds)) {
                return res.status(400).json({ error: "actionIds must be an array of strings" });
            }
            try {
                const result = await assistant.applyProposal(
                    proposalId.trim(),
                    actionIds?.map(String),
                    caller
                );
                return res.json(result);
            } catch (err: any) {
                const status = typeof err?.status === "number" ? err.status : 500;
                return res.status(status).json({ error: err?.message || "Failed to apply proposal" });
            }
        }
    );

    return router;
}