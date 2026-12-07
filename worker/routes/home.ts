// Beranda peserta dan daftar tim untuk staf.
import { Hono } from 'hono';
import { requireRole, viewedTeam } from '../lib/access';
import { loadGroup, myRole, slotOf } from '../lib/rounds';
import { interviewsOpen } from '../lib/stages';
import type { AppEnv, Phase } from '../lib/types';

const home = new Hono<AppEnv>();

home.get('/home', async (c) => {
  const me = c.get('me');
  const db = c.env.DB;
  const teamId = await viewedTeam(c);

  const [team, ivs, activity, current] = await db.batch([
    db
      .prepare(
        `SELECT t.code, t.name, e.name AS event_name, e.phase, c.name AS cluster, i.title AS instrument, i.meta
         FROM teams t JOIN events e ON e.id = t.event_id JOIN clusters c ON c.id = t.cluster_id
         LEFT JOIN participants pp ON pp.id = ? AND pp.team_id = t.id
         LEFT JOIN instruments i ON i.id = COALESCE(pp.instrument_id, t.instrument_id) WHERE t.id = ?`,
      )
      .bind(me.id, teamId),
    db.prepare('SELECT status, COUNT(*) AS n FROM interviews WHERE team_id = ? GROUP BY status').bind(teamId),
    db
      .prepare(
        `SELECT a.created_at, a.text, p.display_name AS actor FROM activity a LEFT JOIN participants p ON p.id = a.actor_id
         WHERE a.team_id = ? ORDER BY a.created_at DESC LIMIT 10`,
      )
      .bind(teamId),
    db
      .prepare(
        `SELECT i.id, i.status FROM interviews i JOIN teams t ON t.id = i.team_id JOIN events e ON e.id = t.event_id
         WHERE i.team_id = ? AND i.session = CASE e.phase WHEN 'session1' THEN 1 WHEN 'session2' THEN 2 END AND i.round = t.round
           AND i.status != 'draft'`,
      )
      .bind(teamId),
  ]);
  const group = await loadGroup(db, teamId);
  const slot = group.session ? slotOf(group, group.session, group.round) : null;
  const person = (m: { id: string; name: string }) => ({ id: m.id, name: m.name });
  const iv = current.results[0] as { id: string; status: string } | undefined;
  const mine = group.members.find((m) => m.id === me.id);

  const t = team.results[0] as {
    code: string;
    name: string;
    event_name: string;
    phase: Phase;
    cluster: string;
    instrument: string | null;
    meta: string | null;
  };
  const counts = Object.fromEntries((ivs.results as { status: string; n: number }[]).map((r) => [r.status, r.n]));
  const meta = t.meta ? (JSON.parse(t.meta) as { period?: string }) : {};

  return c.json({
    event: { name: t.event_name, phase: t.phase },
    team: { code: t.code, name: t.name, cluster: t.cluster, instrument: t.instrument, period: meta.period ?? null },
    members: group.members.map((m) => ({
      id: m.id,
      displayName: m.name,
      partnerName: m.partner,
      role: 'enumerator',
      seat: m.seat,
      isMe: m.id === me.id,
    })),
    // The personas this participant plays as respondent (not the answer key).
    myPersonas: mine ? { 1: mine.personas[1]?.name ?? null, 2: mine.personas[2]?.name ?? null } : null,
    round: group.session
      ? {
          session: group.session,
          round: group.round,
          rounds: group.members.length,
          myRole: myRole(group, me.id),
          enumerator: slot ? person(slot.enumerator) : null,
          respondent: slot
            ? { ...person(slot.respondent), persona: slot.respondent.personas[group.session]?.name ?? null }
            : null,
          observers: slot ? slot.observers.map(person) : [],
          interview: iv ? { id: iv.id, status: iv.status } : null,
        }
      : null,
    interviews: {
      open: interviewsOpen(t.phase),
      inProgress: counts.in_progress ?? 0,
      submitted: counts.submitted ?? 0,
    },
    activity: (activity.results as { created_at: string; text: string; actor: string | null }[]).map((a) => ({
      at: a.created_at,
      actor: a.actor,
      text: a.text,
    })),
  });
});

home.get('/teams', requireRole('facilitator', 'observer'), async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT t.code, t.name, c.name AS cluster, i.title AS instrument FROM teams t
     JOIN clusters c ON c.id = t.cluster_id LEFT JOIN instruments i ON i.id = t.instrument_id
     WHERE t.event_id = ? ORDER BY CAST(SUBSTR(t.name, 5) AS INTEGER)`,
  )
    .bind(c.get('me').eventId)
    .all();
  return c.json({ teams: results });
});

/** Ends the session on this device. */
home.post('/logout', async (c) => {
  await c.env.DB.prepare('UPDATE participants SET auth_uid = NULL WHERE id = ?').bind(c.get('me').id).run();
  return c.json({ ok: true });
});

export default home;
