#!/usr/bin/env python3
"""Render the README performance charts from the benchmark JSON files.

Inputs (written by the two bench scripts):
  tests/readme-ash-bench.json   -> media/readme/perf-vs-ash-toolset.png
  tests/readme-dsp-bench.json   -> media/readme/perf-briq-dsp.png
"""
import json, os, statistics
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BG = "#0b1220"
TEXT = "#e2e8f0"
MUTED = "#cbd5e1"
# MyBRIR and what it is compared with; told apart with colour blindness too.
TEAL = "#12a594"
ORANGE = "#e8630a"

plt.rcParams.update({
    "font.family": "DejaVu Sans",
    "figure.facecolor": BG,
    "axes.facecolor": BG,
    "savefig.facecolor": BG,
    "text.color": TEXT,
    "axes.labelcolor": MUTED,
    "xtick.color": MUTED,
    "ytick.color": MUTED,
    "axes.edgecolor": "#334155",
})


def grouped_chart(labels, a_vals, b_vals, a_label, b_label, title, subtitle,
                  out_path, fmt, ratio_fn, footnote):
    """Vertical pairs: MyBRIR in teal, the reference in orange, the ratio below."""
    n = len(labels)
    fig, ax = plt.subplots(figsize=(10, 6.2), dpi=170)
    w = 0.30
    top = max(max(a_vals), max(b_vals))
    for x, (a, b) in enumerate(zip(a_vals, b_vals)):
        for v, off, color in ((b, -w / 2 - 0.01, TEAL), (a, w / 2 + 0.01, ORANGE)):
            ax.bar(x + off, v, width=w, color=color, zorder=3)
            ax.text(x + off, v + top * 0.015, fmt(v), ha="center", va="bottom", fontsize=10.5, color=TEXT)
        ax.text(x, -0.185, ratio_fn(a, b), ha="center", va="top", color=TEXT, fontsize=14.5,
                fontweight="bold", transform=ax.get_xaxis_transform())
    ax.set_xticks(range(n), labels, fontsize=11, color=MUTED)
    ax.set_xlim(-0.5, n - 0.5)
    ax.set_ylim(0, top * 1.07)
    ax.set_yticks([])
    ax.tick_params(length=0, pad=7)
    for side in ("top", "right", "left"):
        ax.spines[side].set_visible(False)
    height = fig.get_figheight()
    at = lambda inches: 1 - inches / height
    fig.text(0.03, at(0.38), title, color=TEXT, fontsize=16, fontweight="bold")
    fig.text(0.03, at(0.66), subtitle, color=MUTED, fontsize=10.5)
    for x, color, label in ((0.03, TEAL, b_label), (0.44, ORANGE, a_label)):
        fig.text(x, at(0.98), "\u25a0", color=color, fontsize=13)
        fig.text(x + 0.02, at(0.97), label, color=TEXT, fontsize=10.5)
    fig.text(0.03, 0.14 / height, footnote, color="#94a3b8", fontsize=8.8)
    fig.subplots_adjust(left=0.03, right=0.97, top=at(1.2), bottom=1.32 / height)
    fig.savefig(out_path)
    plt.close(fig)


def render_ash():
    data = json.load(open(os.path.join(ROOT, "tests", "readme-ash-bench.json")))
    labels = [c["label"] for c in data["configs"]]
    keys = [c["key"] for c in data["configs"]]
    up = [statistics.median(data["upstream"][k]) for k in keys]
    br = [statistics.median(data["browser"][k]["times"]) for k in keys]
    out = os.path.join(ROOT, "media", "readme", "perf-vs-ash-toolset.png")
    env = data.get("env", {})
    gpu = env.get("webgpu")
    footnote = (f"Apple M1, {env.get('browser', 'headless Chromium')}; medians of {env.get('reps', 5)} "
                "warm runs, each rebuilding the HRIR grid and room.")
    grouped_chart(
        labels, up, br,
        "ASH-Toolset (upstream, Python)",
        "MyBRIR (Rust/WASM + WebGPU, browser)" if gpu else "MyBRIR (Rust/WASM, browser)",
        "BRIR synthesis: MyBRIR vs ASH-Toolset",
        "Time per BRIR, lower is better. Same listener (SADIE-KEMAR), rooms, settings and machine.",
        out,
        lambda v: f"{v:.2f} s" if v >= 1 else f"{v * 1000:.0f} ms",
        lambda a, b: f"{a / b:.0f}× faster",
        footnote=footnote,
    )
    ratios = [a / b for a, b in zip(up, br)]
    print("ASH medians upstream:", [round(v, 3) for v in up])
    print("ASH medians browser: ", [round(v, 3) for v in br])
    print("ASH ratios:          ", [round(v, 2) for v in ratios])


def render_dsp():
    data = json.load(open(os.path.join(ROOT, "tests", "readme-dsp-bench.json")))
    briq = data["briq"]
    eff = data["effetune"]
    groups = [
        ("Full chain\n(IR + EQ)", "full"),
        ("IR only\nlatency 1024", "ir"),
        ("IR only\nlatency 0", "ir_l0"),
        ("PEQ only\n(5 × 15 band)", "peq"),
        ("Engine start\n(per build)", "create"),
    ]
    labels = [g[0] for g in groups]
    a_vals, b_vals = [], []
    for _, key in groups:
        if key == "create":
            a_vals.append(eff["workloads"]["full"]["createMsMedian"])
            b_vals.append(briq["workloads"]["full"]["createMsMedian"])
        else:
            a_vals.append(eff["workloads"][key]["renderMsMedian"])
            b_vals.append(briq["workloads"][key]["renderMsMedian"])

    b_bytes = briq["artifacts"]["vendor/briq/briq-simd.wasm"]["bytes"]
    b_compile = briq["artifacts"]["vendor/briq/briq-simd.wasm"]["compileMs"]
    e_art = eff["artifacts"]["vendor/@effetune/dsp/dist/assets/effetune-dsp.simd.wasm"]
    footnote = (f"Apple M1, headless Chromium; medians of {data['reps'] * data.get('rounds', 1)} runs. WASM binary "
                f"{b_bytes / 1e6:.1f} MB vs {e_art['bytes'] / 1e6:.1f} MB, compile {b_compile:.1f} ms vs {e_art['compileMs']:.1f} ms.")

    def ratio(a, b):
        r = a / b
        if r >= 1.05:
            return f"{r:.1f}× faster"
        if r <= 0.95:
            return f"{r:.2f}×"
        return "parity"

    out = os.path.join(ROOT, "media", "readme", "perf-briq-dsp.png")
    grouped_chart(
        labels, a_vals, b_vals,
        "EffeTune (SIMD WASM)", "BRIQ DSP (Rust/WASM)",
        "BRIQ DSP vs EffeTune",
        "Milliseconds to render 5 s of stereo, lower is better. Same preset, BRIR and machine.",
        out,
        lambda v: f"{v:.0f} ms" if v >= 10 else f"{v:.1f} ms",
        ratio,
        footnote=footnote,
    )
    print("DSP EffeTune:", [round(v, 2) for v in a_vals])
    print("DSP briq:    ", [round(v, 2) for v in b_vals])
    print("DSP ratios:  ", [round(a / b, 2) for a, b in zip(a_vals, b_vals)])


if __name__ == "__main__":
    render_ash()
    render_dsp()
