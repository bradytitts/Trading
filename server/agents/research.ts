import { getDb, now } from '../db.js';
import { askJson, type AiBudget } from '../ai/openai.js';
import type { NewsItem } from '../broker/types.js';
import type { ModeContext } from '../engine/context.js';
import type { Features } from '../engine/indicators.js';
import { post } from './bus.js';
import type { Regime } from './scout.js';

export interface ResearchNote {
  summary: string;
  bullCase: string[];
  bearCase: string[];
  newsSentiment: number; // -1..1
  confidence: number; // 0..1
  keyRisks: string[];
  dataGaps: string[];
  source: 'ai' | 'rules';
}

export interface ResearchRecord {
  id: number;
  symbol: string;
  note: ResearchNote;
  news: NewsItem[];
  features: Features;
}

const DATA_GAPS = [
  'Company fundamentals (earnings, revenue, valuation) are not provided by Alpaca and were not analyzed',
  'Earnings dates are not available; an earnings announcement could cause a gap through the stop',
];

function rulesNote(sym: string, f: Features, news: NewsItem[], signals: string[]): ResearchNote {
  const bull: string[] = [];
  const bear: string[] = [];
  if (f.sma200 && f.price > f.sma200) bull.push('Trading above its 200-day average');
  else bear.push('Trading below its 200-day average');
  if (f.roc60 !== null) (f.roc60 > 0 ? bull : bear).push(`60-day return ${(f.roc60 * 100).toFixed(1)}%`);
  if (f.rsi14 !== null && f.rsi14 > 75) bear.push(`RSI ${f.rsi14.toFixed(0)} is stretched`);
  if (f.atrPct !== null && f.atrPct > 0.04) bear.push(`Volatile: daily ATR ${(f.atrPct * 100).toFixed(1)}% of price`);
  return {
    summary: `${sym}: ${signals.length ? `signals from ${signals.join(', ')}` : 'no active strategy signal'}; ${news.length} recent headlines (not sentiment-scored without AI).`,
    bullCase: bull,
    bearCase: bear,
    newsSentiment: 0,
    confidence: 0.5,
    keyRisks: bear,
    dataGaps: [...DATA_GAPS, 'AI unavailable: news was not read or scored'],
    source: 'rules',
  };
}

export async function runResearch(
  ctx: ModeContext,
  cycleId: string,
  symbol: string,
  features: Features,
  regime: Regime,
  signals: string[],
  budget: AiBudget,
): Promise<ResearchRecord> {
  let news: NewsItem[] = [];
  let newsError: string | null = null;
  try {
    news = await ctx.data.getNews([symbol], 12);
  } catch (e) {
    newsError = (e as Error).message;
  }
  const fCompact = Object.fromEntries(Object.entries(features).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v * 10000) / 10000 : v]));
  const ai = await askJson<Partial<ResearchNote>>(
    'You are the Research Agent in a disciplined, risk-averse stock trading team. Analyze ONLY the data provided. Be skeptical. Output JSON with keys: summary (string, <=60 words), bullCase (string[]), bearCase (string[]), newsSentiment (number -1..1, 0 if no relevant news), confidence (0..1 that a long swing trade over the next 2-4 weeks has positive expectancy), keyRisks (string[]), dataGaps (string[]).',
    JSON.stringify({
      symbol,
      technicals: fCompact,
      marketRegime: regime,
      strategySignals: signals,
      recentNews: news.map((n) => ({ when: n.createdAt, source: n.source, headline: n.headline, summary: n.summary.slice(0, 300) })),
      newsUnavailable: newsError,
      notAvailable: DATA_GAPS,
    }),
    budget,
  );
  let note: ResearchNote;
  if (ai.ok && ai.data) {
    const d = ai.data;
    note = {
      summary: String(d.summary ?? '').slice(0, 600),
      bullCase: Array.isArray(d.bullCase) ? d.bullCase.map(String).slice(0, 6) : [],
      bearCase: Array.isArray(d.bearCase) ? d.bearCase.map(String).slice(0, 6) : [],
      newsSentiment: Math.max(-1, Math.min(1, Number(d.newsSentiment) || 0)),
      confidence: Math.max(0, Math.min(1, Number(d.confidence) || 0)),
      keyRisks: Array.isArray(d.keyRisks) ? d.keyRisks.map(String).slice(0, 6) : [],
      dataGaps: [...new Set([...(Array.isArray(d.dataGaps) ? d.dataGaps.map(String) : []), ...DATA_GAPS])],
      source: 'ai',
    };
  } else {
    note = rulesNote(symbol, features, news, signals);
    if (ai.error) note.dataGaps.push(`AI error: ${ai.error}`);
  }
  if (newsError) note.dataGaps.push(`News unavailable: ${newsError}`);
  const r = getDb()
    .prepare('INSERT INTO research(mode, cycle_id, ts, symbol, data, note, ai_used) VALUES (?,?,?,?,?,?,?)')
    .run(ctx.mode, cycleId, now(), symbol, JSON.stringify({ features, news, signals, regime: regime.label }), JSON.stringify(note), note.source === 'ai' ? 1 : 0);
  const id = Number(r.lastInsertRowid);
  post(ctx.mode, cycleId, 'research', 'report',
    `${symbol}: ${note.summary} (confidence ${(note.confidence * 100).toFixed(0)}%, news sentiment ${note.newsSentiment.toFixed(2)}, ${news.length} headlines)`,
    { researchId: id, note }, { symbol, aiUsed: note.source === 'ai' });
  return { id, symbol, note, news, features };
}
