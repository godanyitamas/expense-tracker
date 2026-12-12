/**
 * Revolut -> Google Sheets expense tracker (via Enable Banking)
 *
 * Script properties (Project Settings -> Script properties):
 *   EB_APP_ID       your Enable Banking application ID
 *   EB_PRIVATE_KEY  full contents of the .pem file
 *   REDIRECT_URL    your web app URL (added after the first deployment)
 *   EB_COUNTRY      optional, defaults to FR
 *   ANTHROPIC_API_KEY  optional: lets Claude categorize merchants no rule matches
 */

const EB_API = 'https://api.enablebanking.com';
const TX_SHEET = 'Transactions';
const RULES_SHEET = 'Rules';
const BUDGET_SHEET = 'Budgets';
const DASH_SHEET = 'Dashboard';
const TX_HEADERS = ['Key', 'Date', 'Amount', 'Currency', 'Merchant', 'Description', 'Category', 'Account', 'Loaded at'];
const COL = { key: 1, date: 2, amount: 3, currency: 4, merchant: 5, desc: 6, category: 7, account: 8 };
const UNCATEGORIZED = 'Uncategorized';
const MAIN_CURRENCY = 'EUR';
const FIRST_SYNC_DAYS = 730;
const OVERLAP_DAYS = 7;
const REMIND_DAYS = [7, 3, 1];

const STARTER_RULES = [
  ['carrefour', 'Groceries'], ['monoprix', 'Groceries'], ['franprix', 'Groceries'], ['lidl', 'Groceries'],
  ['auchan', 'Groceries'], ['picard', 'Groceries'], ['leclerc', 'Groceries'], ['intermarche', 'Groceries'],
  ['uber eats', 'Eating out'], ['deliveroo', 'Eating out'], ['mcdonald', 'Eating out'], ['starbucks', 'Eating out'],
  ['sncf', 'Transport'], ['ratp', 'Transport'], ['navigo', 'Transport'], ['uber', 'Transport'], ['bolt', 'Transport'],
  ['netflix', 'Subscriptions'], ['spotify', 'Subscriptions'], ['youtube', 'Subscriptions'], ['google', 'Subscriptions'],
  ['amazon', 'Shopping'], ['decathlon', 'Shopping'], ['ikea', 'Home'], ['leroy merlin', 'Home'],
  ['pharmacie', 'Health'], ['doctolib', 'Health'],
];

const props = () => PropertiesService.getScriptProperties();

// Connected banks. Each has its own Enable Banking consent, stored in its own script property.
// `connect` is the value of ?connect= that starts its consent flow (Revolut keeps the old "1").
const BANKS = {
  revolut: { name: 'Revolut', prop: 'SESSION', connect: '1', match: /revolut/i,
    country: () => props().getProperty('EB_COUNTRY') || 'FR', label: a => accountLabel_(a) },
  amex: { name: 'Amex', prop: 'SESSION_AMEX', connect: 'amex', match: /^american express$/i,
    country: () => 'FR', label: a => 'Amex ' + accountLabel_(a) },
};
const BANK_IDS = Object.keys(BANKS);

/* ---------------- Setup ---------------- */

function setup() {
  const ss = SpreadsheetApp.getActive();
  ss.setSpreadsheetLocale('en_GB'); // keeps formulas and dates predictable

  const tx = getOrCreate_(ss, TX_SHEET);
  if (tx.getLastRow() === 0) {
    tx.appendRow(TX_HEADERS);
    tx.setFrozenRows(1);
    tx.hideColumns(COL.key);
    tx.getRange('B:B').setNumberFormat('yyyy-mm-dd');
    tx.getRange('C:C').setNumberFormat('#,##0.00');
    tx.getRange('I:I').setNumberFormat('yyyy-mm-dd hh:mm');
  }

  const rules = getOrCreate_(ss, RULES_SHEET);
  if (rules.getLastRow() === 0) {
    rules.appendRow(['Merchant contains', 'Category']);
    rules.getRange(2, 1, STARTER_RULES.length, 2).setValues(STARTER_RULES);
    rules.setFrozenRows(1);
  }

  const budgets = getOrCreate_(ss, BUDGET_SHEET);
  if (budgets.getLastRow() === 0) {
    budgets.appendRow(['Category', 'Monthly budget', 'Spent this month', 'Remaining']);
    budgets.setFrozenRows(1);
    const cats = [...new Set(STARTER_RULES.map(r => r[1]))];
    budgets.getRange(2, 1, cats.length, 1).setValues(cats.map(c => [c]));
    for (let r = 2; r <= 40; r++) {
      budgets.getRange(r, 3).setFormula(
        `=IF(A${r}="","",-SUMIFS(Transactions!C:C,Transactions!G:G,A${r},Transactions!D:D,"${MAIN_CURRENCY}",` +
        `Transactions!C:C,"<0",Transactions!B:B,">="&Dashboard!$B$1,Transactions!B:B,"<="&EOMONTH(Dashboard!$B$1,0)))`);
      budgets.getRange(r, 4).setFormula(`=IF(OR(A${r}="",B${r}=""),"",B${r}-C${r})`);
    }
    budgets.getRange('B:D').setNumberFormat('#,##0');
  }

  buildDashboard_(ss);

  ss.getSheets().forEach(s => {
    if (![TX_SHEET, RULES_SHEET, BUDGET_SHEET, DASH_SHEET].includes(s.getName()) && s.getLastRow() === 0) {
      ss.deleteSheet(s);
    }
  });

  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'dailyRun')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('dailyRun').timeBased().everyDays(1).atHour(6).create();

  testConnection();
}

