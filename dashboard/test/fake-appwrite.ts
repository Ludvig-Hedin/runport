import { type AppwriteApi, AppwriteHttpError } from "../lib/ops/appwrite-rest";

// An in-memory stand-in for one Appwrite project's "main" tables, enough for
// the worker's row helpers: list (with equal and limit), get, create (409 when
// taken), update, upsert and delete.

type Rec = Record<string, unknown> & { $id: string };

export function fakeAppwrite(project = "fake") {
  const tables = new Map<string, Map<string, Rec>>();
  const table = (id: string) => tables.get(id) ?? tables.set(id, new Map()).get(id)!;
  const parse = (path: string) => {
    const m = /^\/tablesdb\/main\/tables\/([^/]+)\/rows(?:\/([^?]+))?(?:\?(.*))?$/.exec(path);
    if (!m) throw new Error(`fake appwrite: unknown path ${path}`);
    return { table: table(m[1]!), id: m[2] ? decodeURIComponent(m[2]) : null, qs: m[3] ?? "" };
  };
  const api: AppwriteApi = {
    project,
    async get<T>(path: string): Promise<T> {
      const { table: t, id, qs } = parse(path);
      if (id) {
        const r = t.get(id);
        if (!r) throw new AppwriteHttpError(404, "row_not_found", path);
        return { ...r } as T;
      }
      const queries = new URLSearchParams(qs).getAll("queries[]").map((q) => JSON.parse(q) as { method: string; attribute?: string; values?: unknown[] });
      if (queries.some((q) => q.method === "cursorAfter")) return { rows: [] } as T;
      let out = [...t.values()];
      for (const q of queries) if (q.method === "equal") out = out.filter((r) => q.values!.includes(r[q.attribute!]));
      const limit = queries.find((q) => q.method === "limit")?.values?.[0] as number | undefined;
      return { rows: out.slice(0, limit ?? 100).map((r) => ({ ...r })) } as T;
    },
    async send<T>(method: string, path: string, body?: unknown): Promise<T> {
      const { table: t, id } = parse(path);
      const b = (body ?? {}) as { rowId?: string; data?: Record<string, unknown> };
      if (method === "POST") {
        if (t.has(b.rowId!)) throw new AppwriteHttpError(409, "row_already_exists", path);
        t.set(b.rowId!, { ...b.data, $id: b.rowId! });
      } else if (method === "PATCH") {
        const r = t.get(id!);
        if (!r) throw new AppwriteHttpError(404, "row_not_found", path);
        t.set(id!, { ...r, ...b.data });
      } else if (method === "PUT") {
        t.set(id!, { ...b.data, $id: id! });
      } else if (method === "DELETE") {
        if (!t.delete(id!)) throw new AppwriteHttpError(404, "row_not_found", path);
      }
      return null as T;
    },
  };
  return { api, table, rows: (id: string) => [...table(id).values()] };
}
