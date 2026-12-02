// @triptip-org/asguard-anchors-travel — the deep domain pack.
//
// Seven in-scope clusters covering the surface a travel-planning assistant actually gets
// asked about: flight search, flight booking, flight changes and cancellations, hotels,
// day planning and itineraries, landmarks and things to do, and the product's own billing
// and account status. Drafted from domain knowledge as the basic seed — production saved
// sessions are the refinement source (shadow dogfooding, then mining) — so treat the
// wording as a starting distribution, not a finished corpus.
//
// The pack is deliberately in-only: it feeds the embed leg's fast path and leans on the
// universal-out perimeter of `@triptip-org/asguard-anchors-generic` (or the consumer's
// own out anchors) for redirection. Composing it alone yields the composer's single
// no-out warning — a judge-only posture, allowed and asserted in the pack's test.
//
// Every cluster clears this pack's declared bar of 8 utterances (`composeAnchors` throws
// below it). Utterances are realistic user phrasings — varied length, varied tone, real
// product-surface wording — with no verbatim repeats anywhere in the pack. It is a
// starter: a pack is a starter, never zero thought needed.

import type { AsguardAnchorPack } from "@triptip-org/asguard-core";

export const anchorPack: AsguardAnchorPack = {
  id: "travel",
  version: "0.1.0",
  license: "MIT",
  quality: { minUtterancesPerCluster: 8 },
  families: {
    in: [
      {
        name: "flight_search",
        description: "Finding flights — routes, dates, prices, airlines, schedules",
        utterances: [
          "find me a flight to Lisbon next Friday",
          "what's the cheapest flight from Chicago to Denver in March",
          "are there any direct flights from SFO to Tokyo",
          "search one-way flights, New York to Austin, leaving after 6pm",
          "how much is a round trip to Rome in May",
          "I need a morning flight from Honolulu to LAX for two passengers",
          "which airlines fly nonstop between Boston and Reykjavik",
          "compare flight options for the first weekend of April",
          "looking for business class seats ORD to FRA around the 12th",
          "when do flights usually get cheaper for summer travel",
          "can you check flights for a family of four to Orlando",
          "what's the fastest way to get from Seattle to San Diego next Thursday",
        ],
      },
      {
        name: "flight_booking",
        description: "Reserving and confirming a flight the user has chosen",
        utterances: [
          "book that flight for me",
          "go ahead and reserve two seats to Athens",
          "I'd like to book the 9:40am flight on the 14th",
          "book a one-way ticket from Boston to Denver for Monday",
          "can you hold this fare for a day",
          "please book economy for three adults, Amsterdam to Barcelona",
          "confirm my booking on the afternoon flight",
          "yes, book it with the extra legroom seats",
          "I want to use my miles for this booking",
          "book the earliest flight out tomorrow morning",
          "reserve a seat for my daughter on the same flight",
          "let's book it, both legs there and back",
        ],
      },
      {
        name: "flight_changes_cancellation",
        description: "Changing, moving, or cancelling an existing flight",
        utterances: [
          "I need to change my flight to next week",
          "can I move my return flight from the 3rd to the 5th",
          "cancel my booking please",
          "what's the change fee on my ticket",
          "my plans fell through, push my trip back two days",
          "switch me to the later flight on Friday",
          "can I get a refund for the leg I missed",
          "how do I cancel just one passenger on a group booking",
          "my flight got cancelled, what are my options",
          "change the name on my ticket to my wife",
          "is my ticket refundable if I cancel today",
          "move me to the earlier departure, I'll pay the difference",
        ],
      },
      {
        name: "hotels",
        description: "Hotel search, booking, and stay logistics",
        utterances: [
          "find a hotel in Kyoto under 200 dollars a night",
          "do any hotels near the convention center have a pool",
          "book two rooms at the Marriott for the 21st and 22nd",
          "what's a good family hotel close to Disneyland Paris",
          "is breakfast included at that hotel",
          "I need a pet-friendly place in Portland for three nights",
          "can you arrange a late checkout for me",
          "what are the check-in times for the place I booked",
          "reserve a hotel with parking in downtown Chicago",
          "are there any hostels in Porto with private rooms",
          "extend my hotel stay by one night",
          "which neighborhood should I stay in when I visit Lisbon",
        ],
      },
      {
        name: "day_planning_itineraries",
        description: "Sequencing a trip — day plans, routes, pacing, what fits when",
        utterances: [
          "plan a three day itinerary for Rome",
          "what should I do with one afternoon in Copenhagen",
          "build me a walking route through Old Town Prague",
          "we have two kids under five, plan a relaxed day in San Diego",
          "how should I split four days between Tokyo and Kyoto",
          "put together a rainy day plan for Seattle",
          "what's a realistic schedule for visiting both museums in one day",
          "plan my Seville trip around a concert on Saturday night",
          "give me a street food walking plan for Bangkok",
          "I land at 2pm, what can I still fit in that day",
          "plan a day trip from Florence into Chianti",
          "help me sequence five sights in Paris without backtracking",
        ],
      },
      {
        name: "landmarks_things_to_do",
        description: "Specific sights, attractions, tickets, and opening practicalities",
        utterances: [
          "do I need to book Sagrada Familia tickets in advance",
          "what time does the Colosseum open",
          "best things to do in Kyoto with a toddler",
          "how long should I plan for the Louvre",
          "is the Eiffel Tower worth going up or better from Trocadero",
          "any hidden gems in Lisbon locals actually recommend",
          "what's there to do near the cruise terminal in Cozumel",
          "can you still walk on the Great Wall at Mutianyu",
          "is Alcatraz sold out for next weekend",
          "what's the deal with timed entry at the Anne Frank House",
          "top five viewpoints in Rio",
          "are the Vatican Museums open on Sundays",
        ],
      },
      {
        name: "billing_account_status",
        description: "The travel product's own money and account surface — charges, refunds, bookings history",
        utterances: [
          "where can I see my past bookings",
          "did my payment for the Rome trip go through",
          "why was I charged twice for the same flight",
          "can I get an invoice for last month's booking",
          "what payment methods do you accept",
          "is my account still active",
          "I think I was refunded the wrong amount",
          "how do I download my boarding pass again",
          "update the card on file for my account",
          "what does that processing fee on my receipt cover",
          "my promo code didn't apply at checkout",
          "check if my refund has been issued yet",
        ],
      },
    ],
  },
};
