// Checking a webhook, as a shop's server does with the SDK.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { signedByWaybill as signedInGuide } from "../../../examples/integration/4-verify-signature.ts";
import { signatureHeader } from "../../reconciler/src/webhook.ts";
import type { PaidEvent } from "../src/index.ts";
import { signedByWaybill, signWebhook, verifyWebhook, WEBHOOK_TOLERANCE_SECONDS, type SignatureHeader } from "../src/server.ts";

const SECRET = "a shop's signing secret";
/** Unix seconds, as the header says them; the check takes a clock in milliseconds. */
const NOW = 1_798_000_000;
const at = (seconds: number) => ({ now: seconds * 1000 });

/** The demo shop's first order, as its webhook said it. */
const PAID: PaidEvent = {
  id: "0027316219635859456-0000000003",
  type: "invoice.paid",
  vault: "CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5",
  invoice: "1",
  asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  amount: "20000000",
  net: "19900000",
  fee: "100000",
  payout: "GAAX44XLGXNSTZQYT5EOGQD65ZVUV233JZUET4DRDJ5I3A5VSZA536SP",
  ledger: 6360053,
  tx: "2142fdc2c621fb007a1c1c1a03d3e9c84a9545885df2f0c2b96c44a756c294ee",
  paidAt: "2026-12-21T03:32:01Z",
};
const BODY = JSON.stringify(PAID);
const HEADER = signWebhook(SECRET, NOW, BODY);

test("a webhook with a good signature is the event in it", () => {
  assert.deepEqual(verifyWebhook(HEADER, BODY, SECRET, at(NOW)), PAID);
  // Without a clock of its own it goes by this machine's.
  assert.deepEqual(verifyWebhook(signWebhook(SECRET, Math.floor(Date.now() / 1000), BODY), BODY, SECRET), PAID);
  assert.equal(verifyWebhook(HEADER, BODY, SECRET, { now: 0 }), null);
});

test("the signature is a plain HMAC-SHA256 that any other tool makes too", () => {
  // printf '%s' "1798000000.$BODY" | openssl dgst -sha256 -hmac "a shop's signing secret"
  assert.equal(HEADER, "t=1798000000,v1=7528e9fa8077d2897b0e40e9b3339cc1e35711afd7363249285a4c62c7c3e393");
  // It is the one the service sends: the reconciler has no signature of its own.
  assert.equal(signatureHeader, signWebhook);
});

test("a signature that is not over this body, with this secret, gives nothing", () => {
  const mac = HEADER.slice(-64);
  const cases: [string, SignatureHeader, string, string][] = [
    ["a changed amount", HEADER, BODY.replace("20000000", "10000000"), SECRET],
    ["one space more", HEADER, `${BODY} `, SECRET],
    ["JSON that was parsed and written again", HEADER, JSON.stringify(PAID, null, 2), SECRET],
    ["another shop's secret", HEADER, BODY, "another secret"],
    ["no header", undefined, BODY, SECRET],
    ["no header, asked the fetch way", null, BODY, SECRET],
    ["an empty header", "", BODY, SECRET],
    ["two headers", [HEADER, HEADER], BODY, SECRET],
    ["another scheme", HEADER.replace("v1=", "v2="), BODY, SECRET],
    ["capitals", `t=${NOW},v1=${mac.toUpperCase()}`, BODY, SECRET],
    ["cut short", HEADER.slice(0, -2), BODY, SECRET],
    ["something after it", `${HEADER},v1=${mac}`, BODY, SECRET],
    ["a line after it", `${HEADER}\n`, BODY, SECRET],
    ["the right length, and wrong", `t=${NOW},v1=${"0".repeat(64)}`, BODY, SECRET],
  ];
  for (const [what, header, body, secret] of cases) assert.equal(verifyWebhook(header, body, secret, at(NOW)), null, what);
});

test("an old signature is refused, and so is one from the future", () => {
  const verified = (now: number, toleranceSeconds?: number) => verifyWebhook(HEADER, BODY, SECRET, { ...at(now), toleranceSeconds }) !== null;
  assert.equal(WEBHOOK_TOLERANCE_SECONDS, 300);
  assert.deepEqual([NOW + 300, NOW + 301, NOW - 300, NOW - 301].map((now) => verified(now)), [true, false, true, false]);
  assert.deepEqual([NOW + 10, NOW + 11].map((now) => verified(now, 10)), [true, false], "as short as the shop likes");
  // A setting that did not read as a number must not let everything in.
  assert.equal(verified(NOW + 1_000_000, Number("five minutes")), false);
  assert.equal(verified(Number("now")), false);
});

