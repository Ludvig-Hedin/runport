// Sets an Appwrite project's sign-in methods and proves they hold.
//
// Appwrite 2.6.1 rewrites the project's whole set of sign-in settings on
// each change, so changes sent at the same time can undo each other. They go
// one at a time, then the project is read back; any method that does not
// have the wanted value is set again, and after a few rounds it fails loudly.

export type ConsoleCall = <T>(method: string, path: string, body?: unknown) => Promise<T>;
type Project = { authMethods?: { $id: string; enabled: boolean }[] };

export async function setAuthMethods(call: ConsoleCall, project: string, wanted: Record<string, boolean>, rounds = 3): Promise<void> {
  let todo = Object.entries(wanted);
  for (let round = 0; round < rounds && todo.length; round++) {
    for (const [method, on] of todo) await call("PATCH", `/projects/${project}/auth/${method}`, { enabled: on });
    const now = new Map(((await call<Project>("GET", `/projects/${project}`)).authMethods ?? []).map((m) => [m.$id, m.enabled]));
    todo = todo.filter(([method, on]) => now.get(method) !== on);
  }
  if (todo.length) throw new Error(`Appwrite did not keep these sign-in settings on ${project}: ${todo.map(([m, on]) => `${m}=${on ? "on" : "off"}`).join(", ")}. Nothing else was changed.`);
}
