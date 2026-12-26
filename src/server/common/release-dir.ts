import path from "path";
import { BadRequestError } from "./errors.js";

/** A release slug names one folder under musicDir/releases, so it must be a single path segment. */
export function isSafeSlug(slug: unknown): slug is string {
    return typeof slug === "string" && slug.trim() !== "" && slug !== "." && slug !== ".." && !/[/\\\0]/.test(slug);
}

/** Folder of a release on disk. Throws on unsafe slugs, including ones stored before slugs were validated. */
export function resolveReleaseDir(musicDir: string, slug: string): string {
    if (!isSafeSlug(slug)) throw new BadRequestError("Invalid release slug");
    return path.join(musicDir, "releases", slug);
}