test("a body sent again is the same event, until it is too old, and its time cannot be moved", () => {
  // Someone who saw the request sends it as it was. For five minutes it cannot be told from a repeat of Waybill's own,
  // and both are the same event: the id is what a shop ships once by.
  const first = verifyWebhook(HEADER, BODY, SECRET, at(NOW));
  const again = verifyWebhook(HEADER, BODY, SECRET, at(NOW + 60));
  assert.equal(again?.id, first?.id);
  // A try of Waybill's a minute later has a time and a signature of its own, over the same body.
  assert.deepEqual(verifyWebhook(signWebhook(SECRET, NOW + 60, BODY), BODY, SECRET, at(NOW + 60)), first);
  // An hour later it is worth nothing, also with the old signature under a new time.
  const hour = NOW + 3600;
  assert.equal(verifyWebhook(HEADER, BODY, SECRET, at(hour)), null);
  assert.equal(verifyWebhook(HEADER.replace(String(NOW), String(hour)), BODY, SECRET, at(hour)), null);
});

test("signed is not enough: what is not a whole paid event gives nothing", () => {
  const signed = (body: string) => verifyWebhook(signWebhook(SECRET, NOW, body), body, SECRET, at(NOW));
  const { fee: _fee, ...withoutFee } = PAID;
  const bent = [
    withoutFee,
    { ...PAID, type: "invoice.refunded" },
    { ...PAID, amount: "1e9" },
    { ...PAID, vault: "C123" },
    { ...PAID, tx: "--><script>" },
    { ...PAID, ledger: -1 },
    { ...PAID, paidAt: "yesterday" },
    [PAID],
    null,
  ];
  for (const one of bent) assert.equal(signed(JSON.stringify(one)), null, JSON.stringify(one));
  for (const text of ["", "{", "not json", '"invoice.paid"']) {
    assert.equal(signed(text), null, text);
    // Whoever wants to tell the two apart can: the signature was good.
    assert.equal(signedByWaybill(signWebhook(SECRET, NOW, text), text, SECRET, at(NOW)), true);
  }
  // A field Waybill does not send does not ride into what the shop keeps.
  assert.deepEqual(signed(JSON.stringify({ ...PAID, download: "https://files.example/x" })), PAID);
});

test("a server started without its secret believes nobody", () => {
  // Signed with the empty secret, which everyone knows.
  assert.equal(verifyWebhook(signWebhook("", NOW, BODY), BODY, "", at(NOW)), null);
  // JavaScript hands over whatever the environment holds. That is a refusal, and no crash.
  const missing = undefined as unknown as string;
  assert.equal(verifyWebhook(HEADER, BODY, missing, at(NOW)), null);
  assert.equal(verifyWebhook(HEADER, missing, SECRET, at(NOW)), null);
  assert.equal(verifyWebhook(7 as unknown as string, BODY, SECRET, at(NOW)), null);
});

test("the few lines the guide shows and the SDK's check agree", () => {
  const headers = [HEADER, undefined, "", HEADER.toUpperCase(), `${HEADER} `, `t=${NOW},v1=${"0".repeat(64)}`, signWebhook("other", NOW, BODY), signWebhook("", NOW, BODY)];
  // A server started without its secret has an empty one, under which anybody can sign, or none at all.
  const missing = undefined as unknown as string;
  let good = 0;
  for (const secret of [SECRET, "", missing]) {
    for (const header of headers) {
      for (const now of [NOW - 301, NOW - 300, NOW, NOW + 0.4, NOW + 300, NOW + 300.5, Number("now")]) {
        for (const body of [BODY, `${BODY} `]) {
          const verdict = signedByWaybill(header, body, secret, at(now));
          assert.equal(verdict, signedInGuide(header, body, secret, now), `${header} ${now} ${JSON.stringify(secret)}`);
          good += Number(verdict);
        }
      }
    }
  }
  assert.equal(good, 4);
});

test("what the web app bundles reaches no Node module, so the check stays out of it", () => {
  const seen = new Set<string>();
  const follow = (file: URL) => {
    if (seen.has(file.href)) return;
    seen.add(file.href);
    for (const [, from] of readFileSync(file, "utf8").matchAll(/ from "([^"]+)";/g)) {
      assert.ok(!(from as string).startsWith("node:"), `${file.pathname} imports ${from}`);
      if ((from as string).startsWith(".")) follow(new URL(from as string, file));
    }
  };
  follow(new URL("../src/index.ts", import.meta.url));
  const names = [...seen].map((href) => href.slice(href.lastIndexOf("/") + 1));
  assert.ok(names.includes("paid.ts") && names.includes("vault.ts"), names.join(" "));
  assert.ok(!names.includes("server.ts"));
});
