import { dlopen, FFIType } from "bun:ffi";
import { closeSync, ftruncateSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";

// Only one worker process, by construction.
//
// The worker service has a Railway volume. Railway never runs two
// deployments of a service with a volume at the same time: the old one is
// stopped before the new one starts, and replicas cannot be used with
// volumes (docs.railway.com/reference/volumes, "Caveats"). On top of that,
// the process takes an exclusive lock on a file on that volume at start and
// holds it for its whole life; the operating system releases it when the
// process ends, however it ends. A process that cannot take it exits.

const LOCK_EX = 2;
const LOCK_NB = 4;

function libc() {
  const path = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
  return dlopen(path, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
}

export type ProcessLock = { path: string; previous: string; release(): void };

/** Takes the exclusive lock on `<dir>/worker.lock`, or returns null if another process holds it. */
export function takeProcessLock(dir: string): ProcessLock | null {
  const path = join(dir, "worker.lock");
  const fd = openSync(path, "a");
  const lib = libc();
  if (lib.symbols.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    closeSync(fd);
    lib.close();
    return null;
  }
  // Holding the lock proves the previous holder has ended. Its note is kept
  // for the log, then replaced by this process's own.
  const previous = readFileSync(path, "utf8").trim();
  ftruncateSync(fd, 0);
  writeSync(fd, `${process.env.RAILWAY_DEPLOYMENT_ID ?? "local"} ${new Date().toISOString()}\n`);
  // The fd stays open for the life of the process; that is the lock.
  return {
    path,
    previous,
    release() {
      lib.symbols.flock(fd, 8 /* LOCK_UN */);
      closeSync(fd);
      lib.close();
    },
  };
}
