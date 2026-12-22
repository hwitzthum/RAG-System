/** Placeholder origin used only to resolve relative paths; never requested. */
const BASE = "http://redirect.invalid";

/**
 * Returns `target` when it is a path on this app's own origin, otherwise
 * `fallback`. Use it for any redirect target that comes from the URL.
 *
 * Checking for a leading "/" and rejecting "//" is not enough: browsers read
 * "\" as "/" and strip tabs and newlines, so "/\evil.com" navigates to another
 * host. Resolving with the same URL parser the browser uses covers all of these.
 */
export function safeRedirectPath(
  target: string | null | undefined,
  fallback = "/",
): string {
  if (!target?.startsWith("/")) return fallback;

  let url: URL;
  try {
    url = new URL(target, BASE);
  } catch {
    return fallback;
  }

  // "/.//evil.com" stays on this origin but normalises to the path
  // "//evil.com", which would be another host again when used as a target.
  if (url.origin !== BASE || url.pathname.startsWith("//")) return fallback;

  return url.pathname + url.search + url.hash;
}
