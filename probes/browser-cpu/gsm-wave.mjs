// WAV49 packs two GSM 06.10 parameter sets least-significant bit first.
// The libgsm decoder takes those fields most-significant bit first after the GSM sync nibble.
const frameFields = [6, 6, 5, 5, 4, 4, 3, 3,
  ...Array.from({ length: 4 }, () => [7, 2, 2, 6, ...Array(13).fill(3)]).flat()];

export async function decodeWav49(data, frames) {
  const payload = new Uint8Array((data.length / 65) * 66);
  let sourceBit = 0;
  for (let offset = 0; offset < payload.length; offset += 33) {
    payload[offset] = 0xd0;
    let destBit = offset * 8 + 4;
    for (const width of frameFields) {
      let value = 0;
      for (let bit = 0; bit < width; bit++, sourceBit++) {
        value |= ((data[sourceBit >> 3] >> (sourceBit & 7)) & 1) << bit;
      }
      for (let bit = width - 1; bit >= 0; bit--, destBit++) {
        payload[destBit >> 3] |= ((value >> bit) & 1) << (7 - (destBit & 7));
      }
    }
  }
  const { default: decodeGsm } = await import('@audio/decode-gsm');
  const { channelData: [mono] } = await decodeGsm(payload);
  if (mono.length < frames) throw new Error('Incomplete GSM waveform');
  const samples = new Int16Array(frames);
  for (let i = 0; i < samples.length; i++) samples[i] = mono[i] * 32768;
  return samples;
}
