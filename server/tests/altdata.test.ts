import { beforeEach, describe, expect, it } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import type { Bar } from '../broker/types.js';
import { config } from '../config.js';
import { getDb } from '../db.js';
import {
  altReadyForSearch,
  altSeriesFromDb,
  altStatus,
  annualSeries,
  buildAltSeries,
  combinedScore,
  normDate,
  overlayBlocks,
  parseFinra,
  parseForm345Zip,
  parseForm4Xml,
  setAltFetcher,
  startAltRefresh,
  altRefreshProgress,
} from '../data/altdata.js';
import { simulatePortfolio } from '../engine/portfolioSim.js';
import { DEFAULT_LIMITS } from '../engine/state.js';
import { TEMPLATES } from '../engine/strategies.js';
import { researchCandidates, searchCandidates, startSearch } from '../engine/search.js';
import { insertStrategy, loadStrategies } from '../agents/strategy.js';
import { freshDb } from './setup.js';

function weekdayBars(from: string, n: number, price = 50): Bar[] {
  const out: Bar[] = [];
  const d = new Date(`${from}T00:00:00Z`);
  while (out.length < n) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push({ t: d.toISOString(), o: price, h: price * 1.01, l: price * 0.99, c: price, v: 2_000_000 });
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

const tsv = (head: string[], rows: string[][]) => [head.join('\t'), ...rows.map((r) => r.join('\t'))].join('\n');

describe('SEC / FINRA file parsing', () => {
  it('normalizes the date formats SEC files use', () => {
    expect(normDate('31-MAR-2023')).toBe('2023-03-31');
    expect(normDate('2023-03-31')).toBe('2023-03-31');
    expect(normDate('3/5/2023')).toBe('2023-03-05');
    expect(normDate('')).toBeNull();
  });

  it('keeps only open-market purchases (code P) in our symbols from the quarterly data set', () => {
    const zip = zipSync({
      'SUBMISSION.tsv': strToU8(tsv(['ACCESSION_NUMBER', 'FILING_DATE', 'ISSUERCIK', 'ISSUERTRADINGSYMBOL'], [
        ['A1', '15-MAR-2017', '320193', 'AAPL'],
        ['A2', '16-MAR-2017', '1', 'ZZZZ'], // not in our list
        ['A3', '17-MAR-2017', '1067983', 'BRK-B'], // SEC dash form
      ])),
      'REPORTINGOWNER.tsv': strToU8(tsv(['ACCESSION_NUMBER', 'RPTOWNERCIK', 'RPTOWNERNAME', 'RPTOWNER_RELATIONSHIP'], [
        ['A1', '111', 'Jane CEO', 'Officer'],
        ['A3', '222', 'Bob Director', 'Director'],
      ])),
      'NONDERIV_TRANS.tsv': strToU8(tsv(['ACCESSION_NUMBER', 'TRANS_DATE', 'TRANS_CODE', 'TRANS_SHARES', 'TRANS_PRICEPERSHARE', 'TRANS_ACQUIRED_DISP_CD'], [
        ['A1', '13-MAR-2017', 'P', '1000', '140', 'A'], // purchase: kept
        ['A1', '13-MAR-2017', 'S', '500', '141', 'D'], // sale: dropped
        ['A1', '13-MAR-2017', 'M', '500', '0', 'A'], // option exercise: dropped
        ['A2', '13-MAR-2017', 'P', '10', '5', 'A'], // other company: dropped
        ['A3', '15-MAR-2017', 'P', '10', '200000', 'A'],
      ])),
    });
    const { buys, ciks } = parseForm345Zip(zip, new Set(['AAPL', 'BRK.B']));
    expect(buys).toHaveLength(2);
    expect(buys[0]).toMatchObject({ symbol: 'AAPL', filed: '2017-03-15', transDate: '2017-03-13', shares: 1000, price: 140, value: 140_000, ownerName: 'Jane CEO', ownerCik: '111' });
    expect(buys[1].symbol).toBe('BRK.B');
    expect(ciks.get('AAPL')).toBe('320193');
  });

  it('reads a Form 4 XML document', () => {
    const xml = `<ownershipDocument><issuer><issuerCik>1</issuerCik><issuerTradingSymbol>MSFT</issuerTradingSymbol></issuer>
      <reportingOwner><reportingOwnerId><rptOwnerCik>999</rptOwnerCik><rptOwnerName>Doe John</rptOwnerName></reportingOwnerId>
      <reportingOwnerRelationship><isDirector>1</isDirector><isOfficer>0</isOfficer></reportingOwnerRelationship></reportingOwner>
      <nonDerivativeTable>
        <nonDerivativeTransaction><transactionDate><value>2026-12-01</value></transactionDate>
          <transactionCoding><transactionFormType>4</transactionFormType><transactionCode>P</transactionCode></transactionCoding>
          <transactionAmounts><transactionShares><value>2000</value></transactionShares><transactionPricePerShare><value>400.5</value></transactionPricePerShare><transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode></transactionAmounts>
        </nonDerivativeTransaction>
        <nonDerivativeTransaction><transactionDate><value>2026-12-01</value></transactionDate>
          <transactionCoding><transactionCode>S</transactionCode></transactionCoding>
          <transactionAmounts><transactionShares><value>5</value></transactionShares><transactionPricePerShare><value>401</value></transactionPricePerShare><transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode></transactionAmounts>
        </nonDerivativeTransaction>
      </nonDerivativeTable></ownershipDocument>`;
    const r = parseForm4Xml(xml, '0001-26-000001', '2026-12-02');
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ symbol: 'MSFT', shares: 2000, price: 400.5, ownerCik: '999', ownerName: 'Doe John', relationship: 'Director', filed: '2026-12-02' });
  });

  it('reads FINRA short-volume files', () => {
    const txt = 'Date|Symbol|ShortVolume|ShortExemptVolume|TotalVolume|Market\n20170103|AAPL|400|0|1000|B,Q,N\n20170103|ZZZ|1|0|2|Q\n20170103|BRK/B|10|0|40|N\n';
    const r = parseFinra(txt, new Set(['AAPL', 'BRK.B']), '2017-01-03');
    expect(r).toEqual([
      { symbol: 'AAPL', date: '2017-01-03', shortVol: 400, totalVol: 1000 },
      { symbol: 'BRK.B', date: '2017-01-03', shortVol: 10, totalVol: 40 },
    ]);
  });

  it('uses the first-reported yearly numbers (no later restatements)', () => {
    const facts = {
      Revenues: {
        units: {
          USD: [
            { end: '2016-12-31', start: '2016-01-01', val: 100, form: '10-K', fp: 'FY', filed: '2017-02-20' },
            { end: '2016-12-31', start: '2016-01-01', val: 90, form: '10-K', fp: 'FY', filed: '2018-02-20' }, // restated later
            { end: '2016-09-30', start: '2016-07-01', val: 30, form: '10-Q', fp: 'Q3', filed: '2016-11-01' }, // quarterly: ignored
          ],
        },
      },
    };
    const m = annualSeries(facts, ['Revenues']);
    expect(m.get('2016-12-31')).toMatchObject({ val: 100, filed: '2017-02-20' });
    expect(m.size).toBe(1);
  });
});

