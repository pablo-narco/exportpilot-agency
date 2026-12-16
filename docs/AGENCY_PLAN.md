# Agency Plan — ExportPilot AI (B2B Export Growth Agency)

ExportPilot AI takes SME manufacturers from "local only" to their first foreign B2B buyers. The single source of truth is the **Google Sheet ledger**. Every task, status change, lead, post and chat message is written there, and the Boss Command Center and the PM chat read the same data.

## The 7+1 team

| # | Employee | Responsibilities | Inputs | Outputs | Tools | KPIs | Reports to → hands off to |
|---|---|---|---|---|---|---|---|
| 1 | 🧭 **Aria Novak**, Project Manager / Chief of Staff | Splits Boss goals into sub-tasks, delegates, audits deliverables, keeps the ledger, sends the daily email, answers the Boss in chat | Boss tasks and chat; status updates from all 7 employees | Delegation plans, sub-tasks, ledger rows, daily email, chat answers | Google Sheets and Gmail (Apps Script), dashboard chat | Tasks delegated, on-time rate, blockers resolved, daily reports sent | Boss → all 7 |
| 2 | 🌍 **Marco Lin**, Export Market Researcher | Scores target countries: import demand, growth, competing suppliers | Client product + candidate countries (PM) | Market selection report with a scored table | UN Comtrade API, Claude API (optional) | Market reports, countries scored | PM → Lead Hunter, Compliance, Pricing |
| 3 | 🎯 **Sara Okafor**, B2B Buyer Lead Hunter (Sales) | Finds and qualifies importers, distributors and wholesalers | Target market + product | Leads (company, contact role, country, source, score, status) | OpenStreetMap company data, Leads sheet, Claude API (optional) | **Leads per day**, qualified-lead rate | PM → Outreach |
| 4 | ✉️ **Daniel Reyes**, Outreach & Partnerships Strategist | First-touch email drafts and two follow-ups | Leads, quotes, posts | Outreach sequences | Leads sheet, email templates, Claude API (optional) | Sequences created, leads contacted | PM → Analyst |
| 5 | ✍️ **Lena Petrova**, B2B Content Writer | Writes and publishes LinkedIn posts and catalog copy | Client info, campaign goal | **Published posts** (platform, title, link, time) | Content Hub pages, LinkedIn share link, Claude API (optional) | Posts per day, platforms | PM → Outreach |
| 6 | 📑 **Omar Haddad**, Trade Compliance Specialist | HS heading, certificates, document checklist, tariff portal link | Product + destination country | Compliance pack | Official tariff portals, Claude API (optional) | Compliance packs, holds avoided | PM → Pricing |
| 7 | 💱 **Yuki Tanaka**, Deal Desk / Export Pricing | EXW/FOB/CIF/DAP ladder, currency conversion, margin | Unit cost, volume, destination, duties | Quote sheet | Exchange-rate API, Incoterms calculator, Claude API (optional) | Quotes produced, average margin | PM → Outreach |
| 8 | 📊 **Priya Shah**, Performance Analyst | Monitors throughput, cycle time and blockers; flags bottlenecks | Ledger + KPI data | KPI reports, bottleneck alerts | Agency DB, Sheet ledger, Claude API | KPI reports, bottlenecks flagged | PM → PM |

Agents block themselves when a critical input is missing. For example, Pricing blocks without a unit cost and Compliance blocks without a destination country. The reason is written to the ledger, and the Boss unblocks the task from the task card or the chat.

## Workflow

```mermaid
flowchart TB
  BOSS([Boss]) -- "goals · tasks · chat" --> PM[Aria — Project Manager]
  BOSS -. "direct task to any employee" .-> L
  PM -- delegates --> R[Marco — Market Research]
  PM --> CO[Omar — Compliance]
  PM --> PR[Yuki — Pricing]
  PM --> L[Sara — Lead Hunter]
  PM --> C[Lena — Content]
  R -- top markets --> CO
  CO -- duties --> PR
  R -- target country --> L
  L -- leads --> O[Daniel — Outreach]
  PR -- quotes --> O
  C -- posts --> O
  O --> A[Priya — Analyst]
  A -- "KPIs · bottlenecks" --> PM
  PM -- "ledger rows" --> GS[(Google Sheet ledger)]
  PM -- "daily email" --> MAIL[[Gmail bulletin]]
  GS --> DASH[[Boss Command Center]]
```

**Hand-offs:** Outreach starts only after the Lead Hunter has finished, and the Analyst reviews only after everyone else.

**Task lifecycle:** `Queued` → `In Progress` → `Completed` | `Blocked` → (Boss adds info) → `Queued` …
**PM autopilot:** every morning (09:00) the PM creates one routine task per specialist. When all sub-tasks of a PM task finish, the PM appends an audit note to the parent task.