function buildDashboard_(ss) {
  const d = getOrCreate_(ss, DASH_SHEET);
  d.clear();
  const cur = MAIN_CURRENCY;

  d.getRange('A1').setValue('Month');
  d.getRange('B1').setFormula('=DATE(YEAR(TODAY()),MONTH(TODAY()),1)').setNumberFormat('mmmm yyyy');
  d.getRange('A2').setValue('Total spent');
  d.getRange('B2').setFormula('=SUM(B4:B40)').setNumberFormat('#,##0');

  d.getRange('A3').setFormula(
    `=IFERROR(QUERY(Transactions!B:H,"select G, 0-sum(C) where C <> 0 and D = '${cur}' and G <> 'Transfers' and G <> 'Income' and G <> 'Salary' and not H starts with 'Amex ' ` +
    `and B >= date '"&TEXT(B1,"yyyy-mm-dd")&"' and B <= date '"&TEXT(EOMONTH(B1,0),"yyyy-mm-dd")&"' ` +
    `group by G order by 0-sum(C) desc label G 'Category', 0-sum(C) 'Spent (${cur})'",1),"No data yet")`);
  for (let r = 4; r <= 40; r++) {
    d.getRange(r, 3).setFormula(
      `=IF(ISNUMBER(B${r}),SPARKLINE(B${r},{"charttype","bar";"max",MAX($B$4:$B$40);"color1","#5B8DEF"}),"")`);
  }

  d.getRange('E3').setFormula(
    `=IFERROR(QUERY(Transactions!B:H,"select year(B), month(B)+1, 0-sum(C) where C <> 0 and D = '${cur}' and G <> 'Transfers' and G <> 'Income' and G <> 'Salary' and not H starts with 'Amex ' ` +
    `group by year(B), month(B)+1 order by year(B) desc, month(B)+1 desc limit 12 ` +
    `label year(B) 'Year', month(B)+1 'Month', 0-sum(C) 'Spent (${cur})'",1),"No data yet")`);
  for (let r = 4; r <= 15; r++) {
    d.getRange(r, 8).setFormula(
      `=IF(ISNUMBER(G${r}),SPARKLINE(G${r},{"charttype","bar";"max",MAX($G$4:$G$15);"color1","#E8845C"}),"")`);
  }

  d.getRange('B4:B40').setNumberFormat('#,##0');
  d.getRange('G4:G15').setNumberFormat('#,##0');
  d.setColumnWidth(1, 140);
  d.setColumnWidth(3, 120);
  d.setColumnWidth(8, 120);
  d.setFrozenRows(3);
  ss.setActiveSheet(d);
  ss.moveActiveSheet(1);
}

function testConnection() {
  const app = eb_('get', '/application');
  console.log(`Connected to Enable Banking app "${app.name}" (${app.environment || 'production'})`);
  console.log('Redirect URLs registered: ' + JSON.stringify(app.redirect_urls));
  listRevolut();
}

function listRevolut() {
  ['FR', 'LT', 'IE', 'HU'].forEach(country => {
    (eb_('get', '/aspsps', null, { country }).aspsps || [])
      .filter(a => /revolut/i.test(a.name))
      .forEach(a => console.log(`${a.country}  ${a.name}  psu_types=${a.psu_types}  ` +
        `max_consent=${Math.round((a.maximum_consent_validity || 0) / 86400)}d`));
  });
}

// Logs every bank/card provider Enable Banking offers whose name matches `pattern` (default:
// American Express), in every Enable Banking country, and writes them to the "Banks" tab.
// Read-only towards Enable Banking. Run it from the editor and check the log or the tab.
const EB_COUNTRIES = ['FR', 'GB', 'IE', 'DE', 'AT', 'BE', 'NL', 'LU', 'ES', 'PT', 'IT', 'MT', 'CY', 'GR',
  'SE', 'FI', 'DK', 'NO', 'IS', 'EE', 'LV', 'LT', 'PL', 'CZ', 'SK', 'HU', 'SI', 'HR', 'RO', 'BG', 'LI'];

function listBanks(pattern) {
  const re = pattern instanceof RegExp ? pattern
    : typeof pattern === 'string' && pattern ? new RegExp(pattern, 'i') : /american express|amex/i;
  let found = 0;
  const failed = [], rows = [];
  EB_COUNTRIES.forEach(country => {
    let list;
    try {
      list = eb_('get', '/aspsps', null, { country }).aspsps || [];
    } catch (err) {
      failed.push(`${country} (${err.message.slice(0, 80)})`);
      return;
    }
    list.filter(a => re.test(a.name || '')).forEach(a => {
      found++;
      const { logo, ...info } = a; // the logo is a long URL/data blob, not useful here
      rows.push([a.country, a.name, String(a.psu_types || ''), Math.round((a.maximum_consent_validity || 0) / 86400),
        !!a.beta, JSON.stringify(info)]);
      console.log(`${a.country}  ${a.name}  psu_types=${a.psu_types}  ` +
        `max_consent=${Math.round((a.maximum_consent_validity || 0) / 86400)}d  ` +
        `beta=${!!a.beta}\n${JSON.stringify(info)}`);
    });
  });
  const summary = `${found} match(es) for ${re} in ${EB_COUNTRIES.length - failed.length} countries.` +
    (failed.length ? ` Failed: ${failed.join(', ')}` : '');
  console.log(summary);
  const sh = getOrCreate_(SpreadsheetApp.getActive(), 'Banks');
  sh.clear();
  sh.getRange(1, 1, 2, 1).setValues([[`listBanks run at ${new Date().toISOString()}`], [summary]]);
  sh.getRange(3, 1, 1, 6).setValues([['Country', 'Name', 'PSU types', 'Max consent (days)', 'Beta', 'Details']]);
  if (rows.length) sh.getRange(4, 1, rows.length, 6).setValues(rows);
  return found;
}

// Writes the raw Enable Banking records of recent transactions to the "RawSample" tab, plus which
// fields have a value in any of them and how many carry a merchant category code (MCC).
function saveRawSample_(days, perAccount, bank) {
  days = days || 14;
  perAccount = perAccount || 15;
  const session = getSession_(bank || 'revolut');
  if (!session) throw new Error('Not connected.');
  const counts = {}, rows = [];
  let total = 0, withMcc = 0;
  for (const acc of session.accounts) {
    const txs = fetchTransactions_(acc.uid, addDays_(new Date(), -days));
    txs.forEach(t => {
      total++;
      if (t.merchant_category_code) withMcc++;
      Object.keys(t).forEach(k => {
        const v = t[k];
        if (v !== null && v !== '' && !(Array.isArray(v) && !v.length)) counts[k] = (counts[k] || 0) + 1;
      });
    });
    txs.slice(0, perAccount).forEach(t =>
      rows.push([acc.label, t.booking_date || t.value_date || '', JSON.stringify(t).slice(0, 45000)]));
  }
  const fields = Object.keys(counts).sort().map(k => `${k} (${counts[k]})`).join(', ');
  const sh = getOrCreate_(SpreadsheetApp.getActive(), 'RawSample');
  sh.clear();
  sh.getRange(1, 1, 4, 1).setValues([
    [`saveRawSample_ run at ${new Date().toISOString()}, last ${days} days, ${session.accounts.length} account(s)`],
    [`merchant_category_code present in ${withMcc} of ${total} transactions`],
    [`Fields with a value (number of transactions): ${fields}`],
    ['Account | Date | Raw transaction (JSON)'],
  ]);
  if (rows.length) sh.getRange(5, 1, rows.length, 3).setValues(rows);
  console.log(`RawSample: ${rows.length} rows, MCC in ${withMcc}/${total}`);
}

