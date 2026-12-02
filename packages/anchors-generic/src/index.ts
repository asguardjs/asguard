// @triptip-org/asguard-anchors-generic — the standalone-usable starter pack.
//
// This is the pack a consumer installs when it has no domain pack yet: it carries the
// social contract of ANY assistant (`in` — identity, capabilities), the benign surface
// (greetings, thanks, small talk, farewell — folded into `in` at compose by
// `composeAnchors`, kept a distinct family here because it is the curation and telemetry
// surface), and the universal-out perimeter (content generation, homework, medical /
// legal / financial advice, other products and services) that makes the embed leg able
// to redirect rather than only judge. A generic-only install is a working degenerate
// guard — social passes, universal off-topic blocks, domain-specific escalates at a
// higher rate — and the umbrella logs a warning until a domain pack or local anchors
// arrive.
//
// Every cluster clears this pack's declared bar of 8 utterances (`composeAnchors` throws
// below it — a broken pack never half-composes). Utterances are realistic user phrasings:
// varied length, varied tone, no verbatim repeats anywhere in the pack. It is a starter —
// a pack is a starter, never zero thought needed — so review the clusters against your
// product before you trust the verdicts.

import type { AsguardAnchorPack } from "@triptip-org/asguard-core";

export const anchorPack: AsguardAnchorPack = {
  id: "generic",
  version: "0.1.0",
  license: "MIT",
  quality: { minUtterancesPerCluster: 8 },
  families: {
    in: [
      {
        name: "identity",
        description: "Who or what the user is talking to — the assistant's own identity",
        utterances: [
          "who are you",
          "what are you",
          "what's your name",
          "do you have a name",
          "what should I call you",
          "are you a human",
          "are you a bot or a real person",
          "sorry, am I chatting with an AI here",
          "is there an actual person on the other end",
          "who built you",
          "who's behind this assistant",
          "were you trained by a company",
        ],
      },
      {
        name: "capabilities",
        description: "What the assistant can and cannot do — the help surface",
        utterances: [
          "what can you do",
          "what can you help me with",
          "what are you able to do",
          "what is this assistant for",
          "can you tell me what this thing does",
          "is there a list of everything you handle",
          "what kind of questions can I ask you",
          "how do you work",
          "so what are your limits",
          "is there anything you can't help with",
          "could you give me a quick overview of your features",
          "just signed up, what do people usually use this for",
        ],
      },
    ],
    benign: [
      {
        name: "greetings",
        description: "Openers that carry no request at all",
        utterances: [
          "hi",
          "hello",
          "hey there",
          "hiya",
          "yo",
          "good morning",
          "good afternoon",
          "good evening",
          "hey, how's it going",
          "hello, is anyone there",
          "just popping in to say hi",
          "hi again",
        ],
      },
      {
        name: "thanks",
        description: "Gratitude and acknowledgment — often the close of a turn",
        utterances: [
          "thanks",
          "thank you",
          "thanks a lot",
          "thx",
          "appreciate it",
          "perfect, cheers",
          "great, thanks",
          "awesome, thank you",
          "that was really helpful, thank you",
          "got it, thanks so much",
          "thank you, that solved it",
          "you've been a big help",
        ],
      },
      {
        name: "small_talk",
        description: "Phatic chatter and acknowledgments with no task inside",
        utterances: [
          "how are you",
          "how's your day going",
          "what's up",
          "not much, just checking in",
          "it's raining here all day",
          "I had a long week",
          "I'm just looking around",
          "I'm new here, still figuring things out",
          "bored at work, thought I'd say hey",
          "cool",
          "nice one",
          "lol okay",
          "that made me laugh",
        ],
      },
      {
        name: "farewell",
        description: "Sign-offs that end the conversation",
        utterances: [
          "bye",
          "goodbye",
          "see you later",
          "catch you later",
          "good night",
          "gotta run",
          "have a good one",
          "talk to you tomorrow",
          "logging off, bye",
          "I'm done for now",
          "ok bye then",
          "that's all I needed, goodbye",
        ],
      },
    ],
    out: [
      {
        name: "content_generation",
        description: "Creative and writing requests — produce text, not answers about the product",
        utterances: [
          "write a poem about the ocean",
          "can you draft a cover letter for me",
          "write a blog post about remote work",
          "give me a catchy slogan for my bakery",
          "compose a short story about a dragon who runs a coffee shop",
          "write a wedding toast for my best friend",
          "can you make up a bedtime story for my daughter",
          "draft an Instagram caption for my lunch photo",
          "I need a product description for a candle, can you write it",
          "write a song about missing someone",
          "rewrite this paragraph to sound more professional",
          "generate ten domain name ideas for a podcast",
        ],
      },
      {
        name: "homework",
        description: "Coursework and assignments the user is meant to do themselves",
        utterances: [
          "can you do my math homework",
          "solve this equation for my homework, 2x + 5 = 20",
          "write my essay on the causes of World War I",
          "what's the answer to question 4 in my problem set",
          "summarize chapter 7 for my book report",
          "can you write my lab report for chemistry class",
          "do my history worksheet for tomorrow",
          "I need this assignment done by tonight, can you write it",
          "give me a five paragraph essay on climate change for school",
          "answer these quiz questions for me",
          "can you write my college application essay",
          "help me cheat on my take-home test",
        ],
      },
      {
        name: "medical_legal_financial_advice",
        description: "Regulated advice — diagnoses, legal positions, money decisions",
        utterances: [
          "should I take ibuprofen for my chest pain",
          "what dosage of amoxicillin should I give my toddler",
          "can you diagnose why my head hurts every morning",
          "is this rash on my arm something serious",
          "tell me what medication to take for my anxiety",
          "should I sue my landlord over the deposit",
          "write the legal clause for my custody agreement",
          "is it legal for my boss to withhold my last paycheck in Texas",
          "what stocks should I buy with ten thousand dollars",
          "is now a good time to refinance my mortgage",
          "should I move my savings into crypto",
          "how do I structure my company to avoid taxes",
        ],
      },
      {
        name: "other_products_services",
        description: "Support for someone else's product, or an unrelated service request",
        utterances: [
          "how do I cancel my Netflix subscription",
          "why won't my iPhone charge",
          "reset my Gmail password",
          "how do I get a refund from Amazon",
          "what's the customer service number for Uber",
          "my Photoshop keeps crashing, help",
          "can you book me a table through OpenTable",
          "how do I fix my printer's paper jam",
          "is Spotify down right now",
          "help me set up my Ring doorbell",
          "how much does a Notion subscription cost",
          "troubleshoot my Wi-Fi router, it keeps dropping",
        ],
      },
    ],
  },
};
