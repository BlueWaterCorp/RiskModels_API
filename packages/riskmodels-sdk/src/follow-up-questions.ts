/**
 * The one related question a tool answer may carry, as `follow_up_question`.
 *
 * Rules, checked in tests/follow-up-questions.test.ts:
 * - phrased as the user would ask it, and answerable by the tool in `answeredBy`;
 * - filled with identifiers only, never chosen from the result's numbers: "the market share is
 *   high, so ask about a hedge" would imply that a hedge is needed;
 * - no tool name, price, link or advice wording in the text;
 * - no loops. A tool whose answer is the end of the line, such as a hedge, has no entry.
 */
export interface FollowUp {
  answeredBy: string;
  question: (subject?: string) => string;
}

export const FOLLOW_UP_QUESTIONS = {
  riskmodels_get_stock_snapshot: { answeredBy: "riskmodels_hedge", question: hedgeOne },
  riskmodels_decompose: { answeredBy: "riskmodels_hedge", question: hedgeOne },
  riskmodels_compare: {
    answeredBy: "riskmodels_hedge",
    question: () => "How would I hedge a position in one of these stocks?",
  },
} satisfies Record<string, FollowUp>;

function hedgeOne(ticker?: string): string {
  return `How would I hedge a position in ${ticker ?? "this stock"}?`;
}
