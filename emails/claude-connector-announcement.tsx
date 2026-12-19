import { Body, Button, Container, Head, Heading, Hr, Html, Img, Link, Preview, Section, Text } from "@react-email/components";
import * as React from "react";
import { BASE_URL, LEGAL_ENTITY, LEGAL_MAILING_ADDRESS, RISKMODELS_WORDMARK_URL, SUPPORT_EMAIL } from "./constants";
import { styles } from "./feed-shared";

/** One-time product update to account holders, sent by scripts/send-account-announcement.ts. */
export const CLAUDE_CONNECTOR_SUBJECT = "Approved: RiskModels is now in Claude's connector directory";
export const CLAUDE_CONNECTOR_URL = "https://claude.ai/directory/connectors/riskmodels";

export const CLAUDE_CONNECTOR_FIRST_QUESTION = "How should I think about stock risk? Use NVDA as an example.";
export const CLAUDE_CONNECTOR_FOLLOW_UPS = [
  "Explain that as if I'm new to investing.",
  "If NVDA is 10% of my portfolio and falls 20%, what happens?",
  "Which part of that risk could I diversify away?",
];
export const CLAUDE_CONNECTOR_EXAMPLES = [
  "Compare the risk of AAPL, MSFT and NVDA side by side.",
  "How much of MSFT's risk comes from the market, its sector, and the company itself?",
  "How volatile has TSLA been lately compared with the past year?",
];

/** What the recipient can spend: an existing balance, or the starter credit granted when they connect. */
export type AnnouncementCredit = { kind: "balance"; usd: number } | { kind: "on_connect"; usd: number };

/** The recipient's credit to the penny, rounded down; null under $1, when no amount is stated. */
export function creditAmount(credit: AnnouncementCredit): string | null {
  const cents = Math.floor(credit.usd * 100 + 1e-6);
  return cents < 100 ? null : `$${(cents / 100).toFixed(2)}`;
}

const CreditSentence = ({ credit }: { credit: AnnouncementCredit }) => {
  const amount = creditAmount(credit);
  if (!amount) return <>Questions use your RiskModels balance.</>;
  return credit.kind === "on_connect" ? (
    <>
      You get <strong>{amount}</strong> of RiskModels credit when you connect.
    </>
  ) : (
    <>
      You have <strong>{amount}</strong> of RiskModels credit in your account.
    </>
  );
};

const Questions = ({ items }: { items: string[] }) => (
  <>
    {items.map((q) => (
      <Text key={q} style={{ ...styles.paragraph, margin: "0 0 8px", paddingLeft: "12px" }}>
        • {q}
      </Text>
    ))}
  </>
);

export const ClaudeConnectorAnnouncementEmail = ({
  unsubscribeUrl,
  credit,
}: {
  unsubscribeUrl: string;
  credit: AnnouncementCredit;
}) => (
  <Html lang="en">
    <Head />
    <Preview>Ask about stock risk in plain English, using the RiskModels account you already have.</Preview>
    <Body style={styles.main}>
      <Container style={styles.container}>
        <Img src={RISKMODELS_WORDMARK_URL} width="162" height="30" alt="RiskModels" style={styles.logo} />
        <Heading style={styles.heading}>Anthropic approved RiskModels for Claude&apos;s connector directory</Heading>
        <Text style={styles.paragraph}>Hi,</Text>
        <Text style={styles.paragraph}>
          Good news to share: in December, Anthropic reviewed and approved RiskModels for the connector directory in
          Claude, its AI assistant. You already have a RiskModels account, so you can connect it now, ask about stock
          risk in plain English and get answers from our data.
        </Text>
        <Text style={{ ...styles.paragraph, margin: "0 0 8px" }}>A good first question:</Text>
        <Text style={styles.banner}>
          <strong>{CLAUDE_CONNECTOR_FIRST_QUESTION}</strong>
        </Text>
        <Text style={styles.paragraph}>
          <CreditSentence credit={credit} /> Comparing three stocks takes about 5 cents or less from it. After that, the data is
          yours for Claude to work with: ask as many follow-ups on those numbers as you like, at no extra charge from
          us.
        </Text>
        <Section style={{ margin: "0 0 12px" }}>
          <Button style={styles.button} href={CLAUDE_CONNECTOR_URL}>
            Connect RiskModels
          </Button>
        </Section>
        <Text style={styles.paragraph}>
          Sign in with the email address this was sent to, so you use your existing account.
        </Text>
        <Text style={{ ...styles.paragraph, margin: "0 0 8px" }}>
          <strong>Follow-ups to try after the NVDA question</strong>
        </Text>
        <Questions items={CLAUDE_CONNECTOR_FOLLOW_UPS} />
        <Text style={{ ...styles.paragraph, margin: "16px 0 8px" }}>
          <strong>More questions</strong>
        </Text>
        <Questions items={CLAUDE_CONNECTOR_EXAMPLES} />
        <Text style={{ ...styles.paragraph, margin: "16px 0" }}>
          The data is end-of-day, and the connector cannot place trades.
        </Text>
        <Text style={styles.paragraph}>Reply and tell me what you asked and whether the answer helped.</Text>
        <Text style={styles.paragraph}>
          Conrad Gann
          <br />
          RiskModels
          <br />
          <Link href={`mailto:${SUPPORT_EMAIL}`} style={styles.link}>
            {SUPPORT_EMAIL}
          </Link>
        </Text>
        <Hr style={styles.hr} />
        <Text style={styles.small}>
          You are receiving this because you have a RiskModels account. We updated our{" "}
          <Link href={`${BASE_URL}/privacy`} style={styles.link}>
            privacy policy
          </Link>{" "}
          on December 19, 2026 to cover occasional product updates like this one.{" "}
          <Link href={unsubscribeUrl} style={styles.link}>
            Unsubscribe
          </Link>
        </Text>
        <Text style={styles.small}>
          RiskModels is a registered DBA of {LEGAL_ENTITY}, {LEGAL_MAILING_ADDRESS}. Historical, end-of-day data. Not
          investment advice. Claude is a product of Anthropic; the listing is not an endorsement.
        </Text>
      </Container>
    </Body>
  </Html>
);

export default ClaudeConnectorAnnouncementEmail;
