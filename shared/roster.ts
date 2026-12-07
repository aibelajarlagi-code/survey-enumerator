// Impor peserta dari CSV dan pembagian kelompok otomatis (Panel > Setup).
// Dipakai server (penentu akhir) dan layar Setup (pratinjau) agar hasilnya sama.
// Semua peserta adalah enumerator. Satu kelompok berisi tiga orang (triad); sisa peserta membuat kelompok
// berempat. Satu kelompok mensimulasikan satu survei.
import { defaultPersonas, defaultPersonasBySurvey, MAX_GROUP, MIN_GROUP } from './rotation';

/** People per group: a triad of enumerator, respondent, and observer who swap roles each round. */
export const TEAM_SIZE = MIN_GROUP;

export interface SurveyCatalog {
  key: string;
  title: string;
  /** Personas in default order: main ones first, then reserves. */
  personas: { key: string; name: string }[];
}

export interface RosterRow {
  line: number;
  name: string;
  partner: string;
  /** Survey key, when the CSV names one. */
  survey: string | null;
  /** Group number from the CSV, if given. */
  team: number | null;
  /** Persona played as respondent in session 1 and 2, as written in the CSV (key or name). */
  persona1: string | null;
  persona2: string | null;
}

export type RosterIssueCode =
  | 'no_header'
  | 'missing_name'
  | 'bad_team'
  | 'duplicate'
  | 'empty'
  | 'team_full'
  | 'short'
  | 'bad_survey'
  | 'mixed_survey'
  | 'bad_persona'
  | 'persona_needs_survey'
  | 'empty_team';

export interface RosterIssue {
  line?: number;
  code: RosterIssueCode;
  params?: Record<string, string | number>;
}

export interface TeamPlan {
  number: number;
  /** The group's survey: the first one named in it; null when none is known. */
  survey: string | null;
  /** True when members practise different surveys (each one's own survey is in `memberSurveys`). */
  mixed: boolean;
  /** Survey of each member (same order as `members`); a member without one follows the group's survey. */
  memberSurveys: (string | null)[];
  members: (RosterRow & { seat: number })[];
  /** Persona keys per member (same order), when the survey is known. */
  personas: { persona1: string; persona2: string }[] | null;
}

/** Splits CSV text into rows; handles quotes, and comma, semicolon or tab separators. */
export function parseCsv(text: string): string[][] {
  // Excel adds a byte order mark (U+FEFF) at the start of UTF-8 files.
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const first = src.split(/\r?\n/, 1)[0] ?? '';
  const sep = [';', '\t', ','].reduce((best, s) => (first.split(s).length > first.split(best).length ? s : best), ',');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.map((r) => r.map((c) => c.trim())).filter((r) => r.some(Boolean));
}

const HEADERS: Record<string, string[]> = {
  name: ['nama', 'name', 'nama peserta'],
  partner: ['lembaga', 'mitra', 'partner', 'instansi', 'perusahaan'],
  survey: ['survei', 'survey', 'kode survei'],
  team: ['kelompok', 'tim', 'triad', 'team', 'nomor tim', 'nomor kelompok'],
  persona1: ['persona 1', 'persona1', 'persona sesi 1', 'persona_1'],
  persona2: ['persona 2', 'persona2', 'persona sesi 2', 'persona_2'],
};

const norm = (v: string) => v.trim().toLowerCase();

/**
 * Reads the roster CSV. Columns: nama, lembaga, survei, kelompok, persona 1, persona 2; only nama is required.
 * Survey keys or titles are checked against `surveys`. Other columns are ignored.
 */
