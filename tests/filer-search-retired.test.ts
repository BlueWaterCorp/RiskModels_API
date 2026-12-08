/**
 * RMAPI-27: filer search hides retired rows (status no_13f_book) that sit beside
 * their live twins; direct id lookup still resolves them.
 *
 * Rows are the live `filers` rows read 2026-12-07 (CalPERS and SWIB pairs).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ROWS = [
  { bw_filer_id: "BW-FILER-CIK0000706669", name: "State Of Wisconsin Investment Board", status: "no_13f_book", latest_report_date: null, latest_aum_usd: null },
  { bw_filer_id: "BW-FILER-CIK0000776606", name: "California Public Employees Retirement System", status: "no_13f_book", latest_report_date: null, latest_aum_usd: null },
  { bw_filer_id: "BW-FILER-CIK0000854157", name: "STATE OF WISCONSIN INVESTMENT BOARD", status: "active", latest_report_date: "2026-09-30", latest_aum_usd: 50412357587 },
  { bw_filer_id: "BW-FILER-CIK0000919079", name: "CALIFORNIA PUBLIC EMPLOYEES RETIREMENT SYSTEM", status: "active", latest_report_date: "2026-09-30", latest_aum_usd: 190781947483 },
];

type Row = (typeof ROWS)[number];

/** Evaluates the PostgREST `or=` clauses this DAL sends: `col.is.null`, `col.neq.v`, `col.ilike.%v%`. */
function matchesClause(row: Row, clause: string): boolean {
  const [col, op, ...rest] = clause.split(".");
  const value = rest.join(".");
  const cell = (row as Record<string, unknown>)[col];
  if (op === "is" && value === "null") return cell == null;
  if (op === "neq") return cell != null && String(cell) !== value;
  if (op === "ilike") {
    const needle = value.replace(/%/g, "").trim().toLowerCase();
    return cell != null && String(cell).toLowerCase().includes(needle);
  }
  throw new Error(`unhandled clause ${clause}`);
}

const orCalls: string[] = [];

function builder(rows: Row[]) {
  let current = rows;
  const b = {
    select: () => b,
    or: (expr: string) => {
      orCalls.push(expr);
      current = current.filter((r) => expr.split(",").some((c) => matchesClause(r, c)));
      return b;
    },
    in: (col: string, ids: string[]) => {
      current = current.filter((r) => ids.includes((r as Record<string, unknown>)[col] as string));
      return b;
    },
    eq: () => b,
    order: () => b,
    limit: () => b,
    then: (resolve: (v: { data: Row[]; error: null }) => unknown) => resolve({ data: current, error: null }),
  };
  return b;
}

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ from: () => builder(ROWS) }),
}));

const { searchFilers, resolveFilersByIds } = await import("@/lib/dal/filers-engine");

describe("searchFilers (RMAPI-27)", () => {
  beforeEach(() => {
    orCalls.length = 0;
  });

  it("returns only the live twin for a pension-plan name", async () => {
    const rows = await searchFilers({ q: "wisconsin investment" });
    expect(rows.map((r) => r.bw_filer_id)).toEqual(["BW-FILER-CIK0000854157"]);
  });

  it("hides every retired row when no query is given", async () => {
    const rows = await searchFilers();
    expect(rows.map((r) => r.status)).toEqual(["active", "active"]);
  });

  it("sends a status filter that keeps NULL status (457 live rows on 2026-12-07)", async () => {
    await searchFilers({ q: "calpers" });
    expect(orCalls).toContain("status.is.null,status.neq.no_13f_book");
  });

  it("still resolves a retired row by id", async () => {
    const resolved = await resolveFilersByIds(["BW-FILER-CIK0000776606"]);
    expect(resolved.get("BW-FILER-CIK0000776606")?.filer.status).toBe("no_13f_book");
  });
});
