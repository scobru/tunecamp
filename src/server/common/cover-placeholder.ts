import type { Request, Response } from "express";
import { getPlaceholderSVG } from "../../utils/audioUtils.js";

/** Answers a cover request that has no image: generated artwork, or 404 when the client asked for `?fallback=none`. */
export function sendMissingCover(req: Request, res: Response, title?: string | null) {
    if (req.query.fallback === "none") return res.status(404).end();
    res.setHeader("Content-Type", "image/svg+xml");
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.send(getPlaceholderSVG(title || "No Cover"));
}
