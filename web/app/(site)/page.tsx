// The landing page. What it takes from the repository's records is worked out
// here, when the site is built: which published proof its second check opens.
// Only that address reaches the browser, not the list. The demo video is
// linked from the judge page, and the first screen keeps its two buttons.
import { Landing } from "../../components/landing/landing.tsx";
import { chain } from "../../lib/config.ts";
import type { Home } from "../../lib/home.ts";
import { featured, PATHS, proofPath } from "../../lib/judge.ts";
import { DEPLOYMENT, PUBLISHED } from "../../lib/proof-read.ts";

const shipped = PUBLISHED.ok ? featured(PUBLISHED.proofs, { network: chain.networkPassphrase, contracts: DEPLOYMENT?.contracts ?? [] }).order : null;
const HOME: Home = { proof: shipped === null ? PATHS.proofs : proofPath(shipped), video: null };

export default function Page() {
  return <Landing home={HOME} />;
}
