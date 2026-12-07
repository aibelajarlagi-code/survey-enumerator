// Panel fasilitator: setup, pantauan, mode latihan, cetak, dan ekspor. Hanya peran facilitator.
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { assignTeams, isBlocking, readRoster } from '../../shared/roster';
import { requireRole } from '../lib/access';
import { csvResponse } from '../lib/csv';
import { loadCatalog, personaIds, resetStatements, rosterStatements } from '../lib/event';
import { maxRound } from '../lib/rounds';
import { COMPONENTS, computeScores, loadScoreFacts, type Scores, type SessionScores } from '../lib/scoring';
import type { AppEnv, Phase } from '../lib/types';

const panel = new Hono<AppEnv>();
panel.use('*', requireRole('facilitator'));

const TEAM_ORDER = 'CAST(SUBSTR(t.name, 5) AS INTEGER)';

async function eventRow(db: D1Database, eventId: string) {
  return (await db
    .prepare('SELECT id, name, event_date, phase, round, join_code, settings FROM events WHERE id = ?')
    .bind(eventId)
    .first<{
      id: string;
      name: string;
      event_date: string;
      phase: Phase;
      round: number;
      join_code: string;
      settings: string;
    }>())!;
}

// ---------- Setup ----------

panel.get('/setup', async (c) => {
  const db = c.env.DB;
  const eventId = c.get('me').eventId;
  const [clusters, instruments, teams, people, ivs] = await db.batch([
    db.prepare('SELECT id, key, name FROM clusters WHERE event_id = ? ORDER BY id').bind(eventId),
    db
      .prepare(
        'SELECT i.survey_key, i.title, c.key AS cluster_key FROM instruments i JOIN clusters c ON c.id = i.cluster_id WHERE c.event_id = ? ORDER BY i.id',
      )
      .bind(eventId),
    db
      .prepare(
        `SELECT t.id, t.code, t.name, c.key AS cluster_key, i.survey_key FROM teams t JOIN clusters c ON c.id = t.cluster_id
         LEFT JOIN instruments i ON i.id = t.instrument_id WHERE t.event_id = ? ORDER BY ${TEAM_ORDER}`,
      )
      .bind(eventId),
    db
      .prepare(
        `SELECT u.team_id, u.display_name, u.partner_name, u.role, u.seat, u.auth_uid IS NOT NULL AS joined,
           p1.key AS persona1, p2.key AS persona2, pi.survey_key AS survey
         FROM participants u LEFT JOIN personas p1 ON p1.id = u.persona1_id LEFT JOIN personas p2 ON p2.id = u.persona2_id
         LEFT JOIN instruments pi ON pi.id = u.instrument_id
         WHERE u.event_id = ? AND u.team_id IS NOT NULL ORDER BY u.seat, u.id`,
      )
      .bind(eventId),
    db
      .prepare(
        'SELECT i.team_id, COUNT(*) AS n FROM interviews i JOIN teams t ON t.id = i.team_id WHERE t.event_id = ? GROUP BY i.team_id',
      )
      .bind(eventId),
  ]);
  const ev = await eventRow(db, eventId);
  const ins = instruments.results as { survey_key: string; title: string; cluster_key: string }[];
  const members = people.results as {
    team_id: string;
    display_name: string;
    partner_name: string | null;
    role: string;
    seat: number | null;
    joined: number;
    persona1: string | null;
    persona2: string | null;
    survey: string | null;
  }[];
  const catalog = await loadCatalog(db, eventId);
  const ivCount = new Map((ivs.results as { team_id: string; n: number }[]).map((r) => [r.team_id, r.n]));
  return c.json({
    event: {
      name: ev.name,
      eventDate: ev.event_date,
      phase: ev.phase,
      round: ev.round,
      maxRound: await maxRound(db, eventId),
      joinCode: ev.join_code,
      weights: (JSON.parse(ev.settings) as { scoring_weights?: Record<string, number> }).scoring_weights ?? {},
    },
    clusters: (clusters.results as { key: string; name: string }[]).map((cl) => ({
      key: cl.key,
      name: cl.name,
      instruments: ins
        .filter((i) => i.cluster_key === cl.key)
        .map((i) => ({
          key: i.survey_key,
          title: i.title,
          personas: (catalog.find((e) => e.key === i.survey_key)?.personas ?? []).map((p) => ({
            key: p.key,
            name: p.name,
          })),
        })),
    })),
    teams: (teams.results as { id: string; code: string; name: string; cluster_key: string; survey_key: string }[]).map(
      (t) => ({
        code: t.code,
        name: t.name,
        clusterKey: t.cluster_key,
        surveyKey: t.survey_key,
        interviews: ivCount.get(t.id) ?? 0,
        members: members
          .filter((m) => m.team_id === t.id)
          .map((m) => ({
            name: m.display_name,
            partner: m.partner_name,
            role: m.role,
            seat: m.seat,
            joined: !!m.joined,
            persona1: m.persona1,
            persona2: m.persona2,
            survey: m.survey,
          })),
      }),
    ),
  });
});

