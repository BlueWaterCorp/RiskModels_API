import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";

import { RESIDUAL_SIGNAL_CAPACITY_NOTE } from "@/lib/risk/residual-signal-service";

describe("residual signal disclosure", () => {
  it("states the capacity limit and quotes no performance figure", () => {
    expect(RESIDUAL_SIGNAL_CAPACITY_NOTE).not.toMatch(/sharpe/i);
    expect(RESIDUAL_SIGNAL_CAPACITY_NOTE).toContain("not investment advice");
    expect(RESIDUAL_SIGNAL_CAPACITY_NOTE).toContain("not a standalone strategy");
  });

  it("the catalog files served as MCP resources quote none either", () => {
    for (const file of ["mcp/data/capabilities.json", "mcp/data/openapi.json"]) {
      expect(readFileSync(file, "utf-8"), file).not.toMatch(/gross sharpe/i);
    }
  });
});
