// PVRTC1 software fallback for WebGL implementations without native PVRTC.
// Endpoint and modulation formats follow texture2ddecoder 0.1.2 (MIT, see
// texture-decoder-license.txt). Keep four independent 16-bit channels in a
// word. Even the largest weighted sum fits in 11 bits per channel.

#[derive(Clone, Copy, Default)]
struct Endpoints {
    a: u64,
    b: u64,
}

fn pack(r: u16, g: u16, b: u16, a: u16) -> u64 {
    r as u64 | (g as u64) << 16 | (b as u64) << 32 | (a as u64) << 48
}

fn endpoint(v: u16, first: bool) -> u64 {
    if v & 0x8000 != 0 {
        let b = if first { (v & 30) | (v >> 4 & 1) } else { v & 31 };
        pack(v >> 10 & 31, v >> 5 & 31, b, 15)
    } else {
        let expand = |n: u16| (n << 1 & 30) | (n >> 3 & 1);
        let b = if first { (v << 1 & 28) | (v >> 2 & 3) } else { expand(v) };
        pack(expand(v >> 8), expand(v >> 4), b, v >> 11 & 14)
    }
}

// Interleave the bits of the shorter block dimension. Remaining high bits
// index the square tiles along the longer side of a rectangular texture.
fn twiddle(x: usize, y: usize, bits: u32) -> usize {
    fn spread(mut n: usize) -> usize {
        n = (n | n << 8) & 0x00ff00ff;
        n = (n | n << 4) & 0x0f0f0f0f;
        n = (n | n << 2) & 0x33333333;
        (n | n << 1) & 0x55555555
    }
    let mask = (1 << bits) - 1;
    spread(x & mask) << 1 | spread(y & mask) | ((x | y) >> bits) << (bits * 2)
}

const WEIGHT: [u8; 4] = [0, 3, 5, 8];
const PUNCH: u8 = 16;
const HORIZONTAL: u8 = 32;
const VERTICAL: u8 = 33;
const BOTH: u8 = 34;

fn modulation<const BW: usize>(bits: u32, special: bool, rows: &mut [u8], stride: usize) {
    let mode = if bits & 1 == 0 { BOTH } else if bits & (1 << 20) == 0 { HORIZONTAL } else { VERTICAL };
    for y in 0..4 {
        let row = &mut rows[y * stride..][..BW];
        for (x, pixel) in row.iter_mut().enumerate() {
            let i = y * BW + x;
            *pixel = if BW == 4 {
                let pair = (bits >> (2 * i) & 3) as usize;
                if special { [0, 4, 4 | PUNCH, 8][pair] } else { WEIGHT[pair] }
            } else if !special {
                ((bits >> i & 1) * 8) as u8
            } else if (x ^ y) & 1 != 0 {
                mode
            } else {
                let w = WEIGHT[(bits >> (i & !1) & 3) as usize];
                if i == 0 || (i == 20 && bits & 1 != 0) { (w + 3) & 8 } else { w }
            };
        }
    }
}

#[inline]
fn expand<const BW: usize>(v: u64) -> u64 {
    const RGB: u64 = 0x0000_00ff_00ff_00ff;
    const ALPHA: u64 = 0x00ff_0000_0000_0000;
    let shift = if BW == 4 { 1 } else { 2 };
    ((v >> shift) & RGB) + ((v >> (shift + 5)) & RGB)
        + ((v >> (shift - 1)) & ALPHA) + ((v >> (shift + 3)) & ALPHA)
}

#[inline]
fn rgba<const BW: usize>(a: u64, b: u64, modulation: u8, rgb: bool) -> u32 {
    let w = u64::from(modulation & 15);
    let p = (expand::<BW>(a) * (8 - w) + expand::<BW>(b) * w) >> 3;
    let alpha = if rgb { 255 } else if modulation & PUNCH != 0 { 0 } else { (p >> 48) as u8 };
    u32::from_le_bytes([p as u8, (p >> 16) as u8, (p >> 32) as u8, alpha])
}