/* ---------------- Daily run ---------------- */

function dailyRun() {
  if (!getSession_('revolut')) {
    notify_('Connect your Revolut', 'No bank connection yet. Open this link on your phone:\n' + connectUrl_('revolut'));
  }
  // Expiry emails per bank. An expired bank is skipped by the sync; the others still sync.
  BANK_IDS.forEach(bank => {
    const session = getSession_(bank);
    if (!session) return;
    const name = BANKS[bank].name, daysLeft = daysLeft_(session);
    if (daysLeft <= 0) {
      notify_(`${name} access expired`, `Tap to reconnect ${name} (takes a minute):\n` + connectUrl_(bank));
    } else if (REMIND_DAYS.includes(daysLeft)) {
      notify_(`${name} access expires in ${daysLeft} day(s)`, 'Tap to renew:\n' + connectUrl_(bank));
    }
  });
  if (activeBanks_().length) syncTransactions();
}

function daysLeft_(session) {
  return Math.ceil((new Date(session.valid_until) - new Date()) / 86400000);
}

// Banks with a consent that hasn't expired.
function activeBanks_() {
  return BANK_IDS.filter(bank => { const s = getSession_(bank); return s && daysLeft_(s) > 0; });
}

function syncTransactions() {
  const banks = activeBanks_();
  if (!banks.length) throw new Error('No active bank connection. Open the web app link to connect Revolut.');
  // Some banks only list the consented accounts after the redirect: ask again while there are none.
  banks.forEach(bank => {
    if (getSession_(bank).accounts.length) return;
    try { refreshAccounts_(bank); } catch (err) { console.log(`Could not refresh ${bank} accounts: ` + err.message); }
  });
  const accounts = [].concat(...banks.map(bank => getSession_(bank).accounts));
  const errors = [];

  const sheet = SpreadsheetApp.getActive().getSheetByName(TX_SHEET);
  const last = sheet.getLastRow();
  const data = last > 1 ? sheet.getRange(2, 1, last - 1, TX_HEADERS.length).getValues() : [];
  const seen = new Set(data.map(r => r[0]));
  const rules = loadRules_();
  const now = new Date();
  const newRows = [], pendingRows = [];

  for (const acc of accounts) {
    try {
      const latest = data
        .filter(r => String(r[0]).startsWith(acc.uid + ':') && r[COL.date - 1] instanceof Date)
        .reduce((max, r) => (!max || r[COL.date - 1] > max ? r[COL.date - 1] : max), null);

      let txs;
      if (latest) {
        txs = fetchTransactions_(acc.uid, addDays_(latest, -OVERLAP_DAYS));
      } else {
        try {
          txs = fetchTransactions_(acc.uid, addDays_(now, -FIRST_SYNC_DAYS));
        } catch (err) {
          console.log('Long history refused, retrying with 89 days: ' + err.message);
          txs = fetchTransactions_(acc.uid, addDays_(now, -89));
        }
      }

      for (const t of txs) {
        if (t.status && t.status !== 'BOOK') { // pending: kept apart, they come back once booked
          pendingRows.push(toRow_(acc, t, now, rules).slice(1, 8));
          continue;
        }
        const row = toRow_(acc, t, now, rules);
        if (seen.has(row[0])) continue;
        seen.add(row[0]);
        newRows.push(row);
      }
    } catch (err) {
      errors.push(`${acc.label}: ${err.message}`); // other accounts still sync
    }
  }

  if (newRows.length) {
    sheet.getRange(sheet.getLastRow() + 1, 1, newRows.length, TX_HEADERS.length).setValues(newRows);
    sheet.getRange(2, 1, sheet.getLastRow() - 1, TX_HEADERS.length).sort({ column: COL.date, ascending: false });
  }
  applyRules_();
  try { claudeCategorize_(CLAUDE_RECENT_DAYS); } catch (err) { console.log('Claude categorizing skipped: ' + err.message); }
  try { saveBalances_(accounts, now); } catch (err) { console.log('Balances not saved: ' + err.message); }
  try { savePending_(pendingRows); } catch (err) { console.log('Pending not saved: ' + err.message); }
  props().setProperty('LAST_SYNC', now.toISOString());
  console.log(`Added ${newRows.length} transactions`);
  // Rows from the accounts that worked are saved above; report the failures afterwards.
  if (errors.length) throw new Error(`Added ${newRows.length} transactions, but sync failed for ` + errors.join('; '));
  return newRows.length;
}

// Balances tab: the latest balances of every synced account, overwritten on each sync.
// One row per account and balance type, as Enable Banking reports them (raw JSON kept in G).
const BALANCES_SHEET = 'Balances';
const BALANCE_HEADERS = ['Account', 'Type', 'Amount', 'Currency', 'Reference date', 'Fetched at', 'Raw'];

function saveBalances_(accounts, now) {
  const rows = [];
  for (const acc of accounts) {
    try {
      const r = eb_('get', `/accounts/${encodeURIComponent(acc.uid)}/balances`);
      (r.balances || []).forEach(b => rows.push([acc.label, b.balance_type || '',
        Number((b.balance_amount || {}).amount), (b.balance_amount || {}).currency || '',
        b.reference_date || '', now, JSON.stringify(b)]));
    } catch (err) {
      rows.push([acc.label, 'ERROR', '', '', '', now, err.message]); // one account failing doesn't hide the others
    }
  }
  // One status row per connected bank, so the state of each consent is visible in the sheet.
  BANK_IDS.forEach(bank => {
    const sess = getSession_(bank);
    if (!sess) return;
    const st = { accounts: sess.accounts.length, valid_until: sess.valid_until, active: daysLeft_(sess) > 0,
      eb_status: sess.status || '', refreshed_at: sess.refreshed_at || '' };
    rows.push([`Status: ${BANKS[bank].name}`, 'STATUS', sess.accounts.length, '', sess.valid_until || '', now, JSON.stringify(st)]);
  });
  const sh = getOrCreate_(SpreadsheetApp.getActive(), BALANCES_SHEET);
  sh.clear();
  sh.getRange(1, 1, 1, BALANCE_HEADERS.length).setValues([BALANCE_HEADERS]);
  if (rows.length) sh.getRange(2, 1, rows.length, BALANCE_HEADERS.length).setValues(rows);
}

// Pending tab: the transactions the banks report as not yet booked, overwritten on every sync.
// Same columns as Transactions B:H. A purchase leaves this list in the sync that books it.
const PENDING_SHEET = 'Pending';
const PENDING_HEADERS = ['Date', 'Amount', 'Currency', 'Merchant', 'Description', 'Category', 'Account'];

