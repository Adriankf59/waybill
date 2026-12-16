// Minimal Stellar strkey helpers for the landing page's address diagram,
// so that page does not load the whole Stellar SDK: decode a contract
// address (C...) and encode a muxed contract address (W..., CAP-84 / SEP-23).
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const VERSION_CONTRACT = 2 << 3; // "C"
const VERSION_MUXED_CONTRACT = 22 << 3; // "W"

function crc16(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET.charAt((value >>> (bits - 5)) & 31);
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET.charAt((value << (5 - bits)) & 31);
  return out;
}

function base32Decode(text: string): Uint8Array {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of text) {
    const index = ALPHABET.indexOf(char);
    if (index < 0) throw new Error("Not a base32 character: " + char);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

/** Returns the 32-byte contract ID of a C... address, or throws. */
export function decodeContract(address: string): Uint8Array {
  const raw = base32Decode(address.trim().toUpperCase());
  if (raw.length !== 35 || raw[0] !== VERSION_CONTRACT) {
    throw new Error("Not a contract address");
  }
  const body = raw.subarray(0, 33);
  const expected = crc16(body);
  if (raw[33] !== (expected & 255) || raw[34] !== expected >> 8) {
    throw new Error("Checksum does not match");
  }
  return raw.subarray(1, 33);
}

/** Builds the W... address for a contract ID and a 64-bit invoice number. */
export function encodeMuxedContract(contractId: Uint8Array, id: bigint | number): string {
  const mux = BigInt.asUintN(64, BigInt(id));
  const body = new Uint8Array(41);
  body[0] = VERSION_MUXED_CONTRACT;
  body.set(contractId, 1);
  new DataView(body.buffer).setBigUint64(33, mux);
  const crc = crc16(body);
  const full = new Uint8Array(43);
  full.set(body);
  full[41] = crc & 255;
  full[42] = crc >> 8;
  return base32Encode(full);
}

export const MAX_ID = (1n << 64n) - 1n;
