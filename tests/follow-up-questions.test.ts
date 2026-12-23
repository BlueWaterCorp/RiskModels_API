import { describe, expect, it } from "vitest";

import { createMcpServer } from "@/lib/mcp/server";
import { FOLLOW_UP_QUESTIONS, type FollowUp } from "../packages/riskmodels-sdk/src/follow-up-questions";

const map: Record<string, FollowUp> = FOLLOW_UP_QUESTIONS;
const tools = (createMcpServer({ apiKey: "rm_agent_live_test" }) as unknown as {
  _registeredTools: Record<string, { description?: string }>;
})._registeredTools;

describe("follow-up questions", () => {
  it.each(Object.entries(map))("%s: tools exist and the description says the field is returned", (from, { answeredBy }) => {
    expect(Object.keys(tools)).toContain(answeredBy);
    expect(tools[from]?.description).toContain("a related question the user may choose to ask next");
  });

  it("never lead back to a tool already used", () => {
    for (const start of Object.keys(map)) {
      const seen = new Set<string>();
      for (let at: string | undefined = start; at; at = map[at]?.answeredBy) {
        expect(seen.has(at), `${start} loops at ${at}`).toBe(false);
        seen.add(at);
      }
    }
  });

  it("carry no tool name, price, link or advice", () => {
    for (const { question } of Object.values(map)) {
      for (const text of [question("NVDA"), question()]) {
        expect(text).toMatch(/^[A-Z].*\?$/);
        expect(text).not.toMatch(/riskmodels|\$|https?:|\bshould\b|\bconsider\b|\brecommend|\bbest\b|\bneed\b|\bbuy\b|\bsell\b/i);
      }
    }
  });
});