panel.put('/event', async (c) => {
  const db = c.env.DB;
  const ev = await eventRow(db, c.get('me').eventId);
  const body = (await c.req.json().catch(() => ({}))) as { name?: unknown; eventDate?: unknown; weights?: unknown };
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : ev.name;
  if (!name) throw new HTTPException(400, { message: 'Nama event wajib diisi.' });
  const date = typeof body.eventDate === 'string' ? body.eventDate : ev.event_date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HTTPException(400, { message: 'Tanggal tidak valid.' });
  const settings = JSON.parse(ev.settings) as Record<string, unknown>;
  if (body.weights !== undefined) {
    const w = body.weights as Record<string, unknown>;
    if (!w || typeof w !== 'object') throw new HTTPException(400, { message: 'Bobot tidak valid.' });
    const weights: Record<string, number> = {};
    for (const k of COMPONENTS) {
      const v = Number(w[k] ?? 1);
      if (!Number.isFinite(v) || v < 0 || v > 10) throw new HTTPException(400, { message: 'Bobot 0 sampai 10.' });
      weights[k] = v;
    }
    if (!Object.values(weights).some((v) => v > 0))
      throw new HTTPException(400, { message: 'Minimal satu bobot lebih dari 0.' });
    settings.scoring_weights = weights;
  }
  await db
    .prepare('UPDATE events SET name = ?, event_date = ?, settings = ? WHERE id = ?')
    .bind(name, date, JSON.stringify(settings), ev.id)
    .run();
  return c.json({ saved: true });
});

/** Imports the participant CSV and rebuilds the teams. Only in `setup`: it clears all team work. */
panel.post('/roster', async (c) => {
  const db = c.env.DB;
  const ev = await eventRow(db, c.get('me').eventId);
  if (ev.phase !== 'setup')
    throw new HTTPException(409, { message: 'Impor peserta hanya bisa pada fase setup. Kembalikan fase lebih dulu.' });
  const { csv } = (await c.req.json().catch(() => ({}))) as { csv?: unknown };
  if (typeof csv !== 'string' || csv.length > 100_000)
    throw new HTTPException(400, { message: 'Berkas CSV tidak valid.' });
  const catalog = await loadCatalog(db, ev.id);
  const read = readRoster(csv, catalog);
  const plan = assignTeams(read.rows, catalog);
  const issues = [...read.issues, ...plan.issues];
  if (issues.some(isBlocking) || !read.rows.length) return c.json({ error: 'Periksa kembali isi CSV.', issues }, 400);
  const existing = await db
    .prepare(
      'SELECT t.id, t.code, t.name, i.survey_key FROM teams t LEFT JOIN instruments i ON i.id = t.instrument_id WHERE t.event_id = ?',
    )
    .bind(ev.id)
    .all<{ id: string; code: string; name: string; survey_key: string | null }>();
  const { statements, codes } = rosterStatements(db, ev.id, plan.teams, existing.results, catalog);
  await db.batch([...resetStatements(db, ev.id), ...statements]);
  return c.json({ teams: codes.length, participants: read.rows.length, issues });
});

