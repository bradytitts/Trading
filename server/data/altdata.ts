import { unzipSync, strFromU8 } from 'fflate';
import { config } from '../config.js';
import { getDb, now, parseJson } from '../db.js';
import type { Bar } from '../broker/types.js';
import { BASE_UNIVERSE, DELISTED, SEARCH_UNIVERSE } from '../agents/universe.js';

/**
 * Free "alternative data", stored with the date each item became PUBLIC so backtests can't
 * peek ahead:
 *  - Insider purchases: executives/directors buying their own company's stock on the open
 *    market (SEC Form 4, code "P"). Same source sites like OpenInsider show.
 *  - Company quality: yearly revenue and net income from SEC 10-K filings (XBRL company facts),
 *    using the first-filed numbers and their filing date.
 *  - Short selling activity: FINRA daily short-sale volume.
 */

export const ALT_SOURCES = ['insider', 'fundamentals', 'short_volume'] as const;
export type AltSource = (typeof ALT_SOURCES)[number];

// Tables are created in db.ts (alt_* tables).

/* ---------------- HTTP (polite, throttled) ---------------- */

const FALLBACK_UA = 'AI-Trading-Lab research-data client';
const lastCall = new Map<string, number>();

async function throttle(host: string, perSec: number) {
  const gap = 1000 / perSec;
  const t = lastCall.get(host) ?? 0;
  const wait = t + gap - Date.now();
  lastCall.set(host, Math.max(Date.now(), t + gap));
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

export class HttpStatusError extends Error {
  constructor(public status: number, msg: string) {
    super(msg);
  }
}

type Fetcher = (url: string, headers: Record<string, string>) => Promise<{ status: number; body: Uint8Array }>;
let fetcher: Fetcher = async (url, headers) => {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(120_000) });
  return { status: res.status, body: new Uint8Array(await res.arrayBuffer()) };
};
/** Tests only. */
export function setAltFetcher(f: Fetcher | null) {
  fetcher =
    f ??
    (async (url, headers) => {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(120_000) });
      return { status: res.status, body: new Uint8Array(await res.arrayBuffer()) };
    });
}

async function get(url: string, opts: { sec?: boolean } = {}): Promise<Uint8Array> {
  const host = new URL(url).host;
  for (let attempt = 0; ; attempt++) {
    await throttle(host, opts.sec ? 6 : 8); // SEC allows at most 10 requests/second
    const ua = opts.sec ? config.secUserAgent : config.secUserAgent || FALLBACK_UA;
    const r = await fetcher(url, { 'User-Agent': ua, 'Accept-Encoding': 'gzip, deflate' });
    if (r.status === 200) return r.body;
    if ((r.status === 429 || r.status >= 500) && attempt < 3) {
      await new Promise((res) => setTimeout(res, 2000 * (attempt + 1)));
      continue;
    }
    throw new HttpStatusError(r.status, `${url} -> HTTP ${r.status}`);
  }
}
const getJson = async <T>(url: string, opts: { sec?: boolean } = {}) => JSON.parse(strFromU8(await get(url, opts))) as T;

/* ---------------- helpers ---------------- */

/** Alpaca writes BRK.B, SEC writes BRK-B. */
const secSym = (s: string) => s.toUpperCase().replace(/\./g, '-');
const fromSecSym = (s: string) => s.toUpperCase().trim().replace(/-/g, '.');

