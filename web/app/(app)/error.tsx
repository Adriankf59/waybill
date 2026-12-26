"use client";
// What an app screen shows in place of itself when drawing it fails. The
// screens show whatever a link, a vault or the ledger says, so there has to be
// a way out for the case that nobody thought of: without this page the visitor
// gets an empty window, and so does whoever reloads it.
import { useT } from "../../hooks/language.tsx";
import { AppHeader, Message } from "../../components/ui.tsx";
import { reason } from "../../lib/ui.ts";

export default function AppError({ error, retry }: { error: unknown; retry: () => void }) {
  const t = useT();
  return (
    <>
      <AppHeader />
      <main className="shop">
        <header className="shop__head">
          <h1>{t("error.title")}</h1>
          <p>{t("error.lede")}</p>
        </header>
        <Message kind="bad" title={t("error.why", { reason: reason(error) })} />
        <div className="invoice__row">
          {/* A plain link: the page is loaded anew, and this error is left behind also when it came from the dashboard itself. */}
          <a className="btn btn--blue" href="/dashboard/?new">
            <span>{t("error.clean")}</span>
          </a>
          <button type="button" className="btn btn--ghost" onClick={retry}>
            <span>{t("common.retry")}</span>
          </button>
        </div>
      </main>
    </>
  );
}