/** Assigns a survey (and with it the cluster) to a team before it has started work. */
panel.put('/teams/:code', async (c) => {
  const db = c.env.DB;
  const eventId = c.get('me').eventId;
  const { surveyKey } = (await c.req.json().catch(() => ({}))) as { surveyKey?: unknown };
  const team = await db
    .prepare(
      'SELECT t.id, (SELECT COUNT(*) FROM interviews WHERE team_id = t.id) AS n FROM teams t WHERE t.code = ? AND t.event_id = ?',
    )
    .bind(c.req.param('code').toUpperCase(), eventId)
    .first<{ id: string; n: number }>();
  if (!team) throw new HTTPException(404, { message: 'Tim tidak ditemukan.' });
  if (team.n) throw new HTTPException(409, { message: 'Tim sudah mulai wawancara. Survei tidak bisa diganti.' });
  const ins = await db
    .prepare(
      'SELECT i.id, i.cluster_id FROM instruments i JOIN clusters c ON c.id = i.cluster_id WHERE i.survey_key = ? AND c.event_id = ?',
    )
    .bind(String(surveyKey ?? ''), eventId)
    .first<{ id: string; cluster_id: string }>();
  if (!ins) throw new HTTPException(400, { message: 'Survei tidak dikenal.' });
  // The members' personas belong to the old survey; they get the new survey's defaults.
  const entry = (await loadCatalog(db, eventId)).find((e) => e.instrumentId === ins.id)!;
  const people = await db
    .prepare('SELECT id FROM participants WHERE team_id = ? ORDER BY seat, id')
    .bind(team.id)
    .all<{ id: string }>();
  const ids = personaIds(
    entry,
    people.results.map(() => ({ persona1: null, persona2: null })),
  );
  await db.batch([
    db.prepare('UPDATE teams SET instrument_id = ?, cluster_id = ? WHERE id = ?').bind(ins.id, ins.cluster_id, team.id),
    ...people.results.map((m, i) =>
      db
        .prepare('UPDATE participants SET persona1_id = ?, persona2_id = ?, instrument_id = ? WHERE id = ?')
        .bind(ids[i].persona1, ids[i].persona2, ins.id, m.id),
    ),
  ]);
  return c.json({ saved: true });
});

/** SPEC 5.8 "Mode latihan": clears all team work for a dress rehearsal. Needs the event code typed back. */
panel.post('/reset', async (c) => {
  const db = c.env.DB;
  const ev = await eventRow(db, c.get('me').eventId);
  const { confirm } = (await c.req.json().catch(() => ({}))) as { confirm?: unknown };
  if (String(confirm ?? '').toUpperCase() !== ev.join_code)
    throw new HTTPException(400, { message: 'Ketik kode event untuk mengonfirmasi.' });
  await db.batch(resetStatements(db, ev.id));
  return c.json({ reset: true });
});

// ---------- Pantauan ----------

panel.get('/monitor', async (c) => {
  const db = c.env.DB;
  const ev = await eventRow(db, c.get('me').eventId);
  const scope = (sql: string) => db.prepare(sql).bind(ev.id);
  const [teams, people, ivs, records, observations, last] = await db.batch([
    scope(
      `SELECT t.id, t.code, t.name, t.round, c.name AS cluster, i.title AS instrument
       FROM teams t JOIN clusters c ON c.id = t.cluster_id LEFT JOIN instruments i ON i.id = t.instrument_id
       WHERE t.event_id = ? ORDER BY ${TEAM_ORDER}`,
    ),
    scope(
      'SELECT team_id, COUNT(*) AS n, COUNT(auth_uid) AS joined FROM participants WHERE event_id = ? AND team_id IS NOT NULL GROUP BY team_id',
    ),
    scope(
      'SELECT i.team_id, i.status, COUNT(*) AS n FROM interviews i JOIN teams t ON t.id = i.team_id WHERE t.event_id = ? GROUP BY i.team_id, i.status',
    ),
    scope(
      'SELECT i.team_id, COUNT(*) AS n FROM records r JOIN interviews i ON i.id = r.interview_id JOIN teams t ON t.id = i.team_id WHERE t.event_id = ? GROUP BY i.team_id',
    ),
    scope(
      'SELECT i.team_id, COUNT(*) AS n FROM observations o JOIN interviews i ON i.id = o.interview_id JOIN teams t ON t.id = i.team_id WHERE t.event_id = ? GROUP BY i.team_id',
    ),
    scope(
      'SELECT a.team_id, MAX(a.created_at) AS at FROM activity a JOIN teams t ON t.id = a.team_id WHERE t.event_id = ? GROUP BY a.team_id',
    ),
  ]);
  type Count = { team_id: string; n: number };
  const map = (r: D1Result) => new Map((r.results as Count[]).map((x) => [x.team_id, x.n]));
  const joined = new Map((people.results as (Count & { joined: number })[]).map((x) => [x.team_id, x]));
  const recordCount = map(records);
  const obsCount = map(observations);
  const lastAt = new Map((last.results as { team_id: string; at: string }[]).map((x) => [x.team_id, x.at]));
  const ivRows = ivs.results as { team_id: string; status: string; n: number }[];
  const ivCount = (teamId: string, status: string) =>
    ivRows.find((r) => r.team_id === teamId && r.status === status)?.n ?? 0;
  return c.json({
    phase: ev.phase,
    round: ev.round,
    maxRound: await maxRound(db, ev.id),
    teams: (
      teams.results as {
        id: string;
        code: string;
        name: string;
        round: number;
        cluster: string;
        instrument: string | null;
      }[]
    ).map((t) => ({
      code: t.code,
      name: t.name,
      round: t.round,
      cluster: t.cluster,
      instrument: t.instrument,
      members: joined.get(t.id)?.n ?? 0,
      joined: joined.get(t.id)?.joined ?? 0,
      inProgress: ivCount(t.id, 'in_progress'),
      submitted: ivCount(t.id, 'submitted'),
      records: recordCount.get(t.id) ?? 0,
      observations: obsCount.get(t.id) ?? 0,
      lastActivity: lastAt.get(t.id) ?? null,
    })),
  });
});