describe('point-in-time research data (no peeking ahead)', () => {
  const bars = weekdayBars('2017-01-02', 400);

  it('an insider purchase counts only from the day its filing was public', () => {
    const a = buildAltSeries(bars, { purchases: [{ filed: '2017-03-15', owner: 'x', value: 1e6 }, { filed: '2017-03-20', owner: 'y', value: 1e6 }], fundamentals: [], shortVol: new Map() });
    const at = (d: string) => bars.findIndex((b) => b.t.startsWith(d));
    expect(a.buyers30[at('2017-03-14')]).toBe(0);
    expect(a.buyers30[at('2017-03-15')]).toBe(1);
    expect(a.buyers30[at('2017-03-20')]).toBe(2);
    expect(a.buyers30[at('2017-04-20')]).toBe(0); // older than 30 days
  });

  it('quality uses only reports filed on or before each day', () => {
    const a = buildAltSeries(bars, {
      purchases: [],
      fundamentals: [
        { period_end: '2016-12-31', filed: '2017-02-20', revenue: 100, net_income: 10 },
        { period_end: '2017-12-31', filed: '2018-02-20', revenue: 80, net_income: 5 }, // sales shrank
      ],
      shortVol: new Map(),
    });
    const at = (d: string) => bars.findIndex((b) => b.t.startsWith(d));
    expect(a.qualityOk[at('2017-02-17')]).toBeNull(); // nothing filed yet
    expect(a.qualityOk[at('2017-02-21')]).toBe(true);
    expect(a.qualityOk[at('2018-02-16')]).toBe(true); // shrinking sales not public yet
    expect(a.qualityOk[at('2018-02-20')]).toBe(false);
  });

  it('short-selling percentile compares only with the past', () => {
    const sv = new Map<string, number>();
    bars.forEach((b, i) => sv.set(b.t.slice(0, 10), i < 300 ? 0.4 : 0.7));
    const a = buildAltSeries(bars, { purchases: [], fundamentals: [], shortVol: sv });
    expect(a.shortPct[50]).toBeNull(); // not enough history
    expect(a.shortPct[200]).toBe(0);
    expect(a.shortPct[330]).toBeGreaterThanOrEqual(0.8); // sudden heavy shorting
  });

  it('insider-buy strategy fires on the filing day only', () => {
    const a = buildAltSeries(bars, { purchases: [{ filed: '2017-03-15', owner: 'x', value: 60_000 }, { filed: '2017-03-16', owner: 'y', value: 60_000 }], fundamentals: [], shortVol: new Map() });
    const sig = TEMPLATES.insider_buy.signals(bars, { minInsiders: 2, windowDays: 30, minValue: 100_000, stopAtr: 3, targetAtr: 6, maxHoldDays: 40 }, undefined, a);
    const days = bars.filter((_, i) => sig[i]).map((b) => b.t.slice(0, 10));
    expect(days).toEqual(['2017-03-16']);
  });
});

