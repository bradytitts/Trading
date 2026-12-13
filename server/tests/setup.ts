import { openDb, setDb } from '../db.js';
import { setContextFactory } from '../engine/context.js';
import { setLlmOverride } from '../ai/openai.js';
import { config } from '../config.js';

export function freshDb() {
  const db = openDb(':memory:');
  setDb(db);
  setContextFactory(null);
  setLlmOverride(null);
  config.openaiKey = '';
  return db;
}
