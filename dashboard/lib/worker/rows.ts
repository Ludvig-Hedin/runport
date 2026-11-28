import { AppwriteHttpError, type AppwriteApi, listAll } from "../ops/appwrite-rest";

// Small row helpers on a project's "main" database, over plain REST.

export type Row = Record<string, unknown> & { $id: string; $updatedAt?: string };

export function rows(api: AppwriteApi, table: string) {
  const base = `/tablesdb/main/tables/${table}/rows`;
  const enc = encodeURIComponent;
  return {
    list: (queries: string[] = []) =>
      queries.length
        ? api.get<{ rows: Row[] }>(`${base}?${queries.map((q) => `queries[]=${enc(q)}`).join("&")}`).then((r) => r.rows)
        : listAll<Row>(api, base, "rows"),
    async get(id: string): Promise<Row | null> {
      try {
        return await api.get<Row>(`${base}/${enc(id)}`);
      } catch (error) {
        if (error instanceof AppwriteHttpError && error.status === 404) return null;
        throw error;
      }
    },
    /** Creates only if absent: false when the id is taken (atomic in Appwrite). */
    async create(id: string, data: Record<string, unknown>): Promise<boolean> {
      try {
        await api.send("POST", base, { rowId: id, data });
        return true;
      } catch (error) {
        if (error instanceof AppwriteHttpError && error.status === 409) return false;
        throw error;
      }
    },
    update: (id: string, data: Record<string, unknown>) => api.send("PATCH", `${base}/${enc(id)}`, { data }),
    upsert: (id: string, data: Record<string, unknown>) => api.send("PUT", `${base}/${enc(id)}`, { data }),
    async remove(id: string): Promise<void> {
      await api.send("DELETE", `${base}/${enc(id)}`).catch((error) => {
        if (!(error instanceof AppwriteHttpError && error.status === 404)) throw error;
      });
    },
  };
}

export const q = {
  equal: (attribute: string, values: string[]) => JSON.stringify({ method: "equal", attribute, values }),
  limit: (n: number) => JSON.stringify({ method: "limit", values: [n] }),
  asc: (attribute: string) => JSON.stringify({ method: "orderAsc", attribute }),
};
