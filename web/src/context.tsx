import { createContext, useContext } from 'react';
import type { Mode } from './api';

export interface StatusData {
  modes: Record<Mode, {
    configured: boolean;
    engine: { autopilot: boolean; startingBalance: number; scanIntervalMin: number; monitorIntervalMin: number };
    halt: { emergency: boolean; emergencyReason: string | null; riskHalt: null | { type: string; reason: string } };
    running: null | { id: string; kind: string; startedAt: string };
    lastCycle: null | { status: string; started_at: string; finished_at: string | null; summary: string | null; error: string | null; kind: string };
    deployedStrategies: number;
  }>;
  live: { gate: { allowed: boolean; reasons: string[] }; envAllowsLive: boolean };
  ai: { available: boolean; model: string };
  data: { realtimeFeed: string; historical: string };
  serverTime: string;
}

export interface AppCtx {
  mode: Mode;
  setMode: (m: Mode) => void;
  status: StatusData | null;
  reloadStatus: () => void;
}

export const Ctx = createContext<AppCtx>(null as unknown as AppCtx);
export const useApp = () => useContext(Ctx);