const MONTHS: Record<string, string> = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
/** Accepts 31-MAR-2023, 2023-03-31, 03/31/2023. */
export function normDate(s: string | undefined | null): string | null {
  if (!s) return null;
  const t = s.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(t);
  if (m && MONTHS[m[2].toUpperCase()]) return `${m[3]}-${MONTHS[m[2].toUpperCase()]}-${m[1].padStart(2, '0')}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return null;
}

/** Parse a tab-separated file with a header row into objects keyed by UPPERCASE column name. */
export function parseTsv(text: string): Record<string, string>[] {
  const lines = text.split(/\r?\n/);
  const head = (lines.shift() ?? '').split('\t').map((h) => h.trim().toUpperCase());
  const out: Record<string, string>[] = [];
  for (const line of lines) {
    if (!line) continue;
    const cells = line.split('\t');
    const o: Record<string, string> = {};
    for (let i = 0; i < head.length; i++) o[head[i]] = cells[i] ?? '';
    out.push(o);
  }
  return out;
}

function setStatus(source: AltSource, ok: boolean, detail: Record<string, unknown>) {
  getDb().prepare('INSERT INTO alt_status(source, updated_at, ok, detail) VALUES (?,?,?,?) ON CONFLICT(source) DO UPDATE SET updated_at=excluded.updated_at, ok=excluded.ok, detail=excluded.detail')
    .run(source, now(), ok ? 1 : 0, JSON.stringify(detail));
}
const fileDone = (key: string) => Boolean(getDb().prepare('SELECT 1 FROM alt_files WHERE key = ?').get(key));
const markFile = (key: string, status: string) =>
  getDb().prepare('INSERT INTO alt_files(key, fetched_at, status) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET fetched_at=excluded.fetched_at, status=excluded.status').run(key, now(), status);

/** Symbols we keep data for. */
export function altSymbols(): string[] {
  return [...new Set([...SEARCH_UNIVERSE, ...BASE_UNIVERSE])];
}

/* ---------------- 1. Insider purchases ---------------- */

const insertBuy = () =>
  getDb().prepare('INSERT OR IGNORE INTO alt_insider_buys(accession, owner_cik, symbol, filed, trans_date, shares, price, value, owner_name, relationship) VALUES (?,?,?,?,?,?,?,?,?,?)');

/**
 * SEC "Insider Transactions Data Sets": one zip per quarter with every Form 3/4/5 filed.
 * Keeps only open-market purchases (code P, acquired) in our symbols.
 */
export function parseForm345Zip(zip: Uint8Array, wanted: Set<string>) {
  const files = unzipSync(zip, { filter: (f) => /(^|\/)(SUBMISSION|REPORTINGOWNER|NONDERIV_TRANS)\.tsv$/i.test(f.name) });
  const pick = (n: string) => Object.entries(files).find(([k]) => new RegExp(`(^|/)${n}\\.tsv$`, 'i').test(k))?.[1];
  const sub = pick('SUBMISSION');
  const own = pick('REPORTINGOWNER');
  const nd = pick('NONDERIV_TRANS');
  if (!sub || !nd) throw new Error(`zip is missing SUBMISSION.tsv or NONDERIV_TRANS.tsv (found: ${Object.keys(files).join(', ') || 'none'})`);
  const subs = new Map<string, { symbol: string; filed: string; cik: string }>();
  for (const r of parseTsv(strFromU8(sub))) {
    const sym = fromSecSym(r.ISSUERTRADINGSYMBOL ?? '');
    if (!wanted.has(sym)) continue;
    const filed = normDate(r.FILING_DATE);
    if (!filed) continue;
    subs.set(r.ACCESSION_NUMBER, { symbol: sym, filed, cik: (r.ISSUERCIK ?? '').trim() });
  }
  const owners = new Map<string, { cik: string; name: string; rel: string }[]>();
  if (own) {
    for (const r of parseTsv(strFromU8(own))) {
      if (!subs.has(r.ACCESSION_NUMBER)) continue;
      owners.set(r.ACCESSION_NUMBER, [...(owners.get(r.ACCESSION_NUMBER) ?? []), { cik: r.RPTOWNERCIK ?? '', name: r.RPTOWNERNAME ?? '', rel: r.RPTOWNER_RELATIONSHIP ?? '' }]);
    }
  }
  const buys: { accession: string; ownerCik: string; symbol: string; filed: string; transDate: string | null; shares: number; price: number; value: number; ownerName: string; relationship: string }[] = [];
  const ciks = new Map<string, string>();
  for (const r of parseTsv(strFromU8(nd))) {
    const s = subs.get(r.ACCESSION_NUMBER);
    if (!s) continue;
    if ((r.TRANS_CODE ?? '').trim().toUpperCase() !== 'P') continue;
    if ((r.TRANS_ACQUIRED_DISP_CD ?? 'A').trim().toUpperCase() !== 'A') continue;
    const shares = Number(r.TRANS_SHARES);
    const price = Number(r.TRANS_PRICEPERSHARE);
    if (!(shares > 0 && price > 0)) continue;
    const o = owners.get(r.ACCESSION_NUMBER)?.[0];
    buys.push({ accession: r.ACCESSION_NUMBER, ownerCik: o?.cik ?? '', symbol: s.symbol, filed: s.filed, transDate: normDate(r.TRANS_DATE), shares, price, value: shares * price, ownerName: o?.name ?? '', relationship: o?.rel ?? '' });
    if (s.cik) ciks.set(s.symbol, s.cik);
  }
  return { buys, ciks };
}

/** One Form 4 XML document (recent filings, before the quarterly data set exists). */
export function parseForm4Xml(xml: string, accession: string, filed: string) {
  const tag = (src: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i').exec(src)?.[1] ?? null;
  const val = (src: string | null, name: string) => {
    if (!src) return null;
    const inner = tag(src, name);
    if (inner === null) return null;
    return (tag(inner, 'value') ?? inner).replace(/<[^>]+>/g, '').trim();
  };
  const issuer = tag(xml, 'issuer');
  const symbol = fromSecSym(val(issuer, 'issuerTradingSymbol') ?? '');
  const ownerBlock = tag(xml, 'reportingOwner');
  const ownerId = ownerBlock ? tag(ownerBlock, 'reportingOwnerId') : null;
  const relBlock = ownerBlock ? tag(ownerBlock, 'reportingOwnerRelationship') : null;
  const rel = relBlock
    ? ['isDirector:Director', 'isOfficer:Officer', 'isTenPercentOwner:TenPercentOwner', 'isOther:Other']
        .filter((x) => ['1', 'true'].includes((val(relBlock, x.split(':')[0]) ?? '').toLowerCase()))
        .map((x) => x.split(':')[1])
        .join(',')
    : '';
  const out: { accession: string; ownerCik: string; symbol: string; filed: string; transDate: string | null; shares: number; price: number; value: number; ownerName: string; relationship: string }[] = [];
  const table = tag(xml, 'nonDerivativeTable') ?? '';
  for (const m of table.matchAll(/<nonDerivativeTransaction>([\s\S]*?)<\/nonDerivativeTransaction>/gi)) {
    const t = m[1];
    const coding = tag(t, 'transactionCoding');
    if ((val(coding, 'transactionCode') ?? '').toUpperCase() !== 'P') continue;
    const amts = tag(t, 'transactionAmounts');
    if ((val(amts, 'transactionAcquiredDisposedCode') ?? 'A').toUpperCase() !== 'A') continue;
    const shares = Number(val(amts, 'transactionShares'));
    const price = Number(val(amts, 'transactionPricePerShare'));
    if (!(shares > 0 && price > 0)) continue;
    out.push({ accession, ownerCik: val(ownerId, 'rptOwnerCik') ?? '', symbol, filed, transDate: normDate(val(t, 'transactionDate')), shares, price, value: shares * price, ownerName: val(ownerId, 'rptOwnerName') ?? '', relationship: rel });
  }
  return out;
}

export const quarterUrl = (y: number, q: number) => `https://www.sec.gov/files/structureddata/data/form-345-data-sets/${y}q${q}_form345.zip`;

function quartersBetween(from: { y: number; q: number }, to: { y: number; q: number }) {
  const out: { y: number; q: number }[] = [];
  for (let y = from.y, q = from.q; y < to.y || (y === to.y && q <= to.q); q === 4 ? ((q = 1), y++) : q++) out.push({ y, q });
  return out;
}

async function refreshInsider(progress: (s: string) => void) {
  const wanted = new Set(altSymbols());
  const ins = insertBuy();
  const nowD = new Date();
  const curQ = Math.floor(nowD.getUTCMonth() / 3) + 1;
  const lastDone = curQ === 1 ? { y: nowD.getUTCFullYear() - 1, q: 4 } : { y: nowD.getUTCFullYear(), q: curQ - 1 };
  const qs = quartersBetween({ y: 2015, q: 3 }, lastDone);
  let loaded = 0;
  let missing = 0;
  const errors: string[] = [];
  let coveredThrough: string | null = null;
  for (const [i, { y, q }] of qs.entries()) {
    const key = `f345:${y}q${q}`;
    // Quarters that 404 (not yet published) are retried on the next refresh.
    if ((getDb().prepare('SELECT status FROM alt_files WHERE key = ?').get(key) as { status: string } | undefined)?.status === 'ok') {
      loaded++;
      coveredThrough = `${y}-${String(q * 3).padStart(2, '0')}-${q === 1 || q === 4 ? '31' : '30'}`;
      continue;
    }
    progress(`insider data: quarter ${y} Q${q} (${i + 1}/${qs.length})`);
    try {
      const zip = await get(quarterUrl(y, q), { sec: true });
      const { buys, ciks } = parseForm345Zip(zip, wanted);
      const tx = getDb().transaction(() => {
        for (const b of buys) ins.run(b.accession, b.ownerCik, b.symbol, b.filed, b.transDate, b.shares, b.price, b.value, b.ownerName, b.relationship);
        for (const [s, c] of ciks) getDb().prepare('INSERT OR IGNORE INTO alt_symbol_cik(symbol, cik) VALUES (?,?)').run(s, c);
      });
      tx();
      markFile(key, 'ok');
      loaded++;
      coveredThrough = `${y}-${String(q * 3).padStart(2, '0')}-${q === 1 || q === 4 ? '31' : '30'}`;
    } catch (e) {
      if (e instanceof HttpStatusError && e.status === 404) missing++;
      else errors.push(`${y}Q${q}: ${(e as Error).message}`);
    }
  }
  // Filings since the last published quarter: per company, Form 4 XML.
  const recent = await refreshRecentForm4(coveredThrough, progress, errors);
  const rows = (getDb().prepare('SELECT COUNT(*) n, MIN(filed) a, MAX(filed) b FROM alt_insider_buys').get() as { n: number; a: string | null; b: string | null });
  setStatus('insider', loaded > 0 && rows.n > 0, { quarters: qs.length, loaded, missing, purchases: rows.n, from: rows.a, to: rows.b, recentFilingsChecked: recent, errors: errors.slice(0, 5) });
}

async function tickerCiks(): Promise<Map<string, string>> {
  const m = new Map<string, string>();
  try {
    const j = await getJson<Record<string, { cik_str: number; ticker: string }>>('https://www.sec.gov/files/company_tickers.json', { sec: true });
    for (const v of Object.values(j)) m.set(fromSecSym(v.ticker), String(v.cik_str));
    const tx = getDb().transaction(() => {
      for (const [s, c] of m) getDb().prepare('INSERT INTO alt_symbol_cik(symbol, cik) VALUES (?,?) ON CONFLICT(symbol) DO UPDATE SET cik=excluded.cik').run(s, c);
    });
    tx();
  } catch {
    /* fall back to stored mapping */
  }
  for (const r of getDb().prepare('SELECT symbol, cik FROM alt_symbol_cik').all() as { symbol: string; cik: string }[]) if (!m.has(r.symbol)) m.set(r.symbol, r.cik);
  return m;
}

async function refreshRecentForm4(since: string | null, progress: (s: string) => void, errors: string[]) {
  const cutoff = since ?? new Date(Date.now() - 120 * 86_400_000).toISOString().slice(0, 10);
  const ciks = await tickerCiks();
  const delisted = new Set(DELISTED.map((d) => d.symbol));
  const syms = altSymbols().filter((s) => !delisted.has(s) && ciks.has(s));
  const ins = insertBuy();
  let checked = 0;
  for (const [i, sym] of syms.entries()) {
    progress(`recent insider filings: ${sym} (${i + 1}/${syms.length})`);
    try {
      const cik = ciks.get(sym)!;
      const sub = await getJson<{ filings?: { recent?: { accessionNumber: string[]; filingDate: string[]; form: string[]; primaryDocument: string[] } } }>(`https://data.sec.gov/submissions/CIK${cik.padStart(10, '0')}.json`, { sec: true });
      const r = sub.filings?.recent;
      if (!r) continue;
      for (let k = 0; k < r.form.length; k++) {
        if (r.form[k] !== '4' || r.filingDate[k] <= cutoff) continue;
        const key = `f4:${r.accessionNumber[k]}`;
        if (fileDone(key)) continue;
        const doc = r.primaryDocument[k].replace(/^xslF345X\d+\//, '');
        const xml = strFromU8(await get(`https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${r.accessionNumber[k].replace(/-/g, '')}/${doc}`, { sec: true }));
        for (const b of parseForm4Xml(xml, r.accessionNumber[k], r.filingDate[k])) ins.run(b.accession, b.ownerCik, sym, b.filed, b.transDate, b.shares, b.price, b.value, b.ownerName, b.relationship);
        markFile(key, 'ok');
        checked++;
      }
    } catch (e) {
      if (errors.length < 20) errors.push(`${sym} recent Form 4: ${(e as Error).message}`);
    }
  }
  return checked;
}

/* ---------------- 2. Company quality (10-K revenue & net income) ---------------- */

const REVENUE_TAGS = ['Revenues', 'RevenueFromContractWithCustomerExcludingAssessedTax', 'SalesRevenueNet', 'RevenueFromContractWithCustomerIncludingAssessedTax', 'SalesRevenueGoodsNet'];

type Fact = { end: string; val: number; form?: string; fp?: string; filed: string; start?: string };

/** Annual values from company facts, keeping the FIRST-filed number for each fiscal year (point-in-time). */
export function annualSeries(facts: Record<string, { units?: Record<string, Fact[]> }>, tags: string[]) {
  const best = new Map<string, Fact>();
  for (const tag of tags) {
    for (const f of facts[tag]?.units?.USD ?? []) {
      if (!f.form?.startsWith('10-K') || f.fp !== 'FY') continue;
      // Full-year duration only (~1 year between start and end).
      if (f.start && Math.abs(Date.parse(f.end) - Date.parse(f.start) - 365 * 86_400_000) > 40 * 86_400_000) continue;
      const cur = best.get(f.end);
      if (!cur || f.filed < cur.filed) best.set(f.end, f);
    }
    if (best.size) break; // first tag the company actually uses
  }
  return best;
}

async function refreshFundamentals(progress: (s: string) => void) {
  const ciks = await tickerCiks();
  const etfs = new Set(['SPY', 'QQQ', 'IWM', 'DIA', 'MDY', 'XLK', 'XLF', 'XLE', 'XLV', 'XLY', 'XLP', 'XLI', 'XLU', 'XLB', 'XLRE', 'XLC', 'SMH', 'XBI', 'IBB', 'KRE', 'XHB', 'XRT', 'GDX', 'GLD', 'SLV', 'TLT', 'IEF', 'LQD', 'HYG', 'EFA', 'EEM', 'EWJ', 'FXI', 'VNQ']);
  const syms = altSymbols().filter((s) => !etfs.has(s));
  let got = 0;
  const noCik: string[] = [];
  const errors: string[] = [];
  const up = getDb().prepare('INSERT INTO alt_fundamentals(symbol, period_end, filed, revenue, net_income) VALUES (?,?,?,?,?) ON CONFLICT(symbol, period_end) DO UPDATE SET filed=MIN(filed, excluded.filed), revenue=COALESCE(excluded.revenue, revenue), net_income=COALESCE(excluded.net_income, net_income)');
  for (const [i, sym] of syms.entries()) {
    const cik = ciks.get(sym);
    if (!cik) {
      noCik.push(sym);
      continue;
    }
    progress(`company financials: ${sym} (${i + 1}/${syms.length})`);
    try {
      const j = await getJson<{ facts?: { 'us-gaap'?: Record<string, { units?: Record<string, Fact[]> }> } }>(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik.padStart(10, '0')}.json`, { sec: true });
      const g = j.facts?.['us-gaap'] ?? {};
      const rev = annualSeries(g, REVENUE_TAGS);
      const ni = annualSeries(g, ['NetIncomeLoss', 'ProfitLoss']);
      const ends = new Set([...rev.keys(), ...ni.keys()]);
      const tx = getDb().transaction(() => {
        for (const e of ends) {
          const filed = [rev.get(e)?.filed, ni.get(e)?.filed].filter(Boolean).sort()[0]!;
          up.run(sym, e, filed, rev.get(e)?.val ?? null, ni.get(e)?.val ?? null);
        }
      });
      tx();
      if (ends.size) got++;
    } catch (e) {
      if (errors.length < 10) errors.push(`${sym}: ${(e as Error).message}`);
    }
  }
  const rows = getDb().prepare('SELECT COUNT(DISTINCT symbol) s, COUNT(*) n, MIN(filed) a FROM alt_fundamentals').get() as { s: number; n: number; a: string | null };
  setStatus('fundamentals', got > 0, { companies: rows.s, yearlyReports: rows.n, earliestFiled: rows.a, noCik, errors });
}

/* ---------------- 3. Short-sale volume (FINRA) ---------------- */

/** CNMS = all FINRA facilities combined (published since mid-2018). Older days: add up the separate facility files. */
export const FINRA_FACILITIES = ['FNSQ', 'FNYX', 'FNQC'];
export const finraUrl = (d: string, file = 'CNMS') => `https://cdn.finra.org/equity/regsho/daily/${file}shvol${d.replace(/-/g, '')}.txt`;

async function finraDay(d: string, wanted: Set<string>) {
  try {
    return parseFinra(strFromU8(await get(finraUrl(d))), wanted, d);
  } catch (e) {
    if (!(e instanceof HttpStatusError && (e.status === 404 || e.status === 403))) throw e;
  }
  const sum = new Map<string, { symbol: string; date: string; shortVol: number; totalVol: number }>();
  let found = 0;
  for (const f of FINRA_FACILITIES) {
    try {
      for (const r of parseFinra(strFromU8(await get(finraUrl(d, f))), wanted, d)) {
        const cur = sum.get(r.symbol);
        if (cur) {
          cur.shortVol += r.shortVol;
          cur.totalVol += r.totalVol;
        } else sum.set(r.symbol, { ...r });
      }
      found++;
    } catch (e) {
      if (!(e instanceof HttpStatusError && (e.status === 404 || e.status === 403))) throw e;
    }
  }
  if (!found) throw new HttpStatusError(404, `no FINRA short-volume file for ${d}`);
  return [...sum.values()];
}

/** FINRA daily file: Date|Symbol|ShortVolume|ShortExemptVolume|TotalVolume|Market */
export function parseFinra(text: string, wanted: Set<string>, date: string) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  const head = (lines.shift() ?? '').split('|').map((h) => h.trim().toLowerCase());
  const iS = head.indexOf('symbol');
  const iSv = head.indexOf('shortvolume');
  const iTv = head.indexOf('totalvolume');
  if (iS < 0 || iSv < 0 || iTv < 0) throw new Error(`unexpected FINRA header: ${head.join('|')}`);
  const out: { symbol: string; date: string; shortVol: number; totalVol: number }[] = [];
  for (const l of lines) {
    const c = l.split('|');
    const sym = fromSecSym((c[iS] ?? '').replace(/\//g, '.'));
    if (!wanted.has(sym)) continue;
    const sv = Number(c[iSv]);
    const tv = Number(c[iTv]);
    if (tv > 0 && sv >= 0) out.push({ symbol: sym, date, shortVol: sv, totalVol: tv });
  }
  return out;
}

async function refreshShortVolume(progress: (s: string) => void) {
  const wanted = new Set(altSymbols());
  const up = getDb().prepare('INSERT OR REPLACE INTO alt_short_volume(symbol, date, short_vol, total_vol) VALUES (?,?,?,?)');
  const days: string[] = [];
  for (let d = new Date(Date.UTC(2015, 5, 1)); d.getTime() < Date.now() - 86_400_000; d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) days.push(d.toISOString().slice(0, 10));
  }
  let ok = 0;
  let missing = 0;
  const errors: string[] = [];
  for (const [i, d] of days.entries()) {
    const key = `finra:${d}`;
    if (fileDone(key)) {
      ok++;
      continue;
    }
    if (i % 20 === 0) progress(`short-sale volume: ${d} (${i + 1}/${days.length})`);
    try {
      const rows = await finraDay(d, wanted);
      getDb().transaction(() => rows.forEach((r) => up.run(r.symbol, r.date, r.shortVol, r.totalVol)))();
      markFile(key, 'ok');
      ok++;
    } catch (e) {
      // Holidays have no file. Old days that 404 are remembered so they aren't retried forever.
      if (e instanceof HttpStatusError && (e.status === 404 || e.status === 403)) {
        missing++;
        if (Date.parse(d) < Date.now() - 7 * 86_400_000) markFile(key, 'missing');
      } else if (errors.length < 10) errors.push(`${d}: ${(e as Error).message}`);
    }
  }
  const rows = getDb().prepare('SELECT COUNT(*) n, MIN(date) a, MAX(date) b FROM alt_short_volume').get() as { n: number; a: string | null; b: string | null };
  setStatus('short_volume', rows.n > 0, { daysChecked: days.length, daysWithData: ok, missing, rows: rows.n, from: rows.a, to: rows.b, errors });
}

/* ---------------- refresh job ---------------- */

let refreshing: string | null = null;
export const altRefreshProgress = () => refreshing;

export function startAltRefresh(): { ok: boolean; error?: string } {
  if (refreshing) return { ok: false, error: 'Research data download already running' };
  refreshing = 'starting';
  void (async () => {
    const progress = (s: string) => (refreshing = s);
    try {
      if (config.secUserAgent) {
        await refreshInsider(progress).catch((e) => setStatus('insider', false, { error: (e as Error).message }));
        await refreshFundamentals(progress).catch((e) => setStatus('fundamentals', false, { error: (e as Error).message }));
      } else {
        const msg = { error: 'SEC_USER_AGENT is not set. Add it in Railway → Variables (e.g. "AI-Trading-Lab you@example.com") to enable SEC data.' };
        setStatus('insider', false, msg);
        setStatus('fundamentals', false, msg);
      }
      await refreshShortVolume(progress).catch((e) => setStatus('short_volume', false, { error: (e as Error).message }));
      getDb().prepare("INSERT INTO settings(key, value, updated_at) VALUES ('alt.lastRefreshAt', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(JSON.stringify(now()), now());
    } finally {
      refreshing = null;
    }
  })();
  return { ok: true };
}

export function altStatus() {
  const rows = getDb().prepare('SELECT * FROM alt_status').all() as { source: string; updated_at: string; ok: number; detail: string }[];
  const last = getDb().prepare("SELECT value FROM settings WHERE key = 'alt.lastRefreshAt'").get() as { value: string } | undefined;
  return {
    secConfigured: Boolean(config.secUserAgent),
    running: refreshing,
    lastRefreshAt: last ? parseJson<string | null>(last.value, null) : null,
    readyForSearch: altReadyForSearch(),
    latestBuys: latestInsiderBuys(40),
    sources: Object.fromEntries(ALT_SOURCES.map((s) => {
      const r = rows.find((x) => x.source === s);
      return [s, r ? { ok: Boolean(r.ok), updatedAt: r.updated_at, detail: parseJson(r.detail, {}) } : null];
    })),
  };
}

export function recentInsiderBuys(symbol: string, limit = 25) {
  return getDb().prepare('SELECT symbol, filed, trans_date, owner_name, relationship, shares, price, value FROM alt_insider_buys WHERE symbol = ? ORDER BY filed DESC LIMIT ?').all(symbol, limit);
}

/** Latest insider purchases across all symbols (for the Research Data page). */
export function latestInsiderBuys(limit = 40) {
  return getDb().prepare('SELECT symbol, filed, trans_date, owner_name, relationship, shares, price, value FROM alt_insider_buys ORDER BY filed DESC, value DESC LIMIT ?').all(limit);
}

/** Enough insider and financial history to test on 2016–2018? */
export function altReadyForSearch(): { ready: boolean; why: string } {
  const db = getDb();
  const ins = db.prepare("SELECT COUNT(*) n FROM alt_insider_buys WHERE filed <= '2018-12-31'").get() as { n: number };
  const fun = db.prepare("SELECT COUNT(DISTINCT symbol) n FROM alt_fundamentals WHERE filed <= '2018-12-31'").get() as { n: number };
  if (ins.n < 50) return { ready: false, why: `only ${ins.n} insider purchases on or before 2018 are downloaded` };
  if (fun.n < 30) return { ready: false, why: `company financials for only ${fun.n} companies on or before 2018 are downloaded` };
  return { ready: true, why: '' };
}

/* ---------------- point-in-time features ---------------- */

export interface AltSeries {
  /** Insider purchases, sorted by the date they became public. */
  purchases: { filed: string; owner: string; value: number }[];
  /** Per bar: distinct insiders buying in the last 30 days (by filing date). */
  buyers30: number[];
  /** Per bar: latest yearly report (filed on/before the bar) shows a profit and non-shrinking revenue. null = no data (ETFs). */
  qualityOk: (boolean | null)[];
  /** Per bar: where the 20-day short-volume share ranks within its own past year (0 = lowest, 1 = highest). */
  shortPct: (number | null)[];
}

const day = (t: string) => t.slice(0, 10);

export function buildAltSeries(bars: Bar[], src: { purchases: { filed: string; owner: string; value: number }[]; fundamentals: { period_end: string; filed: string; revenue: number | null; net_income: number | null }[]; shortVol: Map<string, number> }): AltSeries {
  const n = bars.length;
  const P = [...src.purchases].sort((a, b) => a.filed.localeCompare(b.filed));
  const buyers30 = new Array(n).fill(0);
  for (let i = 0, lo = 0, hi = 0; i < n; i++) {
    const d = day(bars[i].t);
    const from = new Date(Date.parse(d) - 30 * 86_400_000).toISOString().slice(0, 10);
    while (hi < P.length && P[hi].filed <= d) hi++;
    while (lo < hi && P[lo].filed <= from) lo++;
    buyers30[i] = new Set(P.slice(lo, hi).map((p) => p.owner || `${p.filed}:${p.value}`)).size;
  }
  const F = [...src.fundamentals].sort((a, b) => a.filed.localeCompare(b.filed));
  const qualityOk: (boolean | null)[] = new Array(n).fill(null);
  for (let i = 0, k = 0; i < n; i++) {
    const d = day(bars[i].t);
    while (k < F.length && F[k].filed <= d) k++;
    // Latest two fiscal years known on day d.
    const known = F.slice(0, k).sort((a, b) => a.period_end.localeCompare(b.period_end));
    const last = known.at(-1);
    const prev = known.at(-2);
    if (!last || last.net_income === null) continue;
    const profitable = last.net_income > 0;
    const growing = last.revenue === null || !prev || prev.revenue === null || prev.revenue <= 0 ? true : last.revenue >= prev.revenue;
    qualityOk[i] = profitable && growing;
  }
  const ratio: (number | null)[] = bars.map((b) => src.shortVol.get(day(b.t)) ?? null);
  const r20: (number | null)[] = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const w = ratio.slice(Math.max(0, i - 19), i + 1).filter((x): x is number => x !== null);
    if (w.length >= 10) r20[i] = Math.round((w.reduce((a, b) => a + b, 0) / w.length) * 1e6) / 1e6;
  }
  const shortPct: (number | null)[] = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (r20[i] === null) continue;
    const hist = r20.slice(Math.max(0, i - 250), i).filter((x): x is number => x !== null);
    if (hist.length < 60) continue;
    shortPct[i] = hist.filter((x) => x < (r20[i] as number)).length / hist.length;
  }
  return { purchases: P, buyers30, qualityOk, shortPct };
}

/** Load stored data for one symbol and align it to its bars. */
export function altSeriesFromDb(symbol: string, bars: Bar[]): AltSeries {
  const db = getDb();
  const purchases = db.prepare('SELECT filed, owner_cik AS owner, value FROM alt_insider_buys WHERE symbol = ? ORDER BY filed').all(symbol) as { filed: string; owner: string; value: number }[];
  const fundamentals = db.prepare('SELECT period_end, filed, revenue, net_income FROM alt_fundamentals WHERE symbol = ?').all(symbol) as { period_end: string; filed: string; revenue: number | null; net_income: number | null }[];
  const sv = new Map<string, number>();
  if (bars.length) {
    for (const r of db.prepare('SELECT date, short_vol, total_vol FROM alt_short_volume WHERE symbol = ? AND date >= ?').all(symbol, day(bars[0].t)) as { date: string; short_vol: number; total_vol: number }[]) sv.set(r.date, r.short_vol / r.total_vol);
  }
  return buildAltSeries(bars, { purchases, fundamentals, shortVol: sv });
}

export function altSeriesForAll(bars: Record<string, Bar[]>): Record<string, AltSeries> {
  return Object.fromEntries(Object.entries(bars).map(([s, b]) => [s, altSeriesFromDb(s, b)]));
}

/* ---------------- combined score ---------------- */

/**
 * One score per stock per day from all the data, with fixed, equal weights decided in advance
 * (nothing fitted to past returns). Higher = better.
 *   oversold (RSI(2) far below 50)      -1 … +1
 *   insiders buying in the last 30 days  0 / +1 / +2 (2+ different insiders)
 *   company quality                     -1 / 0 / +1
 *   short selling vs its own past year  -1 / 0 / +1 (heavy shorting = -1)
 */
export function combinedScore(p: { rsi2: number | null; buyers30: number; qualityOk: boolean | null; shortPct: number | null }) {
  const oversold = p.rsi2 === null ? 0 : Math.max(-1, Math.min(1, (50 - p.rsi2) / 50));
  const insider = p.buyers30 >= 2 ? 2 : p.buyers30 >= 1 ? 1 : 0;
  const quality = p.qualityOk === true ? 1 : p.qualityOk === false ? -1 : 0;
  const short = p.shortPct === null ? 0 : p.shortPct <= 0.2 ? 1 : p.shortPct >= 0.8 ? -1 : 0;
  return { total: oversold + insider + quality + short, oversold, insider, quality, short };
}

/** Optional per-strategy data filters and ranking (part of what a strategy was tested with). */
export interface Overlay {
  quality?: boolean; // skip companies that lost money or shrank sales in their latest yearly report
  shortFilter?: boolean; // skip stocks whose short selling is in the top 20% of their own past year
  ranking?: 'rsi2' | 'combined';
}

export function overlayBlocks(o: Overlay | null | undefined, a: AltSeries | undefined, i: number): string | null {
  if (!o || !a) return null;
  if (o.quality && a.qualityOk[i] === false) return 'quality filter (loss or shrinking sales)';
  if (o.shortFilter && (a.shortPct[i] ?? 0) >= 0.8) return 'heavy short selling';
  return null;
}
