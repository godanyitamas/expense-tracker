# Revolut expense tracker — project context

Last updated: 6 Dec 2026. Update this file whenever something structural changes.

## Goal and principles
Automatic, phone-first tracker of Revolut spending. Free, simple, "design once and leave it". The Google Sheet is the single source of truth; dashboards only display it. Later: add an IBKR investments view (official IBKR connector exists in Claude).

## Architecture
0. **Banks:** Revolut (since 1 Nov 2026) and, prepared but not yet connected, American Express France (Enable Banking lists "American Express", FR, personal and business, 180-day consent, not beta; card received 6 Nov 2026). Each bank has its own consent in its own script property (`SESSION` = Revolut, `SESSION_AMEX` = Amex; see `BANKS` in Code.gs).
1. **Revolut → Enable Banking** (PSD2 aggregator, free "restricted production" mode for own accounts). App name "Expense tracker", Revolut listed under FR, consent max 180 days. Current consent given 1 Nov 2026, so it expires around end of April 2027.
2. **Google Apps Script** bound to the sheet. Daily time trigger runs `dailyRun` at about 6–7 am: syncs booked transactions (pending ones skipped), applies rules, emails renewal reminders 7/3/1 days before consent expiry.
3. **Google Sheet** "Revolut expenses": ID `1s-tz6vRSG-ff2VsANsgPcEq8bDonAoK7KTt3clU2Ve0`.
4. **Dashboards:**
   - Primary: Apps Script web app (`/exec` URL, access "Only myself"), served from `Dashboard.html`, saved to the phone home screen. Reads ChartData on each open.
   - Backup: Claude-hosted dashboard artifact "My spending" (https://claude.ai/artifact/AHZTa8mGcPACrAg2gYYg3L), reads the sheet via the Google Sheets connector.
   - In-sheet: "Overview" tab (styled cards and charts).

Script properties: `EB_APP_ID`, `EB_PRIVATE_KEY`, `REDIRECT_URL` (the `/exec` URL, also registered in Enable Banking), optional `EB_COUNTRY`; the script also stores `SESSION` (Revolut), `SESSION_AMEX`, `LAST_SYNC`, `AUTH_*`.

## Web app routes (`doGet`)
- `/exec` → dashboard
- `/exec?connect=1` → "Connect Revolut" (consent renewal; emails link here)
- `/exec?connect=amex` → "Connect Amex" (same flow; `AUTH_BANK` remembers which bank the callback is for)
- `/exec?code=…&state=…` → Enable Banking callback, then an immediate sync

## Sheet tabs
- **Transactions:** A Key (hidden, `accountUid:txId`), B Date, C Amount (signed, negative = out), D Currency, E Merchant, F Description, G Category, H Account, I Loaded at. Sorted newest first.
- **Rules:** "avanade" → Salary is the first rule. "Merchant contains" → Category. First match wins, so order matters (specific rules above general ones). Matching is case-, accent- and punctuation-insensitive and must start at a word boundary. Credits with no rule become "Income"; debits with no rule become "Uncategorized".
- **ChartData** (hidden, all formulas): A1:C13 last 12 months totals; E:L top-7 categories × month; N:O last full month by category; Q:T category breakdown (this month / last month / 6-month avg); V1:X200 month × category long table; AA1:AE600 spending transactions for the last 12 months (id, date, merchant, category, amount). Both dashboards depend on V:X and AA:AE, and the HTML dashboard also uses A:C.
- **Salary:** A month (budget month), B salary in EUR, C source; E1:F2 hold a fixed HUF→EUR rate (0.002735017, Google Finance on 2 Nov 2026) and 560,000 HUF. Jan–Mar 2026 = estimate (560,000 HUF × fixed rate). From Apr 2026 B is a formula summing Transactions rows with category "Salary": paid on day 1–15 counts for that month, after the 15th for the next month. Rows run to Dec 2027; extend them after that. The HTML dashboard reads this tab (`getDashboardData_` → `salary`).
- **Balances:** written by every sync (`saveBalances_`), overwritten each time: one row per account and balance type as Enable Banking reports it (Account, Type, Amount, Currency, Reference date, Fetched at, Raw JSON); an account whose balance request fails gets an ERROR row. The dashboard's "Right now" card reads it.
- **Pending:** written by every sync, overwritten each time: the transactions the banks report as pending (same columns as Transactions B:H). They never go to Transactions until booked; a purchase leaves this list in the sync that books it.
- **Overview:** styled sheet dashboard and charts built on ChartData.
- **Details:** the old dashboard (renamed). Budgets formulas reference `Details!$B$1`.
- **Budgets:** categories listed, no budgets set (not wanted for now).

## Spending rules (applied in every ChartData formula)
- EUR only (no HUF pocket synced).
- Category "Transfers" is excluded: own top-ups (Google Pay top-up), pocket moves ("To EUR…", "Exchanged to EUR"), money from/to Katia (girlfriend) directly.
- **Saved** (added 6 Dec 2026): money moved to the Points pocket ("To EUR Points pocket"; withdrawals "From EUR Points pocket" count negative). Rules "to eur points pocket" / "from eur points pocket" → Saved sit above "to eur" (first match wins). Saved is excluded from spending like Transfers: every spending formula (ChartData C2, E1, N2, Q2, AA2; Details A3, E3; `buildDashboard_`) has `G <> 'Saved'` / `"<>Saved"` next to the Transfers filter. **Add it to any new spending formula.** ChartData D2:D13 = net saved per budget month (−sum of Saved rows), using the salary rule: a move on day 1–15 counts for that month, after the 15th for the next month (savings come out of the salary, which is paid at the end of the month for the next month's budget; e.g. the 28 Nov 2026 move counts for December). Spending stays by calendar month; `getDashboardData_` returns it as `months[].saved`, and the dashboard shows a "Saved in <month>" tile (with the 12-month total) between Spent and Biggest category. The Claude categorizer never proposes Saved. Saving counts from Dec 2026: the 28 Nov move (€2,000, December's saving) was re-tagged Saved by hand; the Jan and Feb 2026 moves (€2,500 each) stay Transfers on purpose (hand-set, so `recategorizeAll` would wrongly turn them into Saved).
- **Salary** (category "Salary", credits, so never counted as spending): Accenture Hungary until Oct 2026, paid by the 10th to OTP and moved to Revolut as "Google Pay Top-Up by *4749" (one per month, 6th–10th, Apr–Oct 2026 tagged by hand; extra top-ups in the same month stay Transfers). Avanade France from 28 Oct 2026, paid at the end of the month for the next month's budget, tagged by the "avanade" rule. The HUF Revolut account is not synced, so Jan–Mar 2026 salary is an estimate.
- Payments made **from the joint account** (account label contains "KATIA OUTAYEB") are excluded. The monthly €800 personal → joint transfer counts as **Shared household** and covers rent, utilities, cat food and other mutual costs.
- Uber Eats and Deliveroo → "Delivery (food & groceries)" (used for both restaurants and groceries).
- Switzerland (Aug 2026) and Andalusia (Mar–Apr 2026) trip merchants → Travel.
- Peter Herbai → Subscriptions (Spotify family share).
- Remaining small Uncategorized items: deliberately left as is.

## Code.gs key functions
`setup`, `dailyRun`, `activeBanks_`, `syncTransactions`, `applyRules_(force)`, `recategorizeAll`, `onEdit` (fixing an "Uncategorized" row by hand creates a rule for that merchant), `doGet`, `dashboardPage_`, `getDashboardData_`, `startAuth_`, `finishAuth_`, `eb_`, `jwt_`, `normalizePem_`, `norm_`, `categorize_`, `listRevolut`, `testConnection`.

## Gotchas
- **Never re-run `setup`:** it rebuilds Details/Budgets from the old template and would undo the hand-edited formulas. (Exception: re-creating a missing trigger, and then fix formulas after.)
- `recategorizeAll` overwrites every category, including manual fixes. That includes the 7 hand-tagged salary top-ups (Apr–Oct 2026), which would go back to Transfers.
- Claude's Google Sheets connector can edit the sheet but **not** Apps Script. Code changes need the user to paste them into the editor.
- After changing `Dashboard.html` or `doGet`: Deploy → Manage deployments → edit (pencil) → New version. Never create a new deployment, since the `/exec` URL must stay the same (it is the Enable Banking redirect).
- Rules added through the connector don't trigger `onEdit`; they apply to Uncategorized rows on the next daily sync, or immediately via `recategorizeAll`.
- Sheets QUERY has no unary minus: use `0-sum(C)`, not `-sum(C)`. Spreadsheet locale is en_GB.
- The rule "distri" (Groceries) also catches "Distribusion Aerobus"; known, minor.
- Some money received back is categorized "Income"; this matters only if an income/savings view is added.
- **Daily run with several banks:** each bank's expiry email (7/3/1 days, and daily once expired) uses that bank's link; an expired bank is skipped and the others still sync. If one account fails mid-consent, the other accounts' rows are saved first, then the run fails with the error (Google emails the failure).
- **"Right now" card (dashboard):** On Revolut = personal account balance (preferred type ITAV > CLAV > XPCD > ITBD > CLBD, see `pickBalance_`); Amex to pay = −(sum of booked EUR Amex rows), i.e. purchases − refunds − bill payments received (`amexOwed_`, exact because the card was new on 6 Nov 2026), plus pending Amex purchases from the Pending tab (`amexPending_`). Revolut pending payments are not added: its ITAV balance already includes them. Amex reports its balance only as type INFO (0.00 on 7 Nov 2026 with a purchase pending), so it isn't used. Amex does not report pending purchases through Enable Banking (checked 7 Nov 2026: none in Pending while a purchase was pending), so "Amex to pay" lags new purchases by 1–3 days; Free to spend = Revolut − Amex to pay. Since deployment @12 ("Declutter top") the card shows only the three numbers: no notes under them and no joint/savings footer (`n.joint` is still returned). Savings vaults are not exposed by Revolut's open banking. Which balance types Revolut actually reports: check the Balances tab after a sync.
- **Amex bill (decided 6 Dec 2026):** Amex purchases count as spending in the month they are made, with their own categories. The bill is paid by direct debit from Revolut a few days after the statement: the Amex-side credit ("PRELEVEMENT AUTOMATIQUE ENREGISTRE-MERCI") and the Revolut-side debit are both "Transfers", so nothing is double counted. The first bill (€715.73, Nov purchases) was taken on the Amex side on 30 Nov and from Revolut around 7 Dec. Code (added in the Apps Script editor): `categorize_` makes a non-Amex debit mentioning "american express"/"amex" a Transfer, and an Amex credit that no rule matches a Transfer (never Income). "Amex to pay" is unaffected by categories: it sums all Amex rows. Because Amex books the bill payment ~a week before the money leaves Revolut, `amexBillDue_` adds an Amex bill credit (PRELEVEMENT / payment received) back into "Amex to pay" until a personal Revolut EUR debit of the same amount appears (booked or pending, from 3 days before to 20 days after); bills older than 20 days with no match are assumed paid elsewhere. (`now.amex.billDue`; not shown separately on the dashboard.)
- **Claude categorizing (added in the Apps Script editor, Dec 2026):** with Script Property `ANTHROPIC_API_KEY` set, each sync sends debits no rule matched (last 30 days, once per merchant) to the Claude API (`claudeCategorize_`, `askClaude_`) and saves each answer as a rule (Rules column C = "claude <date>"). Menu "Categorize all Uncategorized with Claude" does all rows. Merchants it can't place are remembered in `CLAUDE_SKIPPED`. Changing the category of a row that a Claude rule categorized updates that rule (`fixClaudeRule_` from `onEdit`).
- **Revolut balance migration (2 Dec 2026):** Revolut moved the accounts to another legal entity, creating out/in pairs labelled "Balance migration to another region or legal entity" (€1,381.47 personal, €816.25 joint). They are tagged Transfers by the "balance migration" rule. Account UIDs did not change, and the sync kept working.
- **Revolut data (checked 7 Nov 2026, RawSample tab):** no merchant category codes (MCC always empty). Available: transaction type (CARD_PAYMENT/TRANSFER/TOPUP/REV_PAYMENT), card last 4 (6975 = Tamás on personal; on the joint account 2969 = Tamás, 5023 = Katia), payer name, exchange rate for HUF payments, IBANs on transfers, pending status. Helpers: `listBanks(pattern)`, `saveRawSample_(days, perAccount, bank)`.

## Status
Done: bank connection, daily sync, rules and categories, Overview tab, Claude dashboard, home-screen web-app dashboard (pending user's deploy and confirmation that it works).

Done 2 Nov 2026: Salary tab; dashboard shows "Left from salary" (salary − spending, % saved), salary in the summary line and green salary marks on the monthly chart; layout fixed across months; taps no longer scroll the page.

Ideas and open items: confirm the trigger runs and the dashboard footer shows "Synced…"; IBKR investments view; optionally delete the Claude dashboard artifact.
