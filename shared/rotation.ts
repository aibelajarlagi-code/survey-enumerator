// Giliran peran dalam kelompok (triad atau berempat) dan pembagian persona bawaan.
// Dipakai server (penentu akhir), layar peserta, dan pratinjau impor agar hasilnya sama.

export const SESSIONS = [1, 2] as const;
export type Session = (typeof SESSIONS)[number];
export const MIN_GROUP = 3;
export const MAX_GROUP = 4;

export interface RoundRoles {
  enumerator: number;
  respondent: number;
  observers: number[];
}

/**
 * Seats (1-based) for one round. Seat r interviews the next seat; everyone else observes. A group plays as many
 * rounds as it has members, so everyone is enumerator once per session. Past that the group rests: null.
 */
export function roundRoles(size: number, round: number): RoundRoles | null {
  if (size < 2 || round < 1 || round > size) return null;
  const respondent = (round % size) + 1;
  const observers: number[] = [];
  for (let s = 1; s <= size; s++) if (s !== round && s !== respondent) observers.push(s);
  return { enumerator: round, respondent, observers };
}

export type RoleInRound = 'enumerator' | 'respondent' | 'observer' | 'rest';

export function roleOf(size: number, round: number, seat: number): RoleInRound {
  const r = roundRoles(size, round);
  if (!r) return 'rest';
  return r.enumerator === seat ? 'enumerator' : r.respondent === seat ? 'respondent' : 'observer';
}

/**
 * Persona keys for a group whose members practise different surveys. A respondent plays a persona of the survey of
 * the enumerator who interviews them (the seat before, as in `roundRoles`). Keys are only compared within one
 * survey, and the same "nobody meets a persona they know" rule as `defaultPersonas` applies. `survey` is each
 * member's own survey; `orders` lists persona keys per survey (main ones first).
 */
export function defaultPersonasBySurvey(
  members: { survey: string; persona1: string | null; persona2: string | null }[],
  orders: Record<string, string[]>,
): { survey: string; persona1: string; persona2: string }[] {
  const n = members.length;
  // Survey of the persona a member plays = survey of their enumerator.
  const playedSurvey = (i: number) => members[(i - 1 + n) % n].survey;
  const out = members.map((m, i) => ({
    survey: playedSurvey(i),
    persona1: m.persona1,
    persona2: m.persona2,
  }));
  const id = (survey: string, key: string | null) => `${survey}|${key}`;
  const s1 = new Set(out.filter((m) => m.persona1).map((m) => id(m.survey, m.persona1)));
  out.forEach((m) => {
    if (m.persona1) return;
    const order = orders[m.survey] ?? [];
    m.persona1 = order.find((k) => !s1.has(id(m.survey, k))) ?? order[0] ?? null;
    s1.add(id(m.survey, m.persona1));
  });
  const s2 = new Set(out.filter((m) => m.persona2).map((m) => id(m.survey, m.persona2)));
  out.forEach((m, i) => {
    if (m.persona2) return;
    const order = orders[m.survey] ?? [];
    // Known to this respondent's enumerator: the respondent's own session-1 persona (just interviewed) and the
    // persona the enumerator played in session 1, if that is of the same survey.
    const prev = out[(i - 1 + n) % n];
    const known = new Set([id(m.survey, m.persona1), id(prev.survey, prev.persona1)]);
    const free = (k: string) => !known.has(id(m.survey, k));
    m.persona2 =
      order.find((k) => !s2.has(id(m.survey, k)) && !s1.has(id(m.survey, k)) && free(k)) ??
      order.find((k) => !s2.has(id(m.survey, k)) && free(k)) ??
      order.find(free) ??
      order.find((k) => !s2.has(id(m.survey, k))) ??
      order[0] ??
      null;
    s2.add(id(m.survey, m.persona2));
  });
  return out as { survey: string; persona1: string; persona2: string }[];
}

/**
 * Fills missing persona keys for a group (members in seat order). Personas come in survey order (main ones first,
 * then reserves). In each session the members play different personas. In session 2 nobody interviews a persona
 * they already know: the respondent's session-2 persona is neither their own session-1 persona (which their
 * enumerator interviewed) nor the one their enumerator played in session 1. Unused personas come first.
 */
export function defaultPersonas(
  members: { persona1: string | null; persona2: string | null }[],
  order: string[],
): { persona1: string; persona2: string }[] {
  const out = members.map((m) => ({ persona1: m.persona1, persona2: m.persona2 }));
  const s1 = new Set(out.map((m) => m.persona1).filter((k): k is string => !!k));
  for (const m of out)
    if (!m.persona1) {
      m.persona1 = order.find((k) => !s1.has(k)) ?? order[0];
      s1.add(m.persona1);
    }
  const s2 = new Set(out.map((m) => m.persona2).filter((k): k is string => !!k));
  out.forEach((m, i) => {
    if (m.persona2) return;
    // The respondent in seat i is interviewed by the seat before it.
    const known = new Set([m.persona1, out[(i - 1 + out.length) % out.length].persona1]);
    m.persona2 =
      order.find((k) => !s2.has(k) && !s1.has(k) && !known.has(k)) ??
      order.find((k) => !s2.has(k) && !known.has(k)) ??
      order.find((k) => !known.has(k)) ??
      order.find((k) => !s2.has(k)) ??
      order[0];
    s2.add(m.persona2);
  });
  return out as { persona1: string; persona2: string }[];
}
