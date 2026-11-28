/**
 * Turns a human app name into a slug that is valid as a folder name, a GitHub
 * repo name and an Appwrite project id (max 36 chars, a-z 0-9 and hyphens,
 * starting with a letter).
 */
export function toSlug(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36)
    .replace(/-+$/g, "");
  if (RESERVED_SLUGS.has(slug)) throw new Error(`"${slug}" is reserved for the platform itself. Pick another app name.`);
  if (!isValidSlug(slug)) {
    throw new Error(`Cannot make a valid app id from "${name}". Use letters and numbers, starting with a letter.`);
  }
  return slug;
}

/** Ids the platform uses for itself: Appwrite's console project, the mail gateway's system sender and the dashboard's Appwrite project. */
export const RESERVED_SLUGS = new Set(["appwrite", "console", "runport", "sitedock", "system", "admin", "alerts", "analytics", "mail-gateway", "mailpit", "dashboard", "runport-ops"]);

export function isValidSlug(slug: string): boolean {
  return /^[a-z][a-z0-9-]{1,35}$/.test(slug) && !slug.endsWith("-") && !slug.includes("--") && !RESERVED_SLUGS.has(slug);
}

/** Appwrite's own id rule: up to 36 chars of a-z A-Z 0-9 . - _, not starting with a symbol. */
export function assertAppwriteId(id: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,35}$/.test(id)) throw new Error(`"${id}" is not a valid Appwrite project id.`);
  return id;
}