export function readRoster(text: string, surveys: SurveyCatalog[] = []): { rows: RosterRow[]; issues: RosterIssue[] } {
  const table = parseCsv(text);
  const issues: RosterIssue[] = [];
  if (!table.length) return { rows: [], issues: [{ code: 'empty' }] };
  const header = table[0].map(norm);
  const col = (k: string) => header.findIndex((h) => HEADERS[k].includes(h));
  const idx = Object.fromEntries(Object.keys(HEADERS).map((k) => [k, col(k)])) as Record<string, number>;
  if (idx.name < 0) return { rows: [], issues: [{ code: 'no_header' }] };
  const cell = (r: string[], k: string, max = 60) => (idx[k] >= 0 ? (r[idx[k]] ?? '') : '').slice(0, max);
  const rows: RosterRow[] = [];
  const seen = new Set<string>();
  table.slice(1).forEach((r, i) => {
    const line = i + 2;
    const name = cell(r, 'name');
    if (!name) return issues.push({ line, code: 'missing_name' });
    const rawTeam = cell(r, 'team').replace(/^(tim|kelompok|triad)\s*/i, '');
    const team = rawTeam ? Number(rawTeam) : null;
    if (team != null && (!Number.isInteger(team) || team < 1 || team > 99))
      return issues.push({ line, code: 'bad_team', params: { value: cell(r, 'team') } });
    const rawSurvey = cell(r, 'survey');
    let survey: string | null = null;
    if (rawSurvey) {
      const found = surveys.find((x) => norm(x.key) === norm(rawSurvey) || norm(x.title) === norm(rawSurvey));
      if (!found) return issues.push({ line, code: 'bad_survey', params: { value: rawSurvey } });
      survey = found.key;
    }
    const partner = cell(r, 'partner');
    // Same name in another group is another person (two people called Winarti from different instansi).
    const key = `${name.toLowerCase()}|${partner.toLowerCase()}|${team ?? ''}`;
    if (seen.has(key)) return issues.push({ line, code: 'duplicate', params: { name } });
    seen.add(key);
    rows.push({
      line,
      name,
      partner,
      survey,
      team,
      persona1: cell(r, 'persona1') || null,
      persona2: cell(r, 'persona2') || null,
    });
  });
  if (!rows.length && !issues.length) issues.push({ code: 'empty' });
  return { rows, issues };
}

type Group = { number: number | null; survey: string; members: RosterRow[] };

/** Cost of adding a row to a group: same-partner colleagues first, then group size. */
function cheapest(r: RosterRow, groups: Group[], cap: number): Group | null {
  let best: Group | null = null;
  let bestCost: number[] = [];
  groups.forEach((g, i) => {
    if (g.members.length >= cap) return;
    const cost = [r.partner ? g.members.filter((m) => m.partner === r.partner).length : 0, g.members.length, i];
    if (!best || lexLess(cost, bestCost)) {
      best = g;
      bestCost = cost;
    }
  });
  return best;
}

/**
 * Places everyone in a group of 3, with leftovers making groups of 4. Rows with a group number stay there.
 * Groups never mix surveys. Persona keys are checked and filled for groups whose survey is known.
 * Blocking issues: team_full, mixed_survey, bad_persona, persona_needs_survey, empty_team. `short` is a warning.
 */
