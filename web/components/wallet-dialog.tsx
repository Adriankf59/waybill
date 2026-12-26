"use client";
// The wallet picker: the demo wallet at once and on top, browser extensions
// below it as soon as Stellar Wallets Kit has found them.
import { useCallback, useEffect, useRef, useState } from "react";

import { useAsk } from "../hooks/ask.ts";
import { useT } from "../hooks/language.tsx";
import { connectWallet, DEMO_ID, installedWallets, pickerOptions, type Approval, type Role, type Wallet } from "../lib/wallet.ts";
import { Dialog, DialogHead } from "./ui.tsx";

interface Found {
  id: string;
  name: string;
}

/**
 * `pick(hint)` opens the dialog and connects the wallet chosen: null if the
 * dialog was dismissed; rejects if the wallet could not be reached.
 * `onChosen` runs once a wallet is chosen, before it is connected.
 */
export function useWalletPicker(role: Role, approve?: Approval) {
  const t = useT();
  const { open, ask, answer } = useAsk<{ hint: string }>();
  const [found, setFound] = useState<Found[]>([]);
  const foundRef = useRef<Found[]>([]);

  // A site that opened this page in a window of its own can send that window somewhere else later: to a look-alike, long after
  // the visitor has checked the address. Browsers grant that to a window's opener, so a page that asks for signatures lets go of
  // it. The wallets that open a window from here answer to this page, and are not touched by it.
  useEffect(() => {
    window.opener = null;
  }, []);

  const pick = useCallback(
    async (hint: string, onChosen?: () => void): Promise<Wallet | null> => {
      void installedWallets().then((wallets) => {
        foundRef.current = wallets;
        setFound(wallets);
      });
      const id = await ask({ hint });
      if (id === "") return null;
      onChosen?.();
      const name = id === DEMO_ID ? t("wallet.demo") : (foundRef.current.find((item) => item.id === id)?.name ?? id);
      return connectWallet({ id, name }, role, approve);
    },
    [ask, t, role, approve],
  );

  const dialog = (
    <Dialog open={open !== null} onClose={() => answer("")} labelledBy="wallet-title" className="picker">
      <form method="dialog" onSubmit={(event) => event.preventDefault()}>
        <DialogHead id="wallet-title" title={t("wallet.title")} onClose={() => answer("")} />
        <p>{open?.hint}</p>
        <div className="options">
          {pickerOptions(found, { name: t("wallet.demo"), sub: t("wallet.demoSub") }).map((option) => (
            <button key={option.id} type="button" onClick={() => answer(option.id)}>
              <i>{option.badge}</i>
              <span>{option.name}</span>
              {option.sub ? <small>{option.sub}</small> : null}
            </button>
          ))}
        </div>
        <p className="dialog__note">{t("wallet.demoNote")}</p>
      </form>
    </Dialog>
  );

  return { pick, dialog, open: open !== null };
}
