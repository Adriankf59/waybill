"use client";
// The wallet picker: the demo wallet at once, browser extensions as soon as
// Stellar Wallets Kit has found them.
import { useCallback, useRef, useState } from "react";

import { useAsk } from "../hooks/ask.ts";
import { useT } from "../hooks/language.tsx";
import { connectWallet, DEMO_ID, installedWallets, type Approval, type Role, type Wallet } from "../lib/wallet.ts";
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
    <Dialog open={open !== null} onClose={() => answer("")} labelledBy="wallet-title">
      <form method="dialog" onSubmit={(event) => event.preventDefault()}>
        <DialogHead id="wallet-title" title={t("wallet.title")} onClose={() => answer("")} />
        <p>{open?.hint}</p>
        <div className="options">
          {[...found.map((wallet) => ({ ...wallet, badge: wallet.name.slice(0, 1).toUpperCase(), sub: "" })),
            { id: DEMO_ID, name: t("wallet.demo"), badge: "T", sub: t("wallet.demoSub") }].map((option) => (
            <button key={option.id} type="button" onClick={() => answer(option.id)}>
              <i>{option.badge}</i>
              <span>{option.name}</span>
              <small>{option.sub}</small>
            </button>
          ))}
        </div>
        <p className="dialog__note">{t("wallet.demoNote")}</p>
      </form>
    </Dialog>
  );

  return { pick, dialog, open: open !== null };
}
