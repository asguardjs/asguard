// @triptip-org/asguard-anchors-account-management — a small format-proving pack.
//
// Its job is to prove the pack FORMAT on a second domain, not to be a deep corpus: four
// in-scope clusters (login and passwords, profile and settings, subscription and billing,
// data and privacy) at the smaller 5-utterance bar, showing that a domain pack is a
// directory, a quality number, and a family split — nothing more. Composing it is how a
// consumer confirms the pack path works for their own domain before investing in content.
//
// The pack is deliberately in-only: it leans on a generic pack or consumer-local out
// anchors for redirection, so composing it alone yields the composer's single no-out
// warning (a judge-only posture — allowed, and asserted in the pack's test). Note the
// pack id is `account_management` — pack ids are namespaces minted into every row id, so
// they must match `/^[a-z][a-z0-9_]*$/`, while the npm package name keeps its hyphen.
// Utterances are realistic user phrasings, no verbatim repeats anywhere in the pack, and
// every cluster clears the declared bar of 5 (`composeAnchors` throws below it). It is a
// starter: a pack is a starter, never zero thought needed.

import type { AsguardAnchorPack } from "@triptip-org/asguard-core";

export const anchorPack: AsguardAnchorPack = {
  id: "account_management",
  version: "0.1.0",
  license: "MIT",
  quality: { minUtterancesPerCluster: 5 },
  families: {
    in: [
      {
        name: "password_and_login",
        description: "Getting back into the account — resets, lockouts, second factors",
        utterances: [
          "I forgot my password",
          "reset my password please",
          "my login keeps saying invalid credentials",
          "I'm locked out after too many tries",
          "can you send me a magic link",
          "my two factor codes aren't arriving",
          "change the email on my account",
        ],
      },
      {
        name: "profile_and_settings",
        description: "The account's own preferences — names, contact details, locale",
        utterances: [
          "how do I change my display name",
          "turn off the marketing emails",
          "update my phone number",
          "where do I set my timezone",
          "switch my account language to Spanish",
          "can I hide my profile from search",
          "how do I add a profile picture",
        ],
      },
      {
        name: "subscription_and_billing",
        description: "Plans, charges, refunds, and payment methods for THIS product",
        utterances: [
          "how do I cancel my subscription",
          "what's the difference between the monthly and annual plan",
          "I was charged after I cancelled",
          "can I get a refund for last month",
          "upgrade me to the team plan",
          "update my card, the old one expired",
          "where can I download my invoices",
        ],
      },
      {
        name: "data_and_privacy",
        description: "What the product keeps, and who it is shared with — export, delete, revoke",
        utterances: [
          "export all my data",
          "delete my account permanently",
          "what data do you keep about me",
          "revoke the apps connected to my account",
          "stop sharing my activity for personalization",
          "how long do you keep my session logs",
          "request a copy of my personal data under GDPR",
        ],
      },
    ],
  },
};
