    /**
     * ============================================================================
     * 3. TOAST NOTIFICATIONS & MATHEMATICAL / RBJ BIQUAD DSP UTILITIES
     * ============================================================================
     */
    function showToast(message, type = "info") {
      const container = document.getElementById("toastContainer");
      if (!container) return;
      const styles = {
        success: "bg-emerald-500/20 border-emerald-300/45 text-emerald-100",
        error: "bg-rose-500/22 border-rose-300/45 text-rose-100",
        warn: "bg-amber-500/22 border-amber-300/45 text-amber-100",
        info: "bg-sky-500/18 border-sky-300/40 text-sky-100"
      };
      const el = document.createElement("div");
      el.className = `pointer-events-auto lg-pill px-4 py-2.5 text-xs font-medium shadow-2xl transition-all duration-300 max-w-sm ${styles[type] || styles.info}`;
      el.style.transform = "translateY(10px) scale(0.96)";
      el.style.opacity = "0";
      el.textContent = message;
      container.appendChild(el);
      requestAnimationFrame(() => {
        el.style.opacity = "1";
        el.style.transform = "translateY(0) scale(1)";
      });
      setTimeout(() => {
        el.style.opacity = "0";
        el.style.transform = "translateY(8px) scale(0.96)";
        setTimeout(() => el.remove(), 260);
      }, 3600);
    }

    // Returns true once per `ms` window — callers await a UI yield when it
    // fires, keeping meters/progress responsive during long synchronous loops.
    // Scheduling only: does not affect any computed values.
    function makeUiYieldTimer(ms = 12) {
      let nextAt = performance.now() + ms;
      return () => {
        const now = performance.now();
        if (now < nextAt) return false;
        nextAt = now + ms;
        return true;
      };
    }

    /**
     * Monotone Fritsch-Carlson Cubic Hermite (PCHIP) Interpolator in log-frequency space.
     */
    function createLogPchipInterpolator(rawPoints) {
      const sorted = [...rawPoints]
        .filter((p) => isFinite(p.f) && p.f > 0 && isFinite(p.db))
        .sort((a, b) => a.f - b.f);

      if (sorted.length === 0) return () => 0.0;
      if (sorted.length === 1) return () => sorted[0].db;

      // Deduplicate identical or near-identical frequencies by averaging their dB values
      const pts = [];
      for (let i = 0; i < sorted.length; i++) {
        if (pts.length > 0 && Math.abs(Math.log(sorted[i].f) - Math.log(pts[pts.length - 1].f)) < 1e-7) {
          pts[pts.length - 1].db = 0.5 * (pts[pts.length - 1].db + sorted[i].db);
        } else {
          pts.push({ f: sorted[i].f, db: sorted[i].db });
        }
      }
      const n = pts.length;
      if (n === 1) return () => pts[0].db;

      const x = new Float64Array(n);
      const y = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        x[i] = Math.log(pts[i].f);
        y[i] = pts[i].db;
      }

      const h = new Float64Array(n - 1);
      const delta = new Float64Array(n - 1);
      for (let i = 0; i < n - 1; i++) {
        h[i] = x[i + 1] - x[i];
        delta[i] = (y[i + 1] - y[i]) / h[i];
      }

      const m = new Float64Array(n);
      m[0] = delta[0];
      m[n - 1] = delta[n - 2];
      for (let i = 1; i < n - 1; i++) {
        if (delta[i - 1] * delta[i] <= 0) {
          m[i] = 0;
        } else {
          const w1 = 2 * h[i] + h[i - 1];
          const w2 = h[i] + 2 * h[i - 1];
          m[i] = (w1 + w2) / (w1 / delta[i - 1] + w2 / delta[i]);
        }
      }

      return function evalAt(freq) {
        const lx = Math.log(Math.max(1e-3, freq));
        if (lx <= x[0]) return y[0];
        if (lx >= x[n - 1]) return y[n - 1];

        let lo = 0;
        let hi = n - 1;
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          if (x[mid] <= lx) lo = mid;
          else hi = mid;
        }

        const dx = h[lo];
        const t = (lx - x[lo]) / dx;
        const t2 = t * t;
        const t3 = t2 * t;
        const h00 = 2 * t3 - 3 * t2 + 1;
        const h10 = t3 - 2 * t2 + t;
        const h01 = -2 * t3 + 3 * t2;
        const h11 = t3 - t2;
        return h00 * y[lo] + h10 * dx * m[lo] + h01 * y[lo + 1] + h11 * dx * m[lo + 1];
      };
    }

    /**
     * Exact Robert Bristow-Johnson (RBJ) Audio EQ Cookbook Biquad Filter Coefficients.
     * Normalized so a0 = 1.0, compatible with Web Audio IIRFilterNode & analytical transfer evaluation.
     */
    function computeBiquadCoeffs(type, f0, gainDb, q, fs) {
      const t = (type || "pk").toLowerCase();
      const fc = Math.max(1.0, Math.min(fs * 0.495, Number(f0) || 1000.0));
      const Q = Math.max(0.05, Number(q) || 0.70710678);
      const dBgain = Number(gainDb) || 0.0;

      const w0 = (2.0 * Math.PI * fc) / fs;
      const cosW0 = Math.cos(w0);
      const sinW0 = Math.sin(w0);
      const alpha = sinW0 / (2.0 * Q);
      const A = Math.pow(10.0, dBgain / 40.0);

      let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;

      if (t === "pk" || t === "peaking") {
        b0 = 1.0 + alpha * A;
        b1 = -2.0 * cosW0;
        b2 = 1.0 - alpha * A;
        a0 = 1.0 + alpha / A;
        a1 = -2.0 * cosW0;
        a2 = 1.0 - alpha / A;
      } else if (t === "ls" || t === "lowshelf" || t === "lsc") {
        const twoSqrtAAlpha = 2.0 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1.0) - (A - 1.0) * cosW0 + twoSqrtAAlpha);
        b1 = 2.0 * A * ((A - 1.0) - (A + 1.0) * cosW0);
        b2 = A * ((A + 1.0) - (A - 1.0) * cosW0 - twoSqrtAAlpha);
        a0 = (A + 1.0) + (A - 1.0) * cosW0 + twoSqrtAAlpha;
        a1 = -2.0 * ((A - 1.0) + (A + 1.0) * cosW0);
        a2 = (A + 1.0) + (A - 1.0) * cosW0 - twoSqrtAAlpha;
      } else if (t === "hs" || t === "highshelf" || t === "hsc") {
        const twoSqrtAAlpha = 2.0 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1.0) + (A - 1.0) * cosW0 + twoSqrtAAlpha);
        b1 = -2.0 * A * ((A - 1.0) + (A + 1.0) * cosW0);
        b2 = A * ((A + 1.0) + (A - 1.0) * cosW0 - twoSqrtAAlpha);
        a0 = (A + 1.0) - (A - 1.0) * cosW0 + twoSqrtAAlpha;
        a1 = 2.0 * ((A - 1.0) - (A + 1.0) * cosW0);
        a2 = (A + 1.0) - (A - 1.0) * cosW0 - twoSqrtAAlpha;
      } else if (t === "lp" || t === "lowpass") {
        b0 = (1.0 - cosW0) / 2.0;
        b1 = 1.0 - cosW0;
        b2 = (1.0 - cosW0) / 2.0;
        a0 = 1.0 + alpha;
        a1 = -2.0 * cosW0;
        a2 = 1.0 - alpha;
      } else if (t === "hp" || t === "highpass") {
        b0 = (1.0 + cosW0) / 2.0;
        b1 = -(1.0 + cosW0);
        b2 = (1.0 + cosW0) / 2.0;
        a0 = 1.0 + alpha;
        a1 = -2.0 * cosW0;
        a2 = 1.0 - alpha;
      } else if (t === "bp" || t === "bandpass") {
        b0 = alpha;
        b1 = 0.0;
        b2 = -alpha;
        a0 = 1.0 + alpha;
        a1 = -2.0 * cosW0;
        a2 = 1.0 - alpha;
      } else if (t === "no" || t === "notch") {
        b0 = 1.0;
        b1 = -2.0 * cosW0;
        b2 = 1.0;
        a0 = 1.0 + alpha;
        a1 = -2.0 * cosW0;
        a2 = 1.0 - alpha;
      } else if (t === "ap" || t === "allpass") {
        b0 = 1.0 - alpha;
        b1 = -2.0 * cosW0;
        b2 = 1.0 + alpha;
        a0 = 1.0 + alpha;
        a1 = -2.0 * cosW0;
        a2 = 1.0 - alpha;
      }

      return {
        b0: b0 / a0,
        b1: b1 / a0,
        b2: b2 / a0,
        a1: a1 / a0,
        a2: a2 / a0
      };
    }

    function evalBiquadMagSq(c, cosW, sinW, cos2W, sin2W) {
      const numRe = c.b0 + c.b1 * cosW + c.b2 * cos2W;
      const numIm = -(c.b1 * sinW + c.b2 * sin2W);
      const denRe = 1.0 + c.a1 * cosW + c.a2 * cos2W;
      const denIm = -(c.a1 * sinW + c.a2 * sin2W);
      const numMagSq = numRe * numRe + numIm * numIm;
      const denMagSq = Math.max(1e-30, denRe * denRe + denIm * denIm);
      return numMagSq / denMagSq;
    }

    /**
     * Exact 1st-order bilinear high-shelf coefficients (0 dB at DC, gainDb at Nyquist).
     * Used by both the Tilt EQ analytical plotter and the Web Audio IIRFilterNode cascade.
     */
    function computeFirstOrderShelfCoeffs(fc, gainDb, fs) {
      const clampedFc = Math.max(1.0, Math.min(fs * 0.49, Number(fc) || 1000.0));
      const G = Math.pow(10.0, (Number(gainDb) || 0.0) / 20.0);
      const sqrtG = Math.sqrt(G);
      const K = Math.tan((Math.PI * clampedFc) / fs);
      const ks = K * sqrtG;
      const a0 = ks + 1.0;
      return {
        b0: (ks + G) / a0,
        b1: (ks - G) / a0,
        a1: (ks - 1.0) / a0
      };
    }

    function evalFirstOrderIirMagDb(c, f, fs) {
      const w = (2.0 * Math.PI * f) / fs;
      const cosW = Math.cos(w);
      const sinW = Math.sin(w);
      const numRe = c.b0 + c.b1 * cosW;
      const numIm = -c.b1 * sinW;
      const denRe = 1.0 + c.a1 * cosW;
      const denIm = -c.a1 * sinW;
      const magSq = (numRe * numRe + numIm * numIm) / Math.max(1e-30, denRe * denRe + denIm * denIm);
      return 10.0 * Math.log10(Math.max(1e-30, magSq));
    }

    /**
     * Evaluates EffeTune's Tilt EQ response on `freqGrid` using the exact 7-stage
     * 1st-order bilinear shelf cascade so graph & live audio DSP match identically.
     */
    function evalTiltEqGridDb(f0, sl, fs) {
      const out = new Float64Array(GRID_SIZE);
      if (Math.abs(sl) <= 1e-6) return out;
      const pivot = Math.max(1.0, Number(f0) || 1000.0);
      const shelfFreqs = [28, 79, 224, 632, 1789, 5060, 14310];
      const shelfGainDb = Math.max(-24, Math.min(24, 1.5 * sl));
      const shelves = shelfFreqs.map((fc) => computeFirstOrderShelfCoeffs(fc, shelfGainDb, fs));

      let cascade1kDb = 0.0;
      for (const s of shelves) {
        cascade1kDb += evalFirstOrderIirMagDb(s, 1000.0, fs);
      }
      const target1kDb = sl * Math.log2(1000.0 / pivot);
      const trimDb = Math.max(-36, Math.min(36, target1kDb - cascade1kDb));
      if (typeof evalTiltGridDbWasm === "function") {
        const coeffFlat = new Float64Array(shelves.length * 3);
        shelves.forEach((s, i) => { coeffFlat[i * 3] = s.b0; coeffFlat[i * 3 + 1] = s.b1; coeffFlat[i * 3 + 2] = s.a1; });
        if (evalTiltGridDbWasm(coeffFlat, trimDb, freqGrid, fs, out)) return out;
      }

      for (let i = 0; i < GRID_SIZE; i++) {
        const f = freqGrid[i];
        let db = trimDb;
        for (const s of shelves) {
          db += evalFirstOrderIirMagDb(s, f, fs);
        }
        out[i] = db;
      }
      return out;
    }

    /**
     * Evaluates EffeTune Crossfeed Filter magnitude contribution (power sum of direct + filtered cross-feed).
     */
    function evalCrossfeedGridDb(lv, dl, lf, fs) {
      const out = new Float64Array(GRID_SIZE);
      const xGain = Math.pow(10.0, (lv ?? -7.8) / 20.0);
      const fc = Math.max(20, Math.min(fs * 0.48, lf ?? 634));
      const K = Math.tan((Math.PI * fc) / fs);
      const b0 = K / (1.0 + K);
      const a1 = (K - 1.0) / (1.0 + K);
      if (typeof evalCrossfeedGridDbWasm === "function" && evalCrossfeedGridDbWasm(xGain * xGain, b0, a1, freqGrid, fs, out)) return out;

      for (let i = 0; i < GRID_SIZE; i++) {
        const w = (2.0 * Math.PI * freqGrid[i]) / fs;
        const cosW = Math.cos(w);
        const sinW = Math.sin(w);
        const numSq = (b0 + b0 * cosW) ** 2 + (-b0 * sinW) ** 2;
        const denSq = Math.max(1e-30, (1.0 + a1 * cosW) ** 2 + (-a1 * sinW) ** 2);
        const crossMagSq = (xGain * xGain) * (numSq / denSq);
        out[i] = 10.0 * Math.log10(1.0 + crossMagSq);
      }
      return out;
    }

