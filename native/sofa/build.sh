#!/bin/sh
# Build the lazy SOFA (HDF5) reader WASM module into vendor/sofa/.
# Loaded on demand only when parsing a .sofa file (never precached at boot).
set -eu
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
command -v cargo >/dev/null || { echo "cargo not found - install rustup first" >&2; exit 1; }
OUT="../../vendor/sofa"
mkdir -p "$OUT"

cargo build --release --target wasm32-unknown-unknown
cp ../target/wasm32-unknown-unknown/release/sofa.wasm "$OUT/sofa.wasm"
if command -v wasm-opt >/dev/null 2>&1; then
  wasm-opt -Oz --converge --enable-nontrapping-float-to-int --enable-bulk-memory --enable-sign-ext \
    -o "$OUT/sofa.wasm.tmp" "$OUT/sofa.wasm" && mv "$OUT/sofa.wasm.tmp" "$OUT/sofa.wasm"
fi

{
  echo "sofa WASM core (lazy HDF5/SOFA reader split from ash-core; ABI 1)"
  echo "source: native/sofa/ (Rust, wasm32-unknown-unknown, hdf5-pure)"
  echo "rustc: $(rustc --version)"
  echo "built: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$OUT/VERSION.txt"
( cd "$OUT" && shasum -a 256 sofa.wasm > SHA256SUMS.txt )
echo "built: $OUT/sofa.wasm"
ls -l "$OUT"
