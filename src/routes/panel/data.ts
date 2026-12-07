// Data panel fasilitator yang dipakai beberapa layar (panel, proyektor, kartu tim).
import { useQuery } from '@tanstack/react-query';
import type { RosterIssue } from '../../../shared/roster';
import { id } from '../../i18n/id';
import { api } from '../../lib/api';
import { POLL_MS } from '../../lib/session';

export interface SetupData {
  event: {
    name: string;
    eventDate: string;
    phase: string;
    round: number;
    maxRound: number;
    joinCode: string;
    weights: Record<string, number>;
  };
  clusters: {
    key: string;
    name: string;
    instruments: { key: string; title: string; personas: { key: string; name: string }[] }[];
  }[];
  teams: {
    code: string;
    name: string;
    clusterKey: string;
    surveyKey: string;
    interviews: number;
    members: {
      name: string;
      partner: string | null;
      role: string;
      seat: number | null;
      joined: boolean;
      persona1: string | null;
      persona2: string | null;
      /** The member's own survey (key); null when the data predates per-person surveys. */
      survey: string | null;
    }[];
  }[];
}

export const useSetup = () =>
  useQuery({ queryKey: ['panelSetup'], queryFn: () => api<SetupData>('/facilitator/setup') });

export interface MonitorTeam {
  code: string;
  name: string;
  round: number;
  cluster: string;
  instrument: string | null;
  members: number;
  joined: number;
  inProgress: number;
  submitted: number;
  records: number;
  observations: number;
  lastActivity: string | null;
}

export const useMonitor = () =>
  useQuery({
    queryKey: ['panelMonitor'],
    queryFn: () =>
      api<{ phase: string; round: number; maxRound: number; teams: MonitorTeam[] }>('/facilitator/monitor'),
    refetchInterval: POLL_MS,
    refetchIntervalInBackground: false,
  });

export function issueText(i: RosterIssue): string {
  const t = id.panel.issues[i.code];
  const msg = typeof t === 'function' ? t(i.params ?? {}) : t;
  return i.line ? `${id.panel.line(i.line)}: ${msg}` : msg;
}