export function assignTeams(
  rows: RosterRow[],
  surveys: SurveyCatalog[] = [],
): { teams: TeamPlan[]; issues: RosterIssue[] } {
  const issues: RosterIssue[] = [];
  const fixed = new Map<number, Group>();
  for (const r of rows.filter((x) => x.team != null)) {
    const g = fixed.get(r.team!) ?? { number: r.team!, survey: '', members: [] };
    fixed.set(r.team!, g);
    if (g.members.length >= MAX_GROUP) {
      issues.push({ line: r.line, code: 'team_full', params: { team: r.team! } });
      continue;
    }
    // Members of one group may practise different surveys; the group's own survey is the first one named.
    if (r.survey && !g.survey) g.survey = r.survey;
    g.members.push(r);
  }

  // Free rows by survey, largest partner groups first so they are spread before the slots run out.
  const groups: Group[] = [...fixed.values()].sort((a, b) => a.number! - b.number!);
  const free = rows.filter((x) => x.team == null);
  const pools = [...new Set([...groups.map((g) => g.survey), ...free.map((r) => r.survey ?? '')])];
  for (const pool of pools) {
    const mine = free.filter((r) => (r.survey ?? '') === pool);
    const size = new Map<string, number>();
    for (const r of mine) size.set(r.partner, (size.get(r.partner) ?? 0) + 1);
    mine.sort(
      (a, b) => size.get(b.partner)! - size.get(a.partner)! || a.partner.localeCompare(b.partner) || a.line - b.line,
    );
    const poolGroups = groups.filter((g) => g.survey === pool);
    const open = poolGroups.reduce((n, g) => n + Math.max(0, MIN_GROUP - g.members.length), 0);
    const fresh: Group[] = Array.from({ length: Math.floor(Math.max(0, mine.length - open) / MIN_GROUP) }, () => ({
      number: null,
      survey: pool,
      members: [],
    }));
    const all = [...poolGroups, ...fresh];
    for (const r of mine) {
      const g =
        cheapest(r, all, MIN_GROUP) ??
        // Leftovers turn a triad of this survey into a group of four; new groups first, so fixed ones stay as set.
        cheapest(r, [...fresh, ...poolGroups], MAX_GROUP) ??
        (() => {
          const g: Group = { number: null, survey: pool, members: [] };
          fresh.push(g);
          all.push(g);
          return g;
        })();
      g.members.push(r);
    }
    balancePartners(all.map((g) => g.members));
    groups.push(...fresh);
  }

  // New groups take the lowest free numbers.
  const used = new Set(groups.map((g) => g.number).filter((n): n is number => n != null));
  let next = 1;
  for (const g of groups)
    if (g.number == null) {
      while (used.has(next)) next++;
      g.number = next;
      used.add(next);
    }
  groups.sort((a, b) => a.number! - b.number!);
  const max = groups.length ? groups[groups.length - 1].number! : 0;
  for (let n = 1; n <= max; n++) if (!used.has(n)) issues.push({ code: 'empty_team', params: { team: n } });

  const teams: TeamPlan[] = groups
    .filter((g) => g.members.length)
    .map((g) => {
      g.members.sort((a, b) => a.line - b.line);
      if (g.members.length < MIN_GROUP)
        issues.push({ code: 'short', params: { team: g.number!, missing: MIN_GROUP - g.members.length } });
      const memberSurveys = g.members.map((m) => m.survey ?? (g.survey || null));
      const mixed = new Set(memberSurveys.filter(Boolean)).size > 1;
      const resolveIn = (cat: SurveyCatalog | undefined, r: RosterRow, v: string | null) => {
        if (!v || !cat) return null;
        const p = cat.personas.find((x) => norm(x.key) === norm(v) || norm(x.name) === norm(v));
        if (!p) issues.push({ line: r.line, code: 'bad_persona', params: { value: v, survey: cat.title } });
        return p?.key ?? null;
      };
      let personas: TeamPlan['personas'] = null;
      if (mixed) {
        // A respondent plays a persona of the survey of the enumerator who interviews them (the seat before).
        const n = g.members.length;
        const owner = (i: number) => surveys.find((x) => x.key === memberSurveys[(i - 1 + n) % n]);
        const filled = defaultPersonasBySurvey(
          g.members.map((m, i) => ({
            survey: memberSurveys[i] ?? '',
            persona1: resolveIn(owner(i), m, m.persona1),
            persona2: resolveIn(owner(i), m, m.persona2),
          })),
          Object.fromEntries(surveys.map((x) => [x.key, x.personas.map((p) => p.key)])),
        );
        personas = filled.map((f) => ({ persona1: f.persona1, persona2: f.persona2 }));
      } else {
        const cat = surveys.find((x) => x.key === g.survey);
        if (cat) {
          personas = defaultPersonas(
            g.members.map((m) => ({
              persona1: resolveIn(cat, m, m.persona1),
              persona2: resolveIn(cat, m, m.persona2),
            })),
            cat.personas.map((x) => x.key),
          );
        } else
          for (const m of g.members)
            if (m.persona1 || m.persona2) issues.push({ line: m.line, code: 'persona_needs_survey' });
      }
      return {
        number: g.number!,
        survey: g.survey || null,
        mixed,
        memberSurveys,
        members: g.members.map((m, i) => ({ ...m, seat: i + 1 })),
        personas,
      };
    });
  return { teams, issues };
}

/** Same-partner pairs in a group (a partner with k people adds k - 1). */
function duplicates(t: RosterRow[]): number {
  const c = new Map<string, number>();
  for (const m of t) if (m.partner) c.set(m.partner, (c.get(m.partner) ?? 0) + 1);
  return [...c.values()].reduce((a, k) => a + k - 1, 0);
}

/** Swaps one pair of people between two groups if that lowers same-partner pairs. */
function swapOnce(teams: RosterRow[][], a: number, b: number): boolean {
  const before = duplicates(teams[a]) + duplicates(teams[b]);
  for (const x of teams[a])
    for (const y of teams[b]) {
      if (x.team != null || y.team != null || x.partner === y.partner) continue;
      const ta = teams[a].map((m) => (m === x ? y : m));
      const tb = teams[b].map((m) => (m === y ? x : m));
      if (duplicates(ta) + duplicates(tb) < before) {
        teams[a].splice(0, teams[a].length, ...ta);
        teams[b].splice(0, teams[b].length, ...tb);
        return true;
      }
    }
  return false;
}

/** Swaps people between groups of one survey while that lowers same-partner pairs. Fixed rows stay. */
function balancePartners(teams: RosterRow[][]) {
  for (let pass = 0; pass < 10; pass++) {
    let improved = false;
    for (let a = 0; a < teams.length; a++)
      for (let b = a + 1; b < teams.length; b++) while (swapOnce(teams, a, b)) improved = true;
    if (!improved) return;
  }
}

function lexLess(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

export const isBlocking = (i: RosterIssue) => i.code !== 'short';