function savePending_(rows) {
  const sh = getOrCreate_(SpreadsheetApp.getActive(), PENDING_SHEET);
  sh.clear();
  sh.getRange(1, 1, 1, PENDING_HEADERS.length).setValues([PENDING_HEADERS]);
  if (rows.length) sh.getRange(2, 1, rows.length, PENDING_HEADERS.length).setValues(rows);
}

// Pending Amex spending (positive = owed), from the Pending tab rows (columns as PENDING_HEADERS).
function amexPending_(rows) {
  const sum = rows.filter(r => String(r[6]).startsWith('Amex ') && r[2] === MAIN_CURRENCY)
    .reduce((s, r) => s + (Number(r[1]) || 0), 0);
  return Math.round(-sum * 100) / 100;
}

// The balance to show for an account: what can be spent now if the bank reports it, else the booked one.
// ISO 20022 types: ITAV interim available, CLAV closing available, XPCD expected, ITBD interim booked,
// CLBD closing booked.
const BALANCE_PREFERENCE = ['ITAV', 'CLAV', 'XPCD', 'ITBD', 'CLBD'];

function pickBalance_(rows) {
  const ok = rows.filter(r => r.type !== 'ERROR' && isFinite(r.amount));
  const rank = r => { const i = BALANCE_PREFERENCE.indexOf(r.type); return i < 0 ? 99 : i; };
  return ok.sort((a, b) => rank(a) - rank(b))[0] || null;
}

// What is owed on Amex: purchases minus refunds minus bill payments received, from the booked
// Amex rows of the Transactions tab (amounts are signed, negative = spent). The card was new on
// 6 Nov 2026, so the full history is the current balance. Pending purchases are not included.
function amexOwed_(txRows) {
  const sum = txRows
    .filter(r => String(r[COL.account - 1]).startsWith('Amex ') && r[COL.currency - 1] === MAIN_CURRENCY)
    .reduce((s, r) => s + (Number(r[COL.amount - 1]) || 0), 0);
  return Math.round(-sum * 100) / 100 || 0; // no -0 when everything is paid
}

// Amex bills marked paid on the Amex side but not yet debited from Revolut (positive = still to leave
// Revolut). Amex books the direct debit ("PRELEVEMENT AUTOMATIQUE...") on the statement date, but the
// money leaves Revolut about a week later; until then amexOwed_ already counts the bill as paid.
// A bill is matched by a personal Revolut EUR debit of the same amount, booked (Transactions) or pending
// (Pending, which the available balance already includes), from 3 days before to 20 days after it.
// Bills older than 20 days with no match are assumed paid from elsewhere.
const AMEX_BILL_RE = /pr[eé]l[eè]vement|payment received|paiement re[cç]u/i;
const AMEX_BILL_WINDOW_DAYS = 20;

function amexBillDue_(txRows, pendingRows, today) {
  const DAY = 864e5;
  const day = v => {
    if (v && typeof v.getFullYear === 'function') return Date.UTC(v.getFullYear(), v.getMonth(), v.getDate());
    const s = String(v), iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/), uk = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
    return iso ? Date.UTC(+iso[1], iso[2] - 1, +iso[3]) : uk ? Date.UTC(+uk[3], uk[2] - 1, +uk[1]) : NaN;
  };
  const cents = v => Math.round((Number(String(v).replace(/,/g, '')) || 0) * 100);
  const isAmex = a => String(a).startsWith('Amex ');
  const isJoint = a => /KATIA OUTAYEB/i.test(a);
  const bills = txRows
    .filter(r => isAmex(r[COL.account - 1]) && r[COL.currency - 1] === MAIN_CURRENCY && cents(r[COL.amount - 1]) > 0 &&
      AMEX_BILL_RE.test(r[COL.merchant - 1] + ' ' + r[COL.desc - 1]))
    .map(r => ({ day: day(r[COL.date - 1]), cents: cents(r[COL.amount - 1]) }));
  const debits = txRows
    .filter(r => !isAmex(r[COL.account - 1]) && !isJoint(r[COL.account - 1]) && r[COL.currency - 1] === MAIN_CURRENCY)
    .map(r => ({ day: day(r[COL.date - 1]), cents: cents(r[COL.amount - 1]) }))
    .concat(pendingRows.filter(r => !isAmex(r[6]) && !isJoint(r[6]) && r[2] === MAIN_CURRENCY)
      .map(r => ({ day: day(r[0]), cents: cents(r[1]) })))
    .filter(d => d.cents < 0);
  const t = day(today);
  let due = 0;
  bills.sort((a, b) => a.day - b.day).forEach(b => {
    const i = debits.findIndex(d => d.cents === -b.cents && d.day >= b.day - 3 * DAY && d.day <= b.day + AMEX_BILL_WINDOW_DAYS * DAY);
    if (i >= 0) debits.splice(i, 1);
    else if (t - b.day <= AMEX_BILL_WINDOW_DAYS * DAY) due += b.cents;
  });
  return due / 100;
}

// "Right now" numbers for the dashboard: personal Revolut balance, joint account balance,
// Amex to pay, and what is left to spend on Revolut once the Amex bill is covered.
function getMoneyNow_() {
  const ss = SpreadsheetApp.getActive();
  const bs = ss.getSheetByName(BALANCES_SHEET);
  const rows = bs && bs.getLastRow() > 1
    ? bs.getRange(2, 1, bs.getLastRow() - 1, 6).getValues()
      .map(r => ({ account: String(r[0]), type: String(r[1]), amount: r[2] === '' ? NaN : Number(r[2]),
        currency: String(r[3]), at: r[5] instanceof Date ? r[5].toISOString() : String(r[5]) }))
    : [];
  const byAccount = {};
  rows.splice(0, rows.length, ...rows.filter(r => r.type !== 'STATUS'));
  rows.forEach(r => (byAccount[r.account] = byAccount[r.account] || []).push(r));
  const isJoint = a => /KATIA OUTAYEB/i.test(a); // same rule as the ChartData formulas
  const pick = test => {
    const acc = Object.keys(byAccount).find(a => test(a));
    const b = acc && pickBalance_(byAccount[acc]);
    return b ? { account: b.account, amount: b.amount, currency: b.currency, type: b.type, at: b.at } : null;
  };
  const revolut = pick(a => !a.startsWith('Amex ') && !isJoint(a));
  const joint = pick(a => isJoint(a));
  let amex = null;
  if (getSession_('amex')) {
    const tx = ss.getSheetByName(TX_SHEET);
    const data = tx.getLastRow() > 1 ? tx.getRange(2, 1, tx.getLastRow() - 1, TX_HEADERS.length).getValues() : [];
    const ps = ss.getSheetByName(PENDING_SHEET);
    const pRows = ps && ps.getLastRow() > 1 ? ps.getRange(2, 1, ps.getLastRow() - 1, PENDING_HEADERS.length).getValues() : [];
    const pending = amexPending_(pRows);
    const booked = amexOwed_(data);
    const billDue = amexBillDue_(data, pRows, new Date());
    amex = { owed: Math.round((booked + pending + billDue) * 100) / 100, booked, pending, billDue };
  }
  return { revolut, joint, amex,
    freeToSpend: revolut ? Math.round((revolut.amount - (amex ? amex.owed : 0)) * 100) / 100 : null };
}

