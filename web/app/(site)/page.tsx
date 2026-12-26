// The landing page. What it takes from the repository's records is worked out
// here, when the site is built: which published proof its second check opens,
// and whether there is a demo video. Only those two addresses reach the
// browser, not the list.
import { Landing } from "../../components/landing/landing.tsx";
import { chain } from "../../lib/config.ts";
import type { Home } from "../../lib/home.ts";
import { featured, PATHS, proofPath, VIDEO } from "../../lib/judge.ts";
import { DEPLOYMENT, PUBLISHED } from "../../lib/proof-read.ts";

const shipped = PUBLISHED.ok ? featured(PUBLISHED.proofs, { network: chain.networkPassphrase, contracts: DEPLOYMENT?.contracts ?? [] }).order : null;
const HOME: Home = { proof: shipped === null ? PATHS.proofs : proofPath(shipped), video: VIDEO };

export default function Page() {
  return <Landing home={HOME} />;
}
