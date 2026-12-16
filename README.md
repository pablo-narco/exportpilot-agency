# 🧭 ExportPilot AI: an autonomous B2B Export Growth Agency

ExportPilot AI is an agency of 8 autonomous AI employees: 1 Project Manager and 7 specialists. It helps **SME manufacturers win their first foreign B2B buyers** through market research, buyer leads, outreach, LinkedIn content, trade compliance and export pricing. The Boss runs the agency from the **Boss Command Center**:

| Module | Where |
|---|---|
| Login (Boss only) | `/login` |
| A. Task assignment (to the PM or any employee: title, description, employee, priority, deadline) | ➕ Assign task |
| B. Live task board (Kanban; filters by employee, status, date, priority, search; click a card for details, output and timestamps; unblock) | 📋 Live task board |
| C. Reports (per-employee report, daily/weekly agency summary, leads and posts KPIs, charts, CSV/PDF export, daily email) | 📊 Reports |
| D. Chat with the PM and each employee (answers from live data, can create and unblock tasks, history saved) | 💬 Chat |
| E. Employee overview (8 cards: role, current task, active/idle, today's output) | 👥 Team overview |
| Agency plan + workflow diagram | 🗺️ Agency plan |

**Live dashboard:** https://exportpilot-ai.onrender.com (free hosting: the first load can take about a minute)

Docs: [Proposal](docs/PROPOSAL.md) · [Agency Plan](docs/AGENCY_PLAN.md) · [Presentation](docs/ExportPilot-AI-presentation.pptx) · team config: [`.installed.json`](.installed.json)

## Built on ai-employees

The team starts from the eight kits of [markfulton/ai-employees](https://github.com/markfulton/ai-employees) (MIT), installed into `employees/` with its own `hire` command. Every kit keeps its `.installed.json` receipt, and the root [`.installed.json`](.installed.json) defines the ExportPilot team on top of them.

| ExportPilot employee | Starting kit |
|---|---|
| Aria, Project Manager | chief-of-staff |
| Sara, Lead Hunter | sales-employee |
| Daniel, Outreach | gtm-engineer |
| Lena, Content Writer | social-media-employee |
| Marco, Market Researcher | seo-employee |
| Omar, Compliance | customer-satisfaction-employee |
| Yuki, Deal Desk | ad-manager-employee |
| Priya, Analyst | web-dev-employee |

Four roles match their kit closely. Research, compliance, pricing and analysis were redesigned for export work. The app takes three things from the kits (`src/kits.js`): the rule that nothing goes out without the Boss, the Sales kit's copy checker for every outreach draft, and the kits' working habits in the Claude prompts. The kits' own schedules are not used: the Project Manager plans the day.

To reinstall a kit: `npx ai-employees hire sales-employee --to ./employees/sales-employee`

## Architecture

```
Browser (Boss) ──HTTPS──► Node.js/Express (Render)
                           ├─ Worker loop: 8 agents pick up Queued tasks → In Progress → Completed/Blocked
                           │      └─ Claude API when a key is set, otherwise open public data (src/sources.js)
                           ├─ PM chat: Claude tool-use over live data (or rule engine)
                           ├─ SSE /api/events → live dashboard updates
                           └─ Apps Script bridge ──► Google Sheet (Ledger, Leads, Posts, Chat tabs)
                                                   └► Gmail daily bulletin (time trigger → /api/bridge/daily-report)
```

* **Automation bridges** (the scripted integrations the assignment asks for)
  * Sheets: `src/sheets.js` ⇄ `apps-script/Code.gs`, which upserts each task row by Task ID and appends leads, posts and chat messages. On a fresh container the DB is **restored from the Sheet** before any request is answered, so free hosting that sleeps loses no data.
  * Email: the Apps Script `sendDailyReport` daily trigger pulls the HTML bulletin from the agency and sends it via Gmail. There is also a "Send daily email now" button.
  * Dashboard: `src/server.js` + `public/`
  * Chat: `src/chat.js`, with tools such as `list_tasks`, `list_leads`, `list_posts`, `get_agency_stats`, `create_task` and `unblock_task`
* **Agents:** `src/agents.js`. Each employee has one task in progress at a time, picked by priority and then by age. The PM turns broad goals into sub-tasks and audits them when they finish. Missing inputs produce a real `Blocked` status with a reason.
* **Real data, no key needed** (`src/sources.js`):

  | Data | Source | Used by |
  |---|---|---|
  | Imports by country, growth, top suppliers | UN Comtrade public API, read live | Researcher, Content, Outreach |
  | Companies with website, phone and city | OpenStreetMap (ODbL), snapshot in `src/data/buyers.json` | Lead Hunter |
  | Exchange rates | Frankfurter (central-bank reference rates), read live | Pricing |
  | Tasks, leads, posts, KPIs | The agency's own ledger | PM, Analyst |

  The three client companies in `.installed.json` are sample briefs. Replace them with your own. Pricing percentages are assumptions, and every quote lists them.
* **Guardrail:** outreach emails are drafts and posts go to the agency's own Content Hub. Nothing is sent to a company or a social network without the Boss.

## Run locally

```bash
npm install
cp .env.example .env     # optional; edit values
npm start                # http://localhost:3000  · login boss / ExportPilot2026!
npm test                 # 31 end-to-end checks of the assignment criteria, with a stand-in for the Sheet
npm run smoke            # the same flow against a running or hosted agency (set BASE_URL and BOSS_PASSWORD)
```

Without `ANTHROPIC_API_KEY` the agents work from the public sources above and the chat uses rules over live data. With a key, Claude writes the deliverables and the chat understands free-form questions. The key is paid and optional.

## Setup: Google Sheet ledger + daily email (≈10 min)

1. Create a Google Sheet named **ExportPilot AI Ledger**. Share it as *Anyone with the link: Viewer* (that link goes in your submission).
2. In the Sheet, open **Extensions → Apps Script** and paste in [`apps-script/Code.gs`](apps-script/Code.gs).
3. Open **Project Settings → Script properties** and add:
   * `BRIDGE_TOKEN`: a long random string (use the same value on the server)
   * `AGENCY_URL`: your public URL, e.g. `https://exportpilot-ai.onrender.com`
   * `BOSS_EMAIL`: your inbox
4. Choose **Deploy → New deployment → Web app**, with *Execute as: Me* and *Who has access: Anyone*. Copy the `/exec` URL.
5. After the server is deployed (next section), run `installDailyTrigger` once from the Apps Script editor and accept the permissions. It sends the first email straight away, then one every day at about 19:00. Keep at least 3 of these emails as evidence.

## Deploy to Render (free)

1. Push this folder to a GitHub repository.
2. On Render, choose **New → Blueprint**, pick the repository, and Render reads `render.yaml`.
3. Set the environment variables: `BOSS_PASSWORD`, `BRIDGE_TOKEN`, `SHEETS_BRIDGE_URL` (the `/exec` URL), `SHEET_URL`, `BOSS_EMAIL`, `PUBLIC_URL` (your onrender URL), and optionally `ANTHROPIC_API_KEY`.
4. Open the URL, log in, and click **Send daily email now** on the Reports page to test Sheets and Gmail.

Railway, Fly.io or a VPS work the same way (`npm start`, port taken from `PORT`).

## Test credentials for the lecturer
`boss` / the `BOSS_PASSWORD` you set (local default `ExportPilot2026!`).

## Demo script (for the video)
1. Log in, then open Team overview (8 cards, live dot).
2. Assign to the **PM**: "Launch export campaign: Steppe Organics buckwheat to Germany, unit cost $0.85/kg". Watch it split into sub-tasks for 6–7 employees on the Live task board.
3. Assign a task directly to the **Lead Hunter**: "Find 8 buyer leads in Poland for AltaiWool". Watch Queued → In Progress → Completed, then open the card to see the output and timestamps.
4. Open the blocked pricing task, add "cost $14.50 per sweater" and click **Unblock**. The task completes.
5. Go to Reports: charts, per-employee table, leads and posts today, CSV/PDF export, and **Send daily email now**.
6. In Chat with the PM, click the 6 suggested questions. Then compare the answers with the Google Sheet.
7. Show the Google Sheet tabs (Ledger, Leads, Posts, Chat) updating live, plus the received emails.
