// Pengaturan event oleh fasilitator: mode latihan (reset) dan impor peserta.
import type { SurveyCatalog, TeamPlan } from '../../shared/roster';
import { defaultPersonas } from '../../shared/rotation';

const IV = 'SELECT i.id FROM interviews i JOIN teams t ON t.id = i.team_id WHERE t.event_id = ?';
const REC = `SELECT r.id FROM records r WHERE r.interview_id IN (${IV})`;
const TEAM = 'SELECT id FROM teams WHERE event_id = ?';

/**
 * Deletes everything participants produced ("Mode latihan") and returns the event to `setup`.
 * Teams, participants, instruments, and personas stay. Children go before parents.
 */
export function resetStatements(db: D1Database, eventId: string): D1PreparedStatement[] {
  const del = (sql: string) => db.prepare(sql).bind(eventId);
  return [
    del(`DELETE FROM interview_photos WHERE interview_id IN (${IV})`),
    del(`DELETE FROM evidence WHERE interview_id IN (${IV})`),
    del(`DELETE FROM observations WHERE interview_id IN (${IV})`),
    del(`DELETE FROM record_versions WHERE record_id IN (${REC})`),
    del(`DELETE FROM records WHERE interview_id IN (${IV})`),
    del(`DELETE FROM interviews WHERE team_id IN (${TEAM})`),
    del(`DELETE FROM activity WHERE team_id IN (${TEAM})`),
    del("UPDATE events SET phase = 'setup', round = 1 WHERE id = ?"),
    del('UPDATE teams SET round = 1 WHERE event_id = ?'),
  ];
}
const PREFIX: Record<string, string> = { pasar_harga: 'PSR', usaha_konsumen: 'UKN', properti: 'PRP' };
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

export function teamCode(clusterKey: string, n: number, taken: Set<string>): string {
  const prefix = PREFIX[clusterKey] ?? clusterKey.slice(0, 3).toUpperCase();
  for (;;) {
    const r = crypto.getRandomValues(new Uint8Array(2));
    // Six characters like the seed codes: prefix, last digit of the team number, two letters.
    const code = `${prefix}${n % 10}${LETTERS[r[0] % LETTERS.length]}${LETTERS[r[1] % LETTERS.length]}`;
    if (!taken.has(code)) {
      taken.add(code);
      return code;
    }
  }
}

export interface CatalogEntry extends SurveyCatalog {
  instrumentId: string;
  clusterId: string;
  clusterKey: string;
  personas: { key: string; name: string; id: string }[];
}

/**
 * Surveys of the event with the personas a participant can play: those with an answer key, main ones first,
 * then reserves.
 */
export async function loadCatalog(db: D1Database, eventId: string): Promise<CatalogEntry[]> {
  const [ins, ps] = await db.batch([
    db
      .prepare(
        `SELECT i.id, i.survey_key, i.title, c.id AS cluster_id, c.key AS cluster_key FROM instruments i
         JOIN clusters c ON c.id = i.cluster_id WHERE c.event_id = ? ORDER BY c.id, i.id`,
      )
      .bind(eventId),
    db
      .prepare(
        `SELECT p.id, p.key, p.name, p.instrument_id FROM personas p JOIN clusters c ON c.id = p.cluster_id
         WHERE c.event_id = ? AND p.answer_key != '{}'
         ORDER BY COALESCE(json_extract(p.behavior, '$.reserve'), 0), p.key`,
      )
      .bind(eventId),
  ]);
  const personas = ps.results as { id: string; key: string; name: string; instrument_id: string }[];
  return (
    ins.results as { id: string; survey_key: string; title: string; cluster_id: string; cluster_key: string }[]
  ).map((i) => ({
    key: i.survey_key,
    title: i.title,
    instrumentId: i.id,
    clusterId: i.cluster_id,
    clusterKey: i.cluster_key,
    personas: personas.filter((p) => p.instrument_id === i.id).map((p) => ({ id: p.id, key: p.key, name: p.name })),
  }));
}

