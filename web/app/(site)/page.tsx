// The landing page. What its first screen says about the recovery replay and
// the published proof is worked out here, when the site is built, from the
// same sources the judge page reads; only the few fields of `Home` reach the
// browser, not the recordings or the list.
import { Landing } from "../../components/landing/landing.tsx";
import { chain } from "../../lib/config.ts";
import { featured, homeOf } from "../../lib/judge.ts";
import { DEPLOYMENT, PUBLISHED } from "../../lib/proof-read.ts";
import { loadTrace, shelfOf } from "../../lib/recovery.ts";
import testnetRecording from "../../lib/recovery-testnet.json";
import fixtureRecording from "../../lib/recovery-trace.json";

const HOME = homeOf(
  PUBLISHED.ok ? featured(PUBLISHED.proofs, { network: chain.networkPassphrase, contracts: DEPLOYMENT?.contracts ?? [] }) : { order: null, ledger: null, simulated: null },
  shelfOf({ recorded: loadTrace(testnetRecording), fixture: loadTrace(fixtureRecording) }).replays,
);

export default function Page() {
  return <Landing home={HOME} />;
}