// ---------- Cetak ----------

/**
 * Content for the paper backup: persona cards with answer keys for the person playing the respondent,
 * blank note sheets per survey, and the observation sheet. Facilitator only.
 */
panel.get('/print', async (c) => {
  const db = c.env.DB;
  const eventId = c.get('me').eventId;
  const [instruments, questions, personas, teams] = await db.batch([
    db
      .prepare(
        'SELECT i.id, i.survey_key, i.title, i.meta, c.name AS cluster FROM instruments i JOIN clusters c ON c.id = i.cluster_id WHERE c.event_id = ? ORDER BY c.id, i.id',
      )
      .bind(eventId),
    db
      .prepare(
        `SELECT q.instrument_id, q.key, q.label, q.text_verbatim, q.answer_type, q.unit_options, q.options, q.reference_period,
           q.probe_hints, q.prior_value, q.skip_logic FROM questions q JOIN instruments i ON i.id = q.instrument_id
           JOIN clusters c ON c.id = i.cluster_id WHERE c.event_id = ? ORDER BY q.instrument_id, q.ord`,
      )
      .bind(eventId),
    db
      .prepare(
        `SELECT p.instrument_id, p.key, p.name, p.profile, p.channel, p.difficulty, p.behavior, p.answer_key, p.clarifications
           FROM personas p JOIN clusters c ON c.id = p.cluster_id WHERE c.event_id = ? ORDER BY p.instrument_id, p.key`,
      )
      .bind(eventId),
    db.prepare(`SELECT t.name, t.instrument_id FROM teams t WHERE t.event_id = ? ORDER BY ${TEAM_ORDER}`).bind(eventId),
  ]);
  const ev = await eventRow(db, eventId);
  const settings = JSON.parse(ev.settings) as { witness_indicators?: unknown[] };
  type Row = Record<string, string | number | null>;
  const qs = questions.results as Row[];
  const ps = personas.results as Row[];
  const ts = teams.results as Row[];
  return c.json({
    event: { name: ev.name, joinCode: ev.join_code },
    witness: settings.witness_indicators ?? [],
    surveys: (instruments.results as Row[]).map((i) => {
      const meta = JSON.parse(i.meta as string) as { current_label?: string; prev_label?: string; period?: string };
      const own = qs.filter((q) => q.instrument_id === i.id);
      return {
        key: i.survey_key,
        title: i.title,
        cluster: i.cluster,
        period: meta.current_label ?? '',
        prevLabel: meta.prev_label ?? '',
        teams: ts.filter((t) => t.instrument_id === i.id).map((t) => t.name),
        questions: own.map((q) => ({
          key: q.key,
          label: q.label,
          text: q.text_verbatim,
          answerType: q.answer_type,
          unitOptions: JSON.parse(q.unit_options as string),
          options: JSON.parse(q.options as string),
          referencePeriod: q.reference_period,
          probeHints: JSON.parse(q.probe_hints as string),
          showIf: q.skip_logic ? JSON.parse(q.skip_logic as string) : null,
        })),
        personas: ps
          .filter((p) => p.instrument_id === i.id)
          .map((p) => {
            const prior: Record<string, number | null> = {};
            for (const q of own) {
              const h = (JSON.parse(q.prior_value as string) as Record<string, number[]>)[p.key as string] ?? [];
              prior[q.key as string] = h.length ? h[h.length - 1] : null;
            }
            return {
              key: p.key,
              name: p.name,
              profile: p.profile,
              channel: p.channel,
              difficulty: p.difficulty,
              reserve: !!(JSON.parse(p.behavior as string) as { reserve?: boolean }).reserve,
              answerKey: JSON.parse(p.answer_key as string),
              clarifications: JSON.parse(p.clarifications as string),
              prior,
            };
          }),
      };
    }),
  });
});

