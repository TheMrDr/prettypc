// SPI: how the chipset reads a byte from the BIOS flash chip, four wires at a time.
//
// CS goes low to wake the chip. Then, one bit per tick of SCK, most significant bit first:
//   MOSI (chipset to chip): the command $03 ("READ DATA", 8 bits), then a 24-bit address
//   MISO (chip to chipset): the 8 bits of the byte stored there
// That is 40 clocks for one byte. Real chipsets read many bytes per command (the address keeps
// counting up) and run SPI at 20 to 100 MHz, but it is still the slowest path in the machine,
// which is why real PCs copy the BIOS into RAM ("shadowing") before running much of it.

export const SPI_READ = 0x03;
export const SPI_WINDOW = { t0: 0.3, split: 0.604, t1: 0.68 }; // where in the tick the transfer happens

// The bits in the order they cross the wires.
export function spiBits(addr, data) {
  const mosi = [];
  for (let i = 7; i >= 0; i--) mosi.push((SPI_READ >> i) & 1);
  for (let i = 23; i >= 0; i--) mosi.push((addr >> i) & 1);
  const miso = [];
  for (let i = 7; i >= 0; i--) miso.push((data >> i) & 1);
  return { mosi, miso };
}

// Pack bits (first one sent first) into the words the trace shader reads, bit 0 first.
export function packBits(bits) {
  const words = [0, 0, 0, 0];
  bits.forEach((b, i) => {
    if (b) words[i >> 5] |= 1 << (i & 31);
  });
  return words;
}