/** Persona ids for a group's members (seat order), filling the missing ones with the default rule. */
export function personaIds(
  entry: CatalogEntry,
  members: { persona1: string | null; persona2: string | null }[],
): { persona1: string | null; persona2: string | null }[] {
  if (!entry.personas.length) return members.map(() => ({ persona1: null, persona2: null }));
  const keys = defaultPersonas(
    members,
    entry.personas.map((p) => p.key),
  );
  const id = (k: string) => entry.personas.find((p) => p.key === k)?.id ?? null;
  return keys.map((k) => ({ persona1: id(k.persona1), persona2: id(k.persona2) }));
}

interface ExistingTeam {
  id: string;
  code: string;
  name: string;
  survey_key: string | null;
}

/**
 * Replaces all team members with the imported roster. "Tim n" keeps its code; its survey becomes the one in the
 * CSV, else stays. New teams without a survey take the clusters in turn (first survey of the cluster). Teams
 * beyond the roster are removed. Run after `resetStatements` in the same batch.
 */
export function rosterStatements(
  db: D1Database,
  eventId: string,
  plans: TeamPlan[],
  existing: ExistingTeam[],
  catalog: CatalogEntry[],
): { statements: D1PreparedStatement[]; codes: string[] } {
  const st: D1PreparedStatement[] = [
    db.prepare('DELETE FROM participants WHERE event_id = ? AND team_id IS NOT NULL').bind(eventId),
  ];
  const byName = new Map(existing.map((t) => [t.name, t]));
  const taken = new Set(existing.map((t) => t.code));
  const firstOfCluster = [...new Map(catalog.map((e) => [e.clusterKey, e])).values()];
  const codes: string[] = [];
  plans.forEach((plan, i) => {
    const name = `Tim ${plan.number}`;
    let t = byName.get(name);
    const entry =
      catalog.find((e) => e.key === plan.survey) ??
      catalog.find((e) => e.key === t?.survey_key) ??
      firstOfCluster[i % firstOfCluster.length];
    if (!t) {
      const code = teamCode(entry.clusterKey, plan.number, taken);
      t = { id: `tm_${code}`, code, name, survey_key: entry.key };
      st.push(
        db
          .prepare('INSERT INTO teams (id, event_id, cluster_id, code, name, instrument_id) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(t.id, eventId, entry.clusterId, code, name, entry.instrumentId),
      );
    } else if (t.survey_key !== entry.key) {
      st.push(
        db
          .prepare('UPDATE teams SET instrument_id = ?, cluster_id = ? WHERE id = ?')
          .bind(entry.instrumentId, entry.clusterId, t.id),
      );
    }
    codes.push(t.code);
    const given = plan.members.map((_, k) => plan.personas?.[k] ?? { persona1: null, persona2: null });
    const n = plan.members.length;
    // Each member practises their own survey; a respondent plays a persona of their enumerator's survey.
    const surveyOf = (k: number) => catalog.find((e) => e.key === plan.memberSurveys[k]) ?? entry;
    const ids = plan.mixed
      ? given.map((g, k) => {
          const e = surveyOf((k - 1 + n) % n);
          const pid = (key: string | null) => e.personas.find((p) => p.key === key)?.id ?? null;
          return { persona1: pid(g.persona1), persona2: pid(g.persona2) };
        })
      : personaIds(entry, given);
    plan.members.forEach((m, k) =>
      st.push(
        db
          .prepare(
            `INSERT INTO participants (id, event_id, team_id, display_name, partner_name, role, seat, persona1_id, persona2_id, instrument_id)
             VALUES (?, ?, ?, ?, ?, 'enumerator', ?, ?, ?, ?)`,
          )
          .bind(
            `pt_${t.code}_${k + 1}`,
            eventId,
            t.id,
            m.name,
            m.partner || null,
            k + 1,
            ids[k].persona1,
            ids[k].persona2,
            surveyOf(k).instrumentId,
          ),
      ),
    );
  });
  const keep = new Set(plans.map((p) => `Tim ${p.number}`));
  for (const t of existing) if (!keep.has(t.name)) st.push(db.prepare('DELETE FROM teams WHERE id = ?').bind(t.id));
  return { statements: st, codes };
}