function fetchTransactions_(uid, from) {
  const out = [];
  let ck = null;
  do {
    const query = { date_from: fmtDate_(from) };
    if (ck) query.continuation_key = ck;
    const r = eb_('get', `/accounts/${encodeURIComponent(uid)}/transactions`, null, query);
    out.push(...(r.transactions || []));
    ck = r.continuation_key;
  } while (ck);
  return out;
}

function toRow_(acc, t, now, rules) {
  const amt = t.transaction_amount || {};
  const debit = t.credit_debit_indicator === 'DBIT';
  const amount = Number(amt.amount || 0) * (debit ? -1 : 1);
  const party = (debit ? t.creditor : t.debtor) || {};
  const desc = (t.remittance_information || []).join(' ');
  const merchant = party.name || desc || '';
  const id = t.transaction_id || t.entry_reference ||
    Utilities.base64EncodeWebSafe(Utilities.computeDigest(
      Utilities.DigestAlgorithm.SHA_1, [acc.uid, t.booking_date, amount, desc].join('|')));
  return [
    acc.uid + ':' + id,
    parseDate_(t.booking_date || t.value_date),
    amount,
    amt.currency || '',
    merchant,
    desc,
    categorize_(merchant, desc, amount, rules, acc.label),
    acc.label,
    now,
  ];
}

/* ---------------- Categories ---------------- */

function loadRules_() {
  const sh = SpreadsheetApp.getActive().getSheetByName(RULES_SHEET);
  if (!sh || sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues()
    .filter(r => r[0] && r[1])
    .map(r => [norm_(r[0]), String(r[1]).trim()])
    .filter(r => r[0]);
}

// The Amex bill is paid from Revolut, and Amex spending counts when that money leaves Revolut:
// - a Revolut (non-Amex) debit to American Express is "Amex bill" (counted as spending), whatever
//   the rules say;
// - rows on the Amex account are never counted as spending (the ChartData formulas leave out
//   accounts starting with "Amex "); they only feed "Amex to pay". They keep their categories so
//   they read sensibly. A credit there that no rule matches (the "payment received") is a
//   Transfer: a card credit is never income.
const AMEX_BILL = 'Amex bill';
const isAmex_ = account => /^Amex /.test(String(account || ''));

function categorize_(merchant, desc, amount, rules, account) {
  const text = ' ' + norm_(merchant + ' ' + desc) + ' ';
  if (amount < 0 && !isAmex_(account) && /\s(american express|amex)\s/.test(text)) return AMEX_BILL;
  const hit = rules.find(([match]) => text.includes(' ' + match)); // match must start at a word boundary
  if (hit) return hit[1];
  if (amount > 0 && isAmex_(account)) return 'Transfers';
  return amount > 0 ? 'Income' : UNCATEGORIZED;
}

// Lowercase, strip accents and punctuation, collapse spaces: "Uber   *eats" -> "uber eats".
function norm_(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Re-runs the rules on EVERY row, overwriting existing categories (including manual edits).
// Use after changing rules in bulk.
function recategorizeAll() {
  applyRules_(true);
}

function applyRules_(force) {
  const sh = SpreadsheetApp.getActive().getSheetByName(TX_SHEET);
  if (!sh || sh.getLastRow() < 2) return;
  const rules = loadRules_();
  const range = sh.getRange(2, 1, sh.getLastRow() - 1, TX_HEADERS.length);
  const rows = range.getValues();
  let changed = false;
  const cats = rows.map(r => {
    const current = r[COL.category - 1];
    if (!force && current && current !== UNCATEGORIZED) return [current];
    const next = categorize_(r[COL.merchant - 1], r[COL.desc - 1], r[COL.amount - 1], rules, r[COL.account - 1]);
    if (next !== current) changed = true;
    return [next];
  });
  if (changed) sh.getRange(2, COL.category, cats.length, 1).setValues(cats);
}

// Fixing an "Uncategorized" row creates a rule for that merchant. Editing Rules re-applies them.
function onEdit(e) {
  const sh = e.range.getSheet();
  if (sh.getName() === RULES_SHEET) return applyRules_();
  if (sh.getName() !== TX_SHEET || e.range.getColumn() !== COL.category ||
      e.range.getNumRows() !== 1 || e.range.getRow() < 2) return;

  const cat = String(e.value || '').trim();
  const old = String(e.oldValue || '').trim();
  if (!cat || cat === UNCATEGORIZED) return;
  if (old && old !== UNCATEGORIZED) return fixClaudeRule_(sh, e.range.getRow(), old, cat); // other overrides stay one-off
  const merchant = String(sh.getRange(e.range.getRow(), COL.merchant).getValue()).trim();
  if (!merchant) return;
  SpreadsheetApp.getActive().getSheetByName(RULES_SHEET).appendRow([merchant.toLowerCase(), cat]);
  applyRules_();
}

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Expense tracker')
    .addItem('Sync now', 'syncTransactions')
    .addItem('Re-apply rules', 'applyRules_')
    .addItem('Categorize all Uncategorized with Claude', 'categorizeWithClaude')
    .addToUi();
}

/* ---------------- Claude categorizing ---------------- */

// Debits that no rule matched go to Claude, once per merchant. Each answer is saved as a rule
// (Rules column C = "claude <date>"), so the merchant is categorized by rules from then on and is
// never sent again. Correcting such a row's category by hand updates that rule (see onEdit).
// Merchants Claude can't place (e.g. payments to private people) stay Uncategorized and are
// remembered in CLAUDE_SKIPPED so they aren't asked about every day.
const CLAUDE_MODEL = 'claude-opus-5-5';
const CLAUDE_RECENT_DAYS = 30;   // the daily sync only looks at rows this recent
const CLAUDE_MAX_MERCHANTS = 80; // per request
const CLAUDE_NOT_OFFERED = ['Salary', 'Income', 'Transfers', 'Saved', AMEX_BILL, UNCATEGORIZED];

// Menu / editor: every Uncategorized debit, however old.
function categorizeWithClaude() {
  const n = claudeCategorize_(null);
  try { SpreadsheetApp.getActive().toast(`Claude added ${n} rule(s).`); } catch (err) {}
  return n;
}

function claudeCategorize_(recentDays) {
  const key = props().getProperty('ANTHROPIC_API_KEY');
  if (!key) return 0;
  const ss = SpreadsheetApp.getActive(), sh = ss.getSheetByName(TX_SHEET), rulesSh = ss.getSheetByName(RULES_SHEET);
  if (!sh || !rulesSh || sh.getLastRow() < 2) return 0;
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, TX_HEADERS.length).getValues();
  const since = recentDays ? addDays_(new Date(), -recentDays) : null;
  const skipped = new Set(JSON.parse(props().getProperty('CLAUDE_SKIPPED') || '[]'));

  // One item per merchant, with an example description and amount.
  const items = [], byName = new Map();
  for (const r of rows) {
    const merchant = String(r[COL.merchant - 1] || '').trim(), amount = Number(r[COL.amount - 1]);
    if (r[COL.category - 1] !== UNCATEGORIZED || !merchant || !(amount < 0)) continue;
    if (since && !(new Date(r[COL.date - 1] || NaN) >= since)) continue;
    const name = norm_(merchant);
    if (!name || skipped.has(name) || byName.has(name)) continue;
    const item = { id: items.length + 1, merchant, description: String(r[COL.desc - 1] || ''), amount_eur: -amount, name };
    byName.set(name, item);
    items.push(item);
    if (items.length >= CLAUDE_MAX_MERCHANTS) break;
  }
  if (!items.length) return 0;

  // Categories in use, each with a few merchants that are already in it, so Claude sees what they mean.
  const rules = rulesSh.getRange(2, 1, rulesSh.getLastRow() - 1, 2).getValues().filter(r => r[0] && r[1]);
  const examples = {};
  rules.concat(rows.map(r => [r[COL.merchant - 1], r[COL.category - 1]])).forEach(([m, c]) => {
    c = String(c).trim();
    if (!c || CLAUDE_NOT_OFFERED.includes(c)) return;
    const list = examples[c] = examples[c] || [];
    if (list.length < 8 && !list.includes(String(m).toLowerCase())) list.push(String(m).toLowerCase());
  });
  const categories = Object.keys(examples);
  const answers = askClaude_(key, categories, examples, items);

  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const newRules = [];
  for (const a of answers) {
    const item = items.find(i => i.id === a.id);
    if (!item) continue;
    if (!categories.includes(a.category)) { skipped.add(item.name); continue; }
    // Claude proposes a shorter, distinctive match ("telekomszaml" rather than the invoice number);
    // it must occur in the merchant text at a word boundary, otherwise the full merchant is used.
    const text = ' ' + norm_(item.merchant + ' ' + item.description) + ' ';
    const match = norm_(a.match);
    const rule = match.length >= 4 && text.includes(' ' + match) ? match : item.name;
    if (newRules.some(r => r[0] === rule)) continue;
    newRules.push([rule, a.category, 'claude ' + today]);
  }
  if (newRules.length) {
    if (!rulesSh.getRange(1, 3).getValue()) rulesSh.getRange(1, 3).setValues([['Added by']]);
    rulesSh.getRange(rulesSh.getLastRow() + 1, 1, newRules.length, 3).setValues(newRules);
    applyRules_();
  }
  props().setProperty('CLAUDE_SKIPPED', JSON.stringify([...skipped].slice(-300)));
  console.log(`Claude: ${items.length} merchant(s) asked, ${newRules.length} rule(s) added`);
  return newRules.length;
}

