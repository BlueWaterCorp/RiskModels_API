/**
 * v4 `stock_specific.inference` leaf — SKILL_INFERENCE_CONTRACT_PHASE1 item 5.
 *
 * Wired ahead of enablement: the emission is config-gated OFF, so these serve
 * null until the Full run lands. That is the reserved-leaf pattern
 * `sharpe_36m` itself used, and wiring it now means enablement is a switch
 * rather than a second change.
 */

import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

const REGISTRY = readFileSync(
  join(process.cwd(), "lib/dal/zarr-metric-registry.ts"),
  "utf8",
);
const ENGINE = readFileSync(
  join(process.cwd(), "lib/dal/risk-engine-v3.ts"),
  "utf8",
);
const ROUTE = readFileSync(
  join(process.cwd(), "app/api/v4/decompose/route.ts"),
  "utf8",
);

const FIELDS = [
  ["stock_specific_sharpe_se_36m", "StockSpecific_SharpeSE36m_lstar"],
  ["stock_specific_psr_36m", "StockSpecific_PSR36m_lstar"],
  ["stock_specific_mintrl_36m", "StockSpecific_MinTRL36m_lstar"],
  ["stock_specific_n_36m", "StockSpecific_SharpeN36m_lstar"],
  ["stock_specific_tail_flag_36m", "StockSpecific_TailFlag36m_lstar"],
  // v1.1 sidecars: the i.i.d. forms the corrected statistics superseded, and
  // the correction factor applied.
  ["stock_specific_sharpe_se_iid_36m", "StockSpecific_SharpeSEiid36m_lstar"],
  ["stock_specific_psr_iid_36m", "StockSpecific_PSRiid36m_lstar"],
  ["stock_specific_lrv_ratio_36m", "StockSpecific_LRVRatio36m_lstar"],
] as const;

describe("v4 skill-inference leaf", () => {
  it("maps every contract field to its zarr variable", () => {
    for (const [key, zarrVar] of FIELDS) {
      expect(REGISTRY).toContain(`${key}: { role: "hedge", zarrVar: "${zarrVar}" }`);
    }
  });

  it("declares each key on the metric union", () => {
    for (const [key] of FIELDS) expect(ENGINE).toContain(`| "${key}"`);
  });

  it("lists them as zarr overlay keys", () => {
    // Without this the zarr read never fires for a latest row lacking them, and
    // they serve permanently null even after the store carries them — the exact
    // bug that hit the v4 explained-variance scalars.
    const set = ENGINE.slice(
      ENGINE.indexOf("const STOCK_SPECIFIC_ZARR_OVERLAY_KEYS"),
      ENGINE.indexOf("]);", ENGINE.indexOf("const STOCK_SPECIFIC_ZARR_OVERLAY_KEYS")),
    );
    for (const [key] of FIELDS) expect(set).toContain(`"${key}"`);
  });

  it("is not served by the v4 route while it is held (2026-12-11)", () => {
    // The 36m skill statistics run on the L* residual, which is stitched across
    // levels whenever L* switches; they are held out of the API until a research
    // write-up covers that. The registry mapping above stays so serving them is a
    // route change only. The served block (units, prohibited framings, the v1.1
    // i.i.d. sidecars) is in the route as of commit 3350282; restore it from there.
    for (const [key] of FIELDS) expect(ROUTE).not.toContain(`"${key}"`);
    expect(ROUTE).not.toContain("skill-inference/");
  });
});