// Called with validated, power-of-two, padded dimensions. Block centers
// straddle the origin. Wrap both interpolation and missing weights at edges.
pub(super) fn decode<const BW: usize>(data: &[u8], width: usize, height: usize, rgb: bool, output: &mut [u32]) {
    let cols = width / BW;
    let rows = height / 4;
    let bits = cols.min(rows).trailing_zeros();
    let mut colors = vec![Endpoints::default(); cols * rows];
    let mut weights = vec![0u8; width * height];
    for by in 0..rows {
        for bx in 0..cols {
            let i = twiddle(bx, by, bits) * 8;
            let block = &data[i..i + 8];
            let a = u16::from_le_bytes([block[4], block[5]]);
            let b = u16::from_le_bytes([block[6], block[7]]);
            colors[by * cols + bx] = Endpoints { a: endpoint(a, true), b: endpoint(b, false) };
            let index = by * 4 * width + bx * BW;
            modulation::<BW>(u32::from_le_bytes(block[..4].try_into().unwrap()), a & 1 != 0,
                &mut weights[index..], width);
        }
    }

    let xm = width - 1;
    let ym = height - 1;
    for y in 0..height {
        let top = ((y.wrapping_sub(2) & ym) / 4) * cols;
        let bottom = (top + cols) & (colors.len() - 1);
        let dy = ((y + 2) & 3) as u64;
        let vertical = |x: usize| {
            let p = colors[top + x];
            let q = colors[bottom + x];
            Endpoints { a: p.a * (4 - dy) + q.a * dy, b: p.b * (4 - dy) + q.b * dy }
        };
        let start = y * width;
        let row = &weights[start..start + width];
        let dest = &mut output[start..start + width];
        let mut left = vertical(cols - 1);
        for bx in 0..cols {
            let right = vertical(bx);
            // Walk from one center to the next. A wrapping difference is
            // safe because each complete linear interpolation is nonnegative.
            let da = right.a.wrapping_sub(left.a);
            let db = right.b.wrapping_sub(left.b);
            let mut a = left.a * BW as u64;
            let mut b = left.b * BW as u64;
            for dx in 0..BW {
                let x = (bx * BW + dx).wrapping_sub(BW / 2) & xm;
                let mut w = row[x];
                if BW == 8 && w >= HORIZONTAL {
                    let h = || row[x.wrapping_sub(1) & xm] + row[(x + 1) & xm];
                    let v = || weights[(y.wrapping_sub(1) & ym) * width + x] + weights[((y + 1) & ym) * width + x];
                    w = match w {
                        HORIZONTAL => (h() + 1) >> 1,
                        VERTICAL => (v() + 1) >> 1,
                        _ => (h() + v() + 2) >> 2,
                    };
                }
                dest[x] = rgba::<BW>(a, b, w, rgb);
                a = a.wrapping_add(da);
                b = b.wrapping_add(db);
            }
            left = right;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packed_pixels_match_reference() {
        let mut seed = 123456789u32;
        for two in [false, true] {
            for (w, h) in [(16, 8), (16, 64), (64, 16), (32, 32), (512, 256), (256, 512)] {
                let mut data = vec![0; w * h / if two { 4 } else { 2 }];
                for byte in &mut data {
                    seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                    *byte = (seed >> 24) as u8;
                }
                let mut expected = vec![0; w * h];
                texture2ddecoder::decode_pvrtc(&data, w, h, &mut expected, two).unwrap();
                for rgb in [false, true] {
                    let mut actual = vec![0; w * h];
                    if two {
                        decode::<8>(&data, w, h, rgb, &mut actual);
                    } else {
                        decode::<4>(&data, w, h, rgb, &mut actual);
                    }
                    for (i, &pixel) in expected.iter().enumerate() {
                        let [b, g, r, a] = pixel.to_le_bytes();
                        assert_eq!(
                            actual[i], u32::from_le_bytes([r, g, b, if rgb { 255 } else { a }]),
                            "pixel {i} of {w}x{h}, two = {two}, rgb = {rgb}"
                        );
                    }
                }
            }
        }
    }
}
