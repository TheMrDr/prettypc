// ECC: an error-correcting code, as used by server RAM and by every SSD controller.
//
// This is a Hamming SECDED code ("single error correction, double error detection") for one
// byte: 8 data bits plus 5 check bits, 13 bits in all. Lay the 12 Hamming positions out as 1..12;
// the check bits sit at the powers of two (1, 2, 4, 8) and the data bits fill the rest (3, 5, 6,
// 7, 9, 10, 11, 12). Check bit k makes the parity even across every position whose number has
// bit k set. A fifth check bit is the parity of all twelve.
//
// Reading back, recompute the four checks and compare. The mismatches, read as a binary number
// (the "syndrome"), are the position of the flipped bit, so the hardware flips it back. If the
// overall parity still matches while the syndrome is not zero, two bits flipped: that can be
// detected but not fixed.
//
// Real ECC memory protects 64 data bits with 8 check bits the same way; SSDs use much stronger
// codes (BCH, LDPC) over whole pages, because flash cells fail far more often than RAM.

const DATA_POS = [3, 5, 6, 7, 9, 10, 11, 12]; // Hamming position of data bit 0..7
export const CHECK_BITS = 5;

// The 5 check bits for a byte: bits 0-3 are the Hamming checks (positions 1, 2, 4, 8), bit 4 the
// overall parity.
export function eccEncode(byte) {
  let check = 0;
  for (let k = 0; k < 4; k++) {
    let parity = 0;
    DATA_POS.forEach((pos, i) => {
      if (pos & (1 << k)) parity ^= (byte >> i) & 1;
    });
    check |= parity << k;
  }
  let all = 0;
  for (let i = 0; i < 8; i++) all ^= (byte >> i) & 1;
  for (let k = 0; k < 4; k++) all ^= (check >> k) & 1;
  return check | (all << 4);
}

// Check a byte against its stored check bits. Returns { data, status, bit, syndrome }:
//   status 'ok', 'corrected' (bit = the data bit fixed, or -1 if a check bit had flipped), or
//   'uncorrectable' (two bits flipped: data is returned as read).
export function eccDecode(byte, check) {
  const fresh = eccEncode(byte);
  const syndrome = (fresh ^ check) & 0x0f;
  // Overall parity over the 13 stored bits: even if nothing (or two things) flipped.
  let all = (check >> 4) & 1;
  for (let i = 0; i < 8; i++) all ^= (byte >> i) & 1;
  for (let k = 0; k < 4; k++) all ^= (check >> k) & 1;
  if (syndrome === 0 && all === 0) return { data: byte, status: 'ok', bit: -1, syndrome };
  if (all === 0) return { data: byte, status: 'uncorrectable', bit: -1, syndrome };
  // One bit flipped, at Hamming position `syndrome` (0 means the overall parity bit itself).
  const i = DATA_POS.indexOf(syndrome);
  if (i < 0) return { data: byte, status: 'corrected', bit: -1, syndrome }; // a check bit flipped
  return { data: byte ^ (1 << i), status: 'corrected', bit: i, syndrome };
}