function askClaude_(key, categories, examples, items) {
  const prompt = [
    'You categorize card payments for a personal expense tracker (a person living in Paris, often in Hungary,',
    'paying with Revolut and an American Express card). For each merchant below, pick the category it most',
    'likely belongs to, judging by what the merchant sells. Merchant strings are raw bank descriptors:',
    'payment-processor prefixes (Sumup *, Sq *, Helopay*, Simplep*, Smplpay*, Hpy*), store numbers and',
    'city names are noise. Use what you know about brands: "DF64 COFFEE GRINDER" sells coffee equipment, so',
    'it is a purchase of goods, not eating out.',
    '',
    'Answer "Uncategorized" when you cannot tell with reasonable confidence, and always for payments to a',
    'private person (a first and last name with no business), since those could be anything.',
    '',
    'Also give "match": a short lowercase word or phrase from the merchant string that identifies this',
    'merchant in future payments (e.g. "telekomszaml" for "Telekomszaml*023133445", "aux delices du chat"',
    'for "Aux Delices Du Chate"). Never a generic word like "coffee", "cafe", "shop", "paris", "pos" or a',
    'number on its own.',
    '',
    'Categories, each with merchants already in it:',
    ...categories.map(c => `- ${c}: ${examples[c].join(', ')}`),
    '',
    'Merchants to categorize (JSON):',
    JSON.stringify(items.map(({ id, merchant, description, amount_eur }) => ({ id, merchant, description, amount_eur }))),
  ].join('\n');
  const schema = {
    type: 'object', additionalProperties: false, required: ['results'],
    properties: { results: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['id', 'category', 'match'],
      properties: { id: { type: 'integer' }, category: { type: 'string', enum: categories.concat([UNCATEGORIZED]) }, match: { type: 'string' } },
    } } },
  };
  const res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'x-api-key': key, 'anthropic-version': '2026-10-21', 'anthropic-beta': 'server-side-fallback-2026-07-01' },
    payload: JSON.stringify({
      model: CLAUDE_MODEL, max_tokens: 16000, fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema', schema } },
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  const body = res.getContentText();
  if (res.getResponseCode() !== 200) throw new Error(`Claude API ${res.getResponseCode()}: ${body.slice(0, 300)}`);
  const msg = JSON.parse(body);
  if (msg.stop_reason !== 'end_turn') throw new Error('Claude stopped: ' + msg.stop_reason);
  const text = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  return JSON.parse(text).results || [];
}

// A hand correction of a row categorized by a Claude rule: update that rule, and the other rows it
// categorized the same way, so the next payment at that merchant gets the corrected category.
function fixClaudeRule_(sh, row, oldCat, newCat) {
  const rulesSh = SpreadsheetApp.getActive().getSheetByName(RULES_SHEET);
  if (!rulesSh || rulesSh.getLastRow() < 2) return;
  const r = sh.getRange(row, 1, 1, TX_HEADERS.length).getValues()[0];
  const text = ' ' + norm_(r[COL.merchant - 1] + ' ' + r[COL.desc - 1]) + ' ';
  const rules = rulesSh.getRange(2, 1, rulesSh.getLastRow() - 1, 3).getValues();
  // The rule that categorized this row is the first one that matches it.
  const i = rules.findIndex(x => x[0] && x[1] && text.includes(' ' + norm_(x[0])));
  if (i < 0 || String(rules[i][1]).trim() !== oldCat || !/^claude/.test(String(rules[i][2]))) return;
  rulesSh.getRange(i + 2, 2, 1, 2).setValues([[newCat, rules[i][2] + ', fixed by hand']]);
  const match = ' ' + norm_(rules[i][0]);
  const all = sh.getRange(2, 1, sh.getLastRow() - 1, TX_HEADERS.length).getValues();
  const cats = all.map(x => {
    const t = ' ' + norm_(x[COL.merchant - 1] + ' ' + x[COL.desc - 1]) + ' ';
    return [x[COL.category - 1] === oldCat && t.includes(match) ? newCat : x[COL.category - 1]];
  });
  sh.getRange(2, COL.category, cats.length, 1).setValues(cats);
}

/* ---------------- Consent flow (web app) ---------------- */

function doGet(e) {
  const p = (e && e.parameter) || {};
  try {
    if (p.error) return page_('Authorization failed', esc_(p.error_description || p.error));
    if (p.code) {
      const { session, bank } = finishAuth_(p.code, p.state);
      let result;
      try {
        result = `Imported ${syncTransactions()} new transactions.`;
      } catch (err) {
        result = 'Connected, but the first sync failed: ' + esc_(err.message);
      }
      return page_(`${BANKS[bank].name} connected`,
        `${session.accounts.length} account(s), access valid until ` +
        `${esc_(fmtDate_(new Date(session.valid_until)))}.<br><br>${result}`);
    }
    if (!p.connect) return dashboardPage_();
    const bank = BANK_IDS.find(b => BANKS[b].connect === p.connect);
    if (!bank) return page_('Unknown bank', `No bank called "${esc_(p.connect)}".`);
    const name = BANKS[bank].name;
    const url = startAuth_(bank);
    return page_(`Connect ${name}`,
      `<a href="${esc_(url)}" target="_top" style="display:inline-block;padding:14px 22px;background:#191c1f;` +
      `color:#fff;border-radius:10px;text-decoration:none;font-size:18px">Connect ${name}</a>` +
      `<p style="color:#666">You'll approve read-only access with ${name}, then come back here.</p>`);
  } catch (err) {
    return page_('Something went wrong', esc_(err.message));
  }
}

/* ---------------- Home-screen dashboard (web app) ---------------- */

function connectUrl_(bank) {
  return redirectUrl_() + '?connect=' + BANKS[bank || 'revolut'].connect;
}

function dashboardPage_() {
  const t = HtmlService.createTemplateFromFile('Dashboard');
  t.dataJson = JSON.stringify(getDashboardData_()).replace(/</g, '\\u003c');
  return t.evaluate()
    .setTitle('My spending')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=1')
    .addMetaTag('mobile-web-app-capable', 'yes');
}

// Reads the summary tables the sheet already computes on the hidden ChartData tab.
function getDashboardData_() {
  const ss = SpreadsheetApp.getActive();
  const sh = ss.getSheetByName('ChartData');
  if (!sh) throw new Error('ChartData tab not found.');
  const tz = ss.getSpreadsheetTimeZone();
  const ym = v => (v instanceof Date ? Utilities.formatDate(v, tz, 'yyyy-MM') : String(v).slice(0, 7));
  const ymd = v => (v instanceof Date ? Utilities.formatDate(v, tz, 'yyyy-MM-dd') : String(v).slice(0, 10));
  const num = v => (typeof v === 'number' ? v : Number(String(v).replace(/[^0-9.\-]/g, '')) || 0);
  const last = sh.getLastRow();

  // D = Saved: net money moved to the Points pocket that month (category "Saved", also counted in Total).
  const months = sh.getRange('A2:D13').getValues()
    .filter(r => r[0] !== '')
    .map(r => ({ month: ym(r[0]), total: num(r[2]), saved: num(r[3]) }));
  const cats = sh.getRange(2, 22, Math.max(1, last - 1), 3).getValues() // V:X
    .filter(r => r[0] !== '' && r[1] !== '')
    .map(r => ({ month: ym(r[0]), category: String(r[1]), amount: num(r[2]) }));
  const tx = sh.getRange(2, 27, Math.max(1, last - 1), 5).getValues() // AA:AE
    .filter(r => r[0] !== '' && r[1] !== '')
    .map(r => ({ date: ymd(r[1]), merchant: String(r[2]), category: String(r[3]), amount: num(r[4]) }));

  // Salary tab: A month (budget month), B salary in EUR, C source. Empty months are skipped.
  const salSh = ss.getSheetByName('Salary');
  const salary = salSh && salSh.getLastRow() > 1
    ? salSh.getRange(2, 1, salSh.getLastRow() - 1, 3).getValues()
      .filter(r => r[0] !== '' && num(r[1]) > 0)
      .map(r => ({ month: ym(r[0]), amount: num(r[1]), estimate: /estimate/i.test(String(r[2])) }))
    : [];

  const session = getSession_('revolut');
  let renewUrl = '';
  try { renewUrl = connectUrl_('revolut'); } catch (e) { /* REDIRECT_URL not set */ }
  // One entry per connected bank, for the footer and the expiry warning.
  const connections = BANK_IDS.filter(bank => getSession_(bank)).map(bank => {
    let url = '';
    try { url = connectUrl_(bank); } catch (e) { /* REDIRECT_URL not set */ }
    return { bank: BANKS[bank].name, validUntil: getSession_(bank).valid_until || '', renewUrl: url };
  });
  return {
    months, cats, tx, salary,
    syncedAt: props().getProperty('LAST_SYNC') || '',
    validUntil: (session && session.valid_until) || '',
    renewUrl,
    connections,
    now: (() => { try { return getMoneyNow_(); } catch (e) { console.log('getMoneyNow_: ' + e.message); return null; } })(),
  };
}

function startAuth_(bank) {
  bank = bank || 'revolut';
  const cfg = BANKS[bank], country = cfg.country();
  const aspsp = (eb_('get', '/aspsps', null, { country }).aspsps || [])
    .find(a => cfg.match.test(a.name) && (!a.psu_types || a.psu_types.includes('personal')));
  if (!aspsp) throw new Error(`${cfg.name} not found for ${country}. Run listBanks() to check.`);

  const seconds = aspsp.maximum_consent_validity || 90 * 86400;
  const validUntil = new Date(Date.now() + (seconds - 600) * 1000).toISOString();
  const state = Utilities.getUuid();
  props().setProperties({ AUTH_STATE: state, AUTH_BANK: bank, AUTH_VALID_UNTIL: validUntil });

  return eb_('post', '/auth', {
    access: { valid_until: validUntil },
    aspsp: { name: aspsp.name, country: aspsp.country },
    state,
    redirect_url: redirectUrl_(),
    psu_type: 'personal',
  }).url;
}

function finishAuth_(code, state) {
  const expected = props().getProperty('AUTH_STATE');
  if (!expected || state !== expected) throw new Error('This link is stale. Open the web app again and restart.');
  const bank = props().getProperty('AUTH_BANK') || 'revolut';
  const cfg = BANKS[bank];
  const s = eb_('post', '/sessions', { code });
  const session = {
    session_id: s.session_id,
    accounts: (s.accounts || []).map(a => (typeof a === 'string'
      ? { uid: a, label: `${cfg.name} ${a.slice(0, 8)}` }
      : { uid: a.uid, label: cfg.label(a) })),
    valid_until: (s.access && s.access.valid_until) || props().getProperty('AUTH_VALID_UNTIL'),
  };
  props().setProperty(cfg.prop, JSON.stringify(session));
  props().deleteProperty('AUTH_STATE');
  props().deleteProperty('AUTH_BANK');
  return { session, bank };
}

function accountLabel_(a) {
  const iban = (a.account_id && a.account_id.iban) || '';
  return [a.currency, a.name, iban ? '…' + iban.slice(-4) : ''].filter(Boolean).join(' ') || a.uid.slice(0, 8);
}

// Re-reads a consent's account list from Enable Banking and saves it (with labels from the account
// details). Also records the consent status Enable Banking reports, for the Balances status rows.
function refreshAccounts_(bank) {
  const cfg = BANKS[bank], session = getSession_(bank);
  const r = eb_('get', `/sessions/${encodeURIComponent(session.session_id)}`);
  const uids = (r.accounts || []).map(a => (typeof a === 'string' ? a : a.uid)).filter(Boolean);
  session.accounts = uids.map(uid => {
    try {
      return { uid, label: cfg.label(Object.assign({ uid }, eb_('get', `/accounts/${encodeURIComponent(uid)}/details`))) };
    } catch (err) {
      return { uid, label: `${cfg.name} ${uid.slice(0, 8)}` };
    }
  });
  session.status = r.status || '';
  session.refreshed_at = new Date().toISOString();
  props().setProperty(cfg.prop, JSON.stringify(session));
  return session;
}

function getSession_(bank) {
  const raw = props().getProperty(BANKS[bank || 'revolut'].prop);
  return raw ? JSON.parse(raw) : null;
}

/* ---------------- Enable Banking API ---------------- */

function eb_(method, path, payload, query) {
  let url = EB_API + path;
  if (query) {
    url += '?' + Object.keys(query).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(query[k])).join('&');
  }
  const opts = {
    method,
    headers: { Authorization: 'Bearer ' + jwt_() },
    contentType: 'application/json',
    muteHttpExceptions: true,
  };
  if (payload) opts.payload = JSON.stringify(payload);
  const res = UrlFetchApp.fetch(url, opts);
  const code = res.getResponseCode();
  const text = res.getContentText();
  if (code >= 300) throw new Error(`${method.toUpperCase()} ${path} -> ${code}: ${text}`);
  return JSON.parse(text);
}