describe('combined score and filters', () => {
  it('weights are fixed and equal', () => {
    expect(combinedScore({ rsi2: 0, buyers30: 2, qualityOk: true, shortPct: 0.1 }).total).toBe(5);
    expect(combinedScore({ rsi2: 100, buyers30: 0, qualityOk: false, shortPct: 0.9 }).total).toBe(-3);
    expect(combinedScore({ rsi2: null, buyers30: 0, qualityOk: null, shortPct: null }).total).toBe(0);
  });
  it('filters block only what they say', () => {
    const a = { purchases: [], buyers30: [0], qualityOk: [false], shortPct: [0.9] };
    expect(overlayBlocks({ quality: true }, a, 0)).toMatch(/quality/);
    expect(overlayBlocks({ shortFilter: true }, a, 0)).toMatch(/short/);
    expect(overlayBlocks({ ranking: 'combined' }, a, 0)).toBeNull();
    expect(overlayBlocks(null, a, 0)).toBeNull();
    // ETFs have no financials: the quality filter doesn't block them
    expect(overlayBlocks({ quality: true }, { ...a, qualityOk: [null] }, 0)).toBeNull();
  });
});

describe('research data in the app', () => {
  beforeEach(() => {
    freshDb();
    config.secUserAgent = '';
  });

  it('research candidates are a fixed, separate pre-registered set', () => {
    const r = researchCandidates();
    expect(r).toHaveLength(6);
    expect(new Set(r.map((c) => c.family)).size).toBe(5);
    expect(searchCandidates()).toHaveLength(12); // the original set is unchanged
  });

  it('the research search refuses to start before data is downloaded', () => {
    expect(altReadyForSearch().ready).toBe(false);
    const r = startSearch('research');
    expect(r.ok).toBe(false);
  });

  it('the simulator applies the quality filter', () => {
    const bars = { AAA: weekdayBars('2016-01-04', 300) };
    // Make RSI(2) oversold often: drop every 10 days inside an uptrend.
    bars.AAA = bars.AAA.map((b, i) => {
      const c = 50 + i * 0.1 - (i % 10 === 9 ? 3 : 0);
      return { ...b, o: c, h: c * 1.01, l: c * 0.99, c };
    });
    const params = { trendSma: 100, rsiEntry: 10, exitSma: 5, stopAtr: 3, targetAtr: 8, maxHoldDays: 10 };
    const opts = { limits: DEFAULT_LIMITS, costs: { slippageBps: 0, commissionPerShare: 0, secFeeRate: 0 }, startingEquity: 10_000, haltResetDays: 5 };
    const plain = simulatePortfolio('rsi2', params, bars, opts);
    const bad = { AAA: buildAltSeries(bars.AAA, { purchases: [], fundamentals: [{ period_end: '2015-12-31', filed: '2016-01-01', revenue: 1, net_income: -1 }], shortVol: new Map() }) };
    const filtered = simulatePortfolio('rsi2', params, bars, { ...opts, alt: bad, overlay: { quality: true } });
    expect(plain.stats.trades).toBeGreaterThan(0);
    expect(filtered.stats.trades).toBe(0);
  });

  it('strategies remember the data filters they were tested with', () => {
    const s = insertStrategy('paper', { template: 'rsi2', params: { trendSma: 200, rsiEntry: 10, exitSma: 5, stopAtr: 3, targetAtr: 8, maxHoldDays: 10 }, rationale: 'x', createdBy: 'test', aiUsed: false, overlay: { quality: true, ranking: 'combined' } });
    expect(loadStrategies('paper').find((x) => x.id === s.id)?.overlay).toEqual({ quality: true, ranking: 'combined' });
  });

  it('without SEC_USER_AGENT, SEC sources are reported as not configured (not faked)', async () => {
    setAltFetcher(async () => ({ status: 404, body: new Uint8Array() }));
    try {
      expect(startAltRefresh().ok).toBe(true);
      for (let i = 0; i < 200 && altRefreshProgress(); i++) await new Promise((r) => setTimeout(r, 20));
      const st = altStatus();
      expect(st.secConfigured).toBe(false);
      expect(st.sources.insider?.ok).toBe(false);
      expect(JSON.stringify(st.sources.insider?.detail)).toMatch(/SEC_USER_AGENT/);
      expect(getDb().prepare('SELECT COUNT(*) n FROM alt_insider_buys').get()).toEqual({ n: 0 });
    } finally {
      setAltFetcher(null);
    }
  }, 60_000);

  it('stored data is read back per symbol', () => {
    getDb().prepare('INSERT INTO alt_insider_buys(accession, owner_cik, symbol, filed, trans_date, shares, price, value, owner_name, relationship) VALUES (?,?,?,?,?,?,?,?,?,?)').run('A', '1', 'AAA', '2016-02-01', '2016-01-29', 100, 10, 1000, 'X', 'Officer');
    const a = altSeriesFromDb('AAA', weekdayBars('2016-01-04', 40));
    expect(a.purchases).toHaveLength(1);
    expect(Math.max(...a.buyers30)).toBe(1);
  });
});