// ---------- Ekspor ----------

const pct = (v: number | null | undefined) => (v == null ? '' : Math.round(v * 1000) / 10);

panel.get('/scores.csv', async (c) => {
  const { facts, weights } = await loadScoreFacts(c.env.DB, c.get('me').eventId);
  const s = computeScores(facts, weights);
  // Per component: overall, Sesi 1 (paper), Sesi 2 (app).
  const compHead = COMPONENTS.flatMap((k) => [k, `${k}_sesi1`, `${k}_sesi2`]);
  const compVals = (x: { scores: Scores; sessions: SessionScores }) =>
    COMPONENTS.flatMap((k) => [pct(x.scores[k]), pct(x.sessions[1][k]), pct(x.sessions[2][k])]);
  const kind = c.req.query('kind') ?? 'individuals';
  if (kind === 'partners' || kind === 'surveys')
    return csvResponse(
      kind === 'partners' ? 'skor-lembaga.csv' : 'skor-survei.csv',
      [kind === 'partners' ? 'lembaga' : 'survei', 'jumlah_orang', ...compHead, 'total'],
      (kind === 'partners' ? s.partners : s.surveys).map((g) => [g.name, g.people, ...compVals(g), pct(g.total)]),
    );
  return csvResponse(
    'skor-individu.csv',
    ['nama', 'lembaga', 'survei', 'tim', ...compHead, 'total', 'jawaban_benar', 'jawaban_dinilai', 'lembar_observasi'],
    s.individuals.map((p) => [
      p.name,
      p.partner,
      p.survey,
      p.team,
      ...compVals(p),
      pct(p.total),
      p.detail.correct,
      p.detail.answers,
      p.detail.observations,
    ]),
  );
});

/**
 * Rangkuman observasi per enumerator untuk debriefing. Menggabungkan lembar observasi dari semua observer.
 * Nama dan mitra yang sama dirangkum sebagai satu orang.
 */
