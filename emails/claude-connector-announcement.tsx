import { Body, Button, Container, Head, Heading, Hr, Html, Img, Link, Preview, Section, Text } from "@react-email/components";
import * as React from "react";
import { BASE_URL, LEGAL_ENTITY, LEGAL_MAILING_ADDRESS, RISKMODELS_WORDMARK_URL } from "./constants";
import { styles } from "./feed-shared";

/** One-time product update to account holders, sent by scripts/send-account-announcement.ts. */
export const CLAUDE_CONNECTOR_SUBJECT = "RiskModels now works inside Claude";
export const CLAUDE_CONNECTOR_URL = "https://claude.ai/directory/connectors/riskmodels";

export const CLAUDE_CONNECTOR_EXAMPLES = [
  "Compare the risk of AAPL, MSFT and NVDA side by side.",
  "How much of MSFT's risk comes from the market, its sector, and the company itself?",
  "How volatile has TSLA been lately compared with the past year?",
];

export const ClaudeConnectorAnnouncementEmail = ({ unsubscribeUrl }: { unsubscribeUrl: string }) => (
  <Html lang="en">
    <Head />
    <Preview>Connect it once, then ask about stock risk in plain English.</Preview>
    <Body style={styles.main}>
      <Container style={styles.container}>
        <Img src={RISKMODELS_WORDMARK_URL} width="162" height="30" alt="RiskModels" style={styles.logo} />
        <Heading style={styles.heading}>RiskModels now works inside Claude</Heading>
        <Text style={styles.paragraph}>Hi,</Text>
        <Text style={styles.paragraph}>
          RiskModels is now listed in Claude&apos;s connector directory. Connect it once, then ask about stock risk in
          plain English and get answers from our data.
        </Text>
        <Section style={{ margin: "0 0 20px" }}>
          <Button style={styles.button} href={CLAUDE_CONNECTOR_URL}>
            Connect RiskModels
          </Button>
        </Section>
        <Text style={styles.paragraph}>
          Sign in with the email address this was sent to, so you use your existing account and balance.
        </Text>
        <Text style={{ ...styles.paragraph, margin: "0 0 8px" }}>
          <strong>Three questions to try</strong>
        </Text>
        {CLAUDE_CONNECTOR_EXAMPLES.map((q) => (
          <Text key={q} style={{ ...styles.paragraph, margin: "0 0 8px", paddingLeft: "12px" }}>
            • {q}
          </Text>
        ))}
        <Text style={{ ...styles.paragraph, margin: "16px 0" }}>
          Questions use your RiskModels balance; comparing three stocks costs about 5 cents. The data is end-of-day, and
          the connector cannot place trades.
        </Text>
        <Text style={styles.paragraph}>Reply and tell me what you asked and whether the answer helped.</Text>
        <Text style={styles.paragraph}>
          Conrad Gann
          <br />
          RiskModels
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