function jwt_() {
  const appId = props().getProperty('EB_APP_ID');
  const rawKey = props().getProperty('EB_PRIVATE_KEY');
  if (!appId || !rawKey) throw new Error('Set EB_APP_ID and EB_PRIVATE_KEY in Script properties.');
  const now = Math.floor(Date.now() / 1000);
  const enc = o => Utilities.base64EncodeWebSafe(JSON.stringify(o)).replace(/=+$/, '');
  const input = enc({ typ: 'JWT', alg: 'RS256', kid: appId }) + '.' +
    enc({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat: now, exp: now + 3600 });
  const sig = Utilities.computeRsaSha256Signature(input, normalizePem_(rawKey));
  return input + '.' + Utilities.base64EncodeWebSafe(sig).replace(/=+$/, '');
}

// Script properties often lose line breaks when you paste; rebuild a valid PEM.
function normalizePem_(raw) {
  const s = String(raw).trim();
  const m = s.match(/-+\s*BEGIN\s+([A-Z ]+?)\s*-+([\s\S]*?)-+\s*END/);
  let type = 'PRIVATE KEY';
  let body;
  if (m) {
    type = m[1].trim();
    body = m[2];
  } else if (/^[A-Za-z0-9+\/=\s]+$/.test(s) && s.replace(/\s/g, '').length > 500) {
    body = s; // only the base64 part was pasted
  } else {
    throw new Error(`EB_PRIVATE_KEY doesn't look like a key: it starts with "${s.slice(0, 12)}" ` +
      `and is ${s.length} characters long (a key is usually 1,600-1,800).`);
  }
  if (type !== 'PRIVATE KEY') {
    throw new Error(`Key type is "${type}", but Apps Script needs a "PRIVATE KEY" (PKCS#8) key.`);
  }
  body = body.replace(/[^A-Za-z0-9+\/=]/g, '').match(/.{1,64}/g).join('\n');
  return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;
}

/* ---------------- Helpers ---------------- */

function redirectUrl_() {
  const url = props().getProperty('REDIRECT_URL');
  if (!url) throw new Error('Set REDIRECT_URL in Script properties (your web app URL).');
  return url;
}

function notify_(subject, body) {
  MailApp.sendEmail(Session.getEffectiveUser().getEmail(), '[Expense tracker] ' + subject, body);
}

function page_(title, html) {
  return HtmlService.createHtmlOutput(
    `<div style="font-family:sans-serif;max-width:480px;margin:40px auto;padding:0 16px;line-height:1.5">` +
    `<h2>${esc_(title)}</h2><div>${html}</div></div>`)
    .setTitle(title)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function getOrCreate_(ss, name) {
  return ss.getSheetByName(name) || ss.insertSheet(name);
}

function parseDate_(s) {
  if (!s) return '';
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function fmtDate_(d) {
  return Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

function addDays_(d, n) {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}

function esc_(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}