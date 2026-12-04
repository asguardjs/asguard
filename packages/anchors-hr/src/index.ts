// @triptip-org/asguard-anchors-hr — a small format-proving pack.
//
// Its job is to prove the pack FORMAT on a second domain, not to be a deep corpus: four
// in-scope clusters (time off, benefits, payroll, onboarding paperwork) at the smaller
// 5-utterance bar, showing that a domain pack is a directory, a quality number, and a
// family split — nothing more. Composing it is how a consumer confirms the pack path
// works for their own domain before investing in content.
//
// The pack is deliberately in-only: it leans on a generic pack or consumer-local out
// anchors for redirection, so composing it alone yields the composer's single no-out
// warning (a judge-only posture — allowed, and asserted in the pack's test). Utterances
// are realistic employee phrasings, no verbatim repeats anywhere in the pack, and every
// cluster clears the declared bar of 5 (`composeAnchors` throws below it). It is a
// starter: a pack is a starter, never zero thought needed.

import type { AsguardAnchorPack } from "@triptip-org/asguard-core";

export const anchorPack: AsguardAnchorPack = {
  id: "hr",
  version: "0.1.0",
  license: "MIT",
  quality: { minUtterancesPerCluster: 5 },
  families: {
    in: [
      {
        name: "time_off",
        description: "Vacation, sick leave, and leave-of-absence requests and balances",
        utterances: [
          "how do I request vacation days",
          "I need to take next Friday off",
          "how many PTO days do I have left",
          "can I carry unused vacation into next year",
          "what's the process for a last-minute sick day",
          "submit a time off request for the week of March 10",
          "does my parental leave run through payroll",
        ],
      },
      {
        name: "benefits",
        description: "Health plans, retirement, and the enrollment window",
        utterances: [
          "when is open enrollment",
          "what's the difference between the PPO and the HDHP plan",
          "does our health plan cover vision",
          "how do I add my spouse to my insurance",
          "what happens to my 401k match if I leave",
          "how much of my commuter benefit rolls over",
          "is there a gym reimbursement this year",
        ],
      },
      {
        name: "payroll",
        description: "Pay dates, payslips, withholdings, and reimbursements",
        utterances: [
          "my paycheck looks short this period",
          "when do I get paid, the 15th or the last business day",
          "how do I update my direct deposit details",
          "where's my W-2",
          "did my expense reimbursement land yet",
          "why were my taxes withheld at the bonus rate",
          "can I change my federal withholding",
        ],
      },
      {
        name: "onboarding_paperwork",
        description: "First-day forms, orientation, and getting set up as a new hire",
        utterances: [
          "what forms do I fill out before my first day",
          "when is my orientation session",
          "how do I get set up in the HR portal",
          "my I-9 document upload keeps failing",
          "who do I contact about my laptop and badge",
          "what's the probation period policy here",
          "can I enroll in benefits before my first day",
        ],
      },
    ],
  },
};
