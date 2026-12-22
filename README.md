# MinHome

Internal tool for tracking real-estate transactions and the
source-of-truth around them. Coordinators use MinHome to manage
transactions through their lifecycle: from initial address capture
through closing, with structured fields edited as facts are confirmed.

MinHome serves multiple brokerage customers. Every transaction belongs
to a customer, and each customer has its own set of task definitions —
the rules that fire when source-of-truth fields change. Seeding creates
three customers with transactions and rules to poke at.

## Stack

- BE: Express, TypeScript, Mongoose
- FE: Vite, React, TypeScript, MUI
- Storage: MongoDB

## Setup

    docker compose up -d
    cp server/.env.example server/.env
    cp web/.env.example web/.env
    cd server && npm install && npm run seed && npm run dev
    # in another terminal:
    cd web && npm install && npm run dev

The API is at http://localhost:4000, the web app at http://localhost:5173.

## Project structure

- `server/` — Express API + Mongoose models + service layer
- `web/` — React app
- `docker-compose.yml` — local infra

## Running tests

    cd server && npm test

Tests run against the Mongo container; they use a separate `minhome-test`
database that's wiped per test file.

## Common tasks

    npm run seed              # reseed the database
    npm run dev               # starts both server and web
    npm run docker:up         # docker compose up -d
    npm run docker:down       # docker compose down

## Self-serve rules (task definitions)

Customer admins manage their own rules through the API. Scope requests to a
customer with the `x-customer-id` header. This is trust-based scoping, not
authentication.

    # what fields, operators, actions and limits exist
    curl localhost:4000/api/task-definitions/meta

    # create: flag when earnest money is under 5% of price
    curl -X POST localhost:4000/api/task-definitions \
      -H "x-customer-id: <id>" -H "content-type: application/json" \
      -d '{"name":"Low earnest money","watchedKeys":["earnestMoneyAmount","purchasePrice"],
           "predicates":[{"key":"earnestMoneyAmount","op":"lt","value":{"field":"purchasePrice","factor":0.05}}],
           "actions":[{"type":"setFlag","config":{"flagName":"lowEarnestMoney","value":true}}]}'

    # tweak / disable / delete
    curl -X PATCH  localhost:4000/api/task-definitions/<ruleId> -H "x-customer-id: <id>" -H "content-type: application/json" -d '{"enabled":false}'
    curl -X DELETE localhost:4000/api/task-definitions/<ruleId> -H "x-customer-id: <id>"

    # test predicates against a real transaction without firing anything
    curl -X POST localhost:4000/api/task-definitions/dry-run -H "x-customer-id: <id>" -H "content-type: application/json" \
      -d '{"transactionId":"<txnId>","predicates":[{"key":"inspectionStatus","op":"eq","value":"failed"}]}'

### What admins can and cannot do

- The vocabulary is fixed: four actions (`sendEmail`, `setFlag`, `createNote`,
  `setField`) and the per-field-type operators listed by `/meta`. A request that
  needs a new operator or action still needs an engineer. This is deliberate:
  open-ended rules would not be safe.
- Predicates are ANDed. There is no OR; use `in [fha, va]` or two rules.
- Limits: see `limits` in `/meta` (including 100 rules per customer).
  Invalid rules, rules that watch what they set, and rule loops are rejected.
- Rules fire when a watched field is edited. Time passing is not an event:
  "closing in under 7 days" is evaluated when `closingDate` or
  `inspectionStatus` changes, not as the days tick by. No scheduler exists.

### Spec interpretations in the seeded rules

- Harbor & Main "closing soon": fires for closing dates 0 to 6 days away.
  Already-past dates do not fire.
- Pacific Crest failed inspection: triggered by the inspection failing, so a
  later change to FHA/VA on an already-failed deal does not email.
- Email recipients ("email us") are placeholders in `server/src/scripts/seedRules.ts`.
  Ops must supply real addresses (edit there, or PATCH the rule).
