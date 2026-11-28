"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import type { AppRow } from "@/lib/server/overview";
import type { AppStatus } from "@/lib/server/status";
import { ask, follow } from "./requests";
import { ago, exactTime, money } from "./format";
import { type Held, withHeld } from "./held";
import { Toast, useToast } from "./toast";

const STATUS: Record<AppStatus, { label: string; tone: string; hint?: string }> = {
  live: { label: "Live", tone: "yes" },
  sleeping: { label: "Sleeping", tone: "idle", hint: "Wakes on the next visit" },
  down: { label: "Down", tone: "no", hint: "The last start failed" },
  deploying: { label: "Deploying", tone: "maybe", hint: "Pause works once it’s up" },
  paused: { label: "Paused", tone: "idle", hint: "Visitors can’t reach it" },
  unknown: { label: "Unknown", tone: "idle" },
  unverified: { label: "Needs a check", tone: "maybe" },
};

type Busy = { slug: string; action: "pause" | "resume" } | null;

/** How long a result is held at most, while the page keeps asking for fresh status. */
const HOLD_MS = 60_000;

export function AppListClient({ initialRows, now }: { initialRows: AppRow[]; now: number }) {
  const router = useRouter();
  const [held, setHeld] = useState<Record<string, Held>>({});
  const [busy, setBusy] = useState<Busy>(null);
  const [rowError, setRowError] = useState<{ slug: string; message: string } | null>(null);
  const toast = useToast();
  const polls = useRef(0);

  const { rows, stillHeld } = withHeld(initialRows, held, Date.now());
  const holding = Object.keys(stillHeld).length;

  // Drop what the server has caught up with.
  useEffect(() => {
    if (Object.keys(held).length !== holding) setHeld(stillHeld);
  }, [held, holding, stillHeld]);

  // While a result is held, ask for fresh status every 3 seconds.
  useEffect(() => {
    if (!holding) return;
    const t = setTimeout(() => router.refresh(), 3000);
    return () => clearTimeout(t);
  }, [holding, initialRows, router]);

  // While an app is deploying, check again every 8 seconds for up to 3 minutes.
  const deployingCount = rows.filter((r) => r.status === "deploying").length;
  useEffect(() => {
    if (!deployingCount || polls.current > 22) return;
    const t = setTimeout(() => {
      polls.current += 1;
      router.refresh();
    }, 8000);
    return () => clearTimeout(t);
  }, [deployingCount, rows, router]);

  async function act(row: AppRow, action: "pause" | "resume") {
    setBusy({ slug: row.slug, action });
    setRowError(null);
    try {
      const result = await follow(await ask(row.slug, action));
      const stillStarting = result.state === "starting";
      const status: AppStatus = action === "pause" ? "paused" : stillStarting ? "deploying" : "live";
      setHeld((h) => ({ ...h, [row.slug]: { status, resultAtMs: result.updatedAtMs, untilMs: Date.now() + HOLD_MS } }));
      polls.current = 0;
      router.refresh();
      toast.show(
        action === "pause" ? `${row.name} is paused.` : stillStarting ? `${row.name} is still starting. This page updates when it’s up.` : `${row.name} is running again.`,
        stillStarting ? 5000 : undefined,
      );
    } catch (error) {
      setRowError({ slug: row.slug, message: `Couldn’t ${action} ${row.name}. ${(error as Error).message}` });
    } finally {
      setBusy(null);
    }
  }

  if (rows.length === 0) {
    return (
      <div className="db-empty">
        <p className="db-empty-title">No apps online yet</p>
        <p className="db-empty-text">Ask your agent to create an app with Runport and put it online. It shows up here.</p>
      </div>
    );
  }

  return (
    <>
      <h2 className="db-sr-only">Apps</h2>
      <ul className="db-apps">
        {rows.map((row) => {
          const status = STATUS[row.status];
          const mine = busy?.slug === row.slug;
          const error = rowError?.slug === row.slug ? rowError.message : null;
          const host = row.url ? new URL(row.url).host : null;
          const hint = row.problem ?? status.hint ?? null;
          const hintId = `hint-${row.slug}`;
          return (
            <li key={row.slug} className="db-app">
              <div className="db-app-head">
                <div className="db-app-title">
                  <h3 className="db-app-name">{row.name}</h3>
                  {row.url && host ? (
                    <a className="db-app-url" href={row.url} target="_blank" rel="noreferrer" title={host}>
                      {host}
                    </a>
                  ) : (
                    <span className="db-app-url db-muted">No address</span>
                  )}
                </div>
                <div className="db-app-status">
                  <span className={`db-pill db-pill-${status.tone}`}>{status.label}</span>
                  {/* Always present, so the row keeps its height when the state changes. */}
                  <span className="db-app-hint" id={hintId}>
                    {hint}
                  </span>
                </div>
              </div>

              <dl className="db-app-stats">
                <div>
                  <dt>Visitors, 7 days</dt>
                  <dd>
                    {row.visitors.state === "ok" ? (
                      row.visitors.visitors.toLocaleString("en-GB")
                    ) : row.visitors.state === "not-set-up" ? (
                      <span className="db-muted">Not set up</span>
                    ) : (
                      <span className="db-muted db-small">Couldn’t load</span>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Cost this period</dt>
                  <dd>{row.costUsd === null ? <span className="db-muted db-small">Couldn’t load</span> : `≈ ${money(row.costUsd)}`}</dd>
                </div>
                <div>
                  <dt>Last deploy</dt>
                  <dd title={row.lastDeployAt ? exactTime(row.lastDeployAt) : undefined}>
                    {row.lastDeployAt ? ago(row.lastDeployAt, now) : <span className="db-muted">Never</span>}
                  </dd>
                </div>
                <div>
                  <dt>Code</dt>
                  <dd>
                    {row.git ? (
                      <a href={row.git.url} target="_blank" rel="noreferrer" className="db-link">
                        {row.git.host === "runport" ? "Runport Git" : row.git.host === "github" ? "GitHub" : "Repo"}
                      </a>
                    ) : (
                      <span className="db-muted">No repo</span>
                    )}
                  </dd>
                </div>
              </dl>

              {error ? (
                <p className="db-row-error" role="alert">
                  {error}
                </p>
              ) : null}

              <div className="db-app-actions">
                {row.url ? (
                  // While paused, Open stays but steps back: the app is not reachable.
                  <a
                    className={`db-btn db-btn-sm ${row.status === "paused" ? "db-btn-secondary" : "db-btn-primary"}`}
                    href={row.url}
                    target="_blank"
                    rel="noreferrer"
                    aria-describedby={row.status === "paused" ? `paused-${row.slug}` : undefined}
                  >
                    Open
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M7 17 17 7M9 7h8v8" />
                    </svg>
                  </a>
                ) : null}
                {row.url && row.status === "paused" ? (
                  <span id={`paused-${row.slug}`} className="db-app-open-note">
                    Paused
                  </span>
                ) : null}
                {row.problem ? null : row.status === "paused" ? (
                  <button type="button" className="db-btn db-btn-sm db-btn-secondary db-btn-act" disabled={!!busy} aria-busy={mine || undefined} onClick={() => act(row, "resume")}>
                    {mine ? <span className="db-spinner" aria-hidden="true" /> : null}
                    {mine ? "Resuming…" : "Resume"}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="db-btn db-btn-sm db-btn-secondary db-btn-act"
                    disabled={!!busy || row.status === "deploying"}
                    aria-busy={mine || undefined}
                    aria-describedby={row.status === "deploying" ? hintId : undefined}
                    onClick={() => act(row, "pause")}
                  >
                    {mine ? <span className="db-spinner" aria-hidden="true" /> : null}
                    {mine ? "Pausing…" : "Pause"}
                  </button>
                )}
                {/* Delete is not part of this release. On a phone it keeps its own line in every state. */}
                <span className="db-app-delete">
                  <button type="button" className="db-btn db-btn-sm db-btn-ghost-danger" disabled aria-describedby={`soon-${row.slug}`}>
                    Delete
                  </button>
                  <span id={`soon-${row.slug}`} className="db-app-soon">
                    Delete is coming soon
                  </span>
                </span>
              </div>
            </li>
          );
        })}
      </ul>
      <Toast state={toast} />
    </>
  );
}
