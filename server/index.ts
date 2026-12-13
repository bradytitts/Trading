import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { getDb } from './db.js';
import { apiRouter } from './routes/api.js';
import { startScheduler } from './engine/orchestrator.js';

if (config.production && (!config.appPassword || config.appPassword.length < 10)) {
  console.error('FATAL: set APP_PASSWORD (at least 10 characters) before running in production.');
  process.exit(1);
}
if (config.production && !config.sessionSecret) {
  console.error('FATAL: set SESSION_SECRET before running in production.');
  process.exit(1);
}

getDb(); // create/migrate database

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '200kb' }));
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.use('/api', apiRouter());
app.use('/api', (err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
  res.status(err.status ?? 502).json({ error: err.message });
});

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = [path.resolve(here, '../web'), path.resolve(here, '../dist/web')].find((d) => fs.existsSync(path.join(d, 'index.html')));
if (webDir) {
  app.use(express.static(webDir, { index: false, maxAge: '1h' }));
  app.get(/^(?!\/api).*/, (_req, res) => res.sendFile(path.join(webDir, 'index.html')));
}

app.listen(config.port, () => {
  console.log(`AI Trading Lab listening on :${config.port}`);
  console.log(`  paper keys: ${config.alpaca.paper.keyId ? 'configured' : 'missing'} | live keys: ${config.alpaca.live.keyId ? 'configured' : 'missing'} | live interlock: ${config.allowLiveTrading ? 'OPEN' : 'closed'} | OpenAI: ${config.openaiKey ? 'configured' : 'missing'}`);
  startScheduler();
});
