"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";

/** Long enough to read, so a quick retry never looks like nothing happened. */
const MIN_TRYING_MS = 600;

/**
 * A block that could not load, with Try again. It reloads the page's data
 * without a full reload; if the block is still failing afterwards, it says
 * it tried just now.
 */
export function BlockError({ what }: { what: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [since, setSince] = useState<number | null>(null);
  const [tried, setTried] = useState(false);

  useEffect(() => {
    if (since === null || pending) return;
    const left = Math.max(0, MIN_TRYING_MS - (Date.now() - since));
    const t = setTimeout(() => {
      setSince(null);
      setTried(true);
    }, left);
    return () => clearTimeout(t);
  }, [since, pending]);

  const trying = since !== null;
  return (
    <div className="db-block-error" role="alert">
      <p>{tried && !trying ? `Still can’t load ${what}. Tried just now.` : `Couldn’t load ${what}.`}</p>
      <button
        type="button"
        className="db-btn db-btn-sm db-btn-secondary"
        disabled={trying}
        onClick={() => {
          setSince(Date.now());
          start(() => router.refresh());
        }}
      >
        {trying ? "Trying…" : "Try again"}
      </button>
    </div>
  );
}