panel.get('/observations/summary', async (c) => {
  const db = c.env.DB;
  const ev = await eventRow(db, c.get('me').eventId);
  const indicators =
    (JSON.parse(ev.settings) as { witness_indicators?: { id: string; text: string; group?: string }[] })
      .witness_indicators ?? [];
  const { results } = await db
    .prepare(
      `SELECT o.interview_id, o.indicator_scores, o.notes, o.created_at, ob.display_name AS observer,
         e.display_name AS name, e.partner_name AS partner, t.name AS team, p.name AS persona, i.channel
       FROM observations o
       JOIN interviews i ON i.id = o.interview_id
       JOIN teams t ON t.id = i.team_id
       JOIN personas p ON p.id = i.persona_id
       JOIN participants e ON e.id = i.enumerator_id
       JOIN participants ob ON ob.id = o.observer_id
       WHERE t.event_id = ? ORDER BY e.display_name, o.created_at`,
    )
    .bind(ev.id)
    .all<{
      interview_id: string;
      indicator_scores: string;
      notes: string | null;
      observer: string;
      name: string;
      partner: string | null;
      team: string;
      persona: string;
      channel: string;
    }>();
  type Item = {
    ya: number;
    tidak: number;
    na: number;
    notes: { text: string; persona: string; observer: string; mark: string }[];
  };
  const people = new Map<
    string,
    {
      name: string;
      partner: string | null;
      teams: Set<string>;
      interviews: Set<string>;
      observers: Set<string>;
      items: Record<string, Item>;
      notes: { text: string; persona: string; observer: string }[];
    }
  >();
  for (const r of results) {
    const key = `${r.name.toLowerCase()}|${(r.partner ?? '').toLowerCase()}`;
    let p = people.get(key);
    if (!p) {
      p = {
        name: r.name,
        partner: r.partner,
        teams: new Set(),
        interviews: new Set(),
        observers: new Set(),
        items: {},
        notes: [],
      };
      people.set(key, p);
    }
    p.teams.add(r.team);
    p.interviews.add(r.interview_id);
    p.observers.add(r.observer);
    if (r.notes?.trim()) p.notes.push({ text: r.notes.trim(), persona: r.persona, observer: r.observer });
    for (const [k, raw] of Object.entries(JSON.parse(r.indicator_scores) as Record<string, unknown>)) {
      const it = (p.items[k] ??= { ya: 0, tidak: 0, na: 0, notes: [] });
      let mark: string | null = null;
      let note = '';
      if (typeof raw === 'number') mark = raw >= 3 ? 'ya' : 'tidak';
      else if (raw && typeof raw === 'object') {
        const o = raw as { v?: unknown; note?: unknown };
        if (o.v === 'ya' || o.v === 'tidak' || o.v === 'na') mark = o.v;
        if (typeof o.note === 'string') note = o.note.trim();
      }
      if (mark === 'ya') it.ya++;
      else if (mark === 'tidak') it.tidak++;
      else if (mark === 'na') it.na++;
      if (note) it.notes.push({ text: note, persona: r.persona, observer: r.observer, mark: mark ?? '' });
    }
  }
  return c.json({
    indicators,
    people: [...people.values()].map((p) => {
      let ya = 0;
      let tidak = 0;
      for (const it of Object.values(p.items)) {
        ya += it.ya;
        tidak += it.tidak;
      }
      return {
        name: p.name,
        partner: p.partner,
        teams: [...p.teams].sort((a, b) => Number(a.replace(/D/g, '')) - Number(b.replace(/D/g, ''))),
        interviews: p.interviews.size,
        observers: [...p.observers],
        share: ya + tidak ? ya / (ya + tidak) : null,
        items: p.items,
        notes: p.notes,
      };
    }),
  });
});

/**
 * One team's data as CSV, one row per record version. Raw values stay as JSON. The panel downloads every team and
 * joins the files in the browser: the whole event in one request would pass the free plan's 10 ms CPU limit.
 */
panel.get('/export.csv', async (c) => {
  const team = c.req.query('team');
  if (!team) throw new HTTPException(400, { message: 'Pilih kelompok.' });
  const { results } = await c.env.DB.prepare(
    `SELECT t.name AS team, t.code, ins.survey_key AS survey, i.session, i.round, i.id AS interview_id, p.name AS persona,
       e.display_name AS enumerator, e.partner_name AS partner, q.label,
       v.version_no, v.change_type, v.actor_role, a.display_name AS actor, v.value, v.note, v.created_at
     FROM record_versions v JOIN records r ON r.id = v.record_id JOIN interviews i ON i.id = r.interview_id
     JOIN teams t ON t.id = i.team_id JOIN personas p ON p.id = i.persona_id JOIN questions q ON q.id = r.question_id
     JOIN instruments ins ON ins.id = p.instrument_id
     LEFT JOIN participants e ON e.id = i.enumerator_id LEFT JOIN participants a ON a.id = v.actor_id
     WHERE t.event_id = ? AND t.code = ? ORDER BY i.session, i.round, q.ord, v.version_no`,
  )
    .bind(c.get('me').eventId, team.toUpperCase())
    .all<Record<string, string | number | null>>();
  return csvResponse(
    'data-event.csv',
    [
      'tim',
      'kode_tim',
      'survei',
      'sesi',
      'ronde',
      'wawancara',
      'responden',
      'enumerator',
      'lembaga_enumerator',
      'pertanyaan',
      'versi',
      'jenis_perubahan',
      'peran',
      'oleh',
      'nilai',
      'catatan',
      'waktu',
    ],
    results.map((r) => [
      r.team,
      r.code,
      r.survey,
      r.session,
      r.round,
      r.interview_id,
      r.persona,
      r.enumerator,
      r.partner,
      r.label,
      r.version_no,
      r.change_type,
      r.actor_role,
      r.actor,
      r.value,
      r.note,
      r.created_at,
    ]),
  );
});

export default panel;
