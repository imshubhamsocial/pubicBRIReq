#!/bin/sh
# Build the experimental upmix71 WASM core (scalar + SIMD128) into vendor/upmix71/.
# Requires rustup with the wasm32-unknown-unknown target (see rust-toolchain.toml).
set -eu
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
command -v cargo >/dev/null || { echo "cargo not found - install rustup first" >&2; exit 1; }
cargo build --release --target wasm32-unknown-unknown
# NOTE: a +simd128 build was byte-identical (LLVM does not vectorize the
# ring-gather FIR loop); a SIMD variant joins only if the CPU gate demands it.
OUT="../../vendor/upmix71"
mkdir -p "$OUT"
cp target/wasm32-unknown-unknown/release/upmix71_core.wasm "$OUT/upmix71.wasm"
rm -f "$OUT/upmix71-simd.wasm"
{
  echo "upmix71 WASM core (experimental virtual-7.1 upmix + binaural fold)"
  echo "source: native/upmix71/ (Rust, no_std, wasm32-unknown-unknown)"
  echo "rustc: $(rustc --version)"
  echo "built: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$OUT/VERSION.txt"
( cd "$OUT" && shasum -a 256 upmix71.wasm > SHA256SUMS.txt )
echo "built: $OUT/upmix71.wasm"
ls -l "$OUT"
