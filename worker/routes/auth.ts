// Masuk tanpa kata sandi: peserta memilih namanya dari daftar acara (atau "Lainnya" untuk peserta pengganti) dan
// mengisi instansinya sekali. Jalur lama dengan kode event dan kode tim tetap ada. Staf masuk dengan PIN event.
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { verifyPin } from '../../shared/pin.mjs';
import { assertNotLocked, recordFailure } from '../lib/ratelimit';
import { signSession, type Role } from '../lib/session';
import type { AppEnv } from '../lib/types';

const TEN_MIN = 10 * 60e3;
/** Wrong event/team codes or names allowed per IP in 10 minutes (a whole hotel shares one IP). */
const JOIN_FAILURES = 30;
/** Wrong PINs allowed per IP in 10 minutes. */
const PIN_FAILURES = 5;

const auth = new Hono<AppEnv>();

const ip = (h: string | undefined) => h || 'local';
const norm = (s: unknown) =>
  String(s ?? '')
    .trim()
    .toUpperCase();

async function findTeam(db: D1Database, joinCode: string, teamCode: string) {
  return db
    .prepare(
      `SELECT t.id, t.code, t.name, t.event_id, c.name AS cluster, i.title AS instrument
       FROM teams t JOIN events e ON e.id = t.event_id JOIN clusters c ON c.id = t.cluster_id LEFT JOIN instruments i ON i.id = t.instrument_id
       WHERE e.join_code = ? AND t.code = ?`,
    )
    .bind(joinCode, teamCode)
    .first<{ id: string; code: string; name: string; event_id: string; cluster: string; instrument: string | null }>();
}

auth.post('/join/lookup', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const key = 'join:' + ip(c.req.header('cf-connecting-ip'));
  await assertNotLocked(c.env.DB, key, JOIN_FAILURES, TEN_MIN);
  const team = await findTeam(c.env.DB, norm(body.joinCode), norm(body.teamCode));
  if (!team) {
    await recordFailure(c.env.DB, key, TEN_MIN);
    throw new HTTPException(404, { message: 'Kode event atau kode tim tidak dikenal.' });
  }
  const { results } = await c.env.DB.prepare(
    'SELECT id, display_name, partner_name, role FROM participants WHERE team_id = ? ORDER BY id',
  )
    .bind(team.id)
    .all();
  return c.json({
    team: { code: team.code, name: team.name, cluster: team.cluster, instrument: team.instrument },
    members: results.map((m) => ({ id: m.id, displayName: m.display_name, partnerName: m.partner_name, role: m.role })),
  });
});

/** The event participants pick their name from: the most recently created one. */
async function currentEvent(db: D1Database) {
  return db
    .prepare('SELECT id, name, event_date FROM events ORDER BY created_at DESC, id DESC LIMIT 1')
    .first<{ id: string; name: string; event_date: string }>();
}

/** Names to pick from: every participant with a team in the current event, with their team and survey. */
auth.get('/join/people', async (c) => {
  const ev = await currentEvent(c.env.DB);
  if (!ev) return c.json({ event: null, people: [] });
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.display_name, p.partner_name, p.auth_uid IS NOT NULL AS joined, t.name AS team, i.title AS survey
     FROM participants p JOIN teams t ON t.id = p.team_id LEFT JOIN instruments i ON i.id = COALESCE(p.instrument_id, t.instrument_id)
     WHERE t.event_id = ? AND p.role = 'enumerator' ORDER BY p.display_name COLLATE NOCASE, t.name`,
  )
    .bind(ev.id)
    .all<{
      id: string;
      display_name: string;
      partner_name: string | null;
      joined: number;
      team: string;
      survey: string | null;
    }>();
  return c.json({
    event: { name: ev.name, date: ev.event_date },
    people: results.map((p) => ({
      id: p.id,
      displayName: p.display_name,
      partnerName: p.partner_name,
      joined: !!p.joined,
      team: p.team,
      survey: p.survey,
    })),
  });
});

type Joining = {
  id: string;
  role: Role;
  display_name: string;
  partner_name: string | null;
  team_id: string;
  event_id: string;
  code: string;
  name: string;
};

const clean = (v: unknown, max: number) =>
  String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

auth.post('/join', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const key = 'join:' + ip(c.req.header('cf-connecting-ip'));
  await assertNotLocked(c.env.DB, key, JOIN_FAILURES, TEN_MIN);
  const db = c.env.DB;
  const pid = String(body.participantId ?? body.replaceId ?? '');
  // With codes (old cards) the person must be in that team; without, any participant of the current event.
  let teamId: string | null = null;
  let eventId: string | null = null;
  if (body.joinCode || body.teamCode) {
    const team = await findTeam(db, norm(body.joinCode), norm(body.teamCode));
    if (!team) {
      await recordFailure(db, key, TEN_MIN);
      throw new HTTPException(404, { message: 'Kode event atau kode tim tidak dikenal.' });
    }
    teamId = team.id;
  } else eventId = (await currentEvent(db))?.id ?? null;
  const p = await db
    .prepare(
      `SELECT p.id, p.role, p.display_name, p.partner_name, p.auth_uid, p.team_id, t.event_id, t.code, t.name
       FROM participants p JOIN teams t ON t.id = p.team_id WHERE p.id = ? AND (t.id = ? OR t.event_id = ?)`,
    )
    .bind(pid, teamId, eventId)
    .first<Joining & { auth_uid: string | null }>();
  if (!p) {
    await recordFailure(db, key, TEN_MIN);
    throw new HTTPException(404, { message: 'Nama tidak ditemukan.' });
  }
  // "Lainnya": a substitute takes the seat of a listed person who never signed in, under their own name.
  let name = p.display_name;
  const substitute = body.replaceId != null;
  if (substitute) {
    name = clean(body.displayName, 60);
    if (!name) throw new HTTPException(400, { message: 'Tulis nama Anda.' });
    if (p.auth_uid)
      throw new HTTPException(409, {
        message: `${p.display_name} sudah pernah masuk, jadi kursinya tidak bisa diganti.`,
      });
  }
  const partner = clean(body.partnerName, 80) || (substitute ? '' : (p.partner_name ?? ''));
  if (!partner) throw new HTTPException(400, { message: 'Tulis nama instansi Anda.' });
  // A new session replaces the old one, so a lost or shared device stops working.
  const sid = crypto.randomUUID();
  await db.batch([
    db
      .prepare('UPDATE participants SET auth_uid = ?, display_name = ?, partner_name = ? WHERE id = ?')
      .bind(sid, name, partner, p.id),
    db
      .prepare('INSERT INTO activity (id, team_id, actor_id, text) VALUES (?, ?, ?, ?)')
      .bind(
        crypto.randomUUID(),
        p.team_id,
        p.id,
        substitute ? `bergabung menggantikan ${p.display_name}` : 'bergabung ke tim',
      ),
  ]);
  const team = { id: p.team_id, event_id: p.event_id, code: p.code, name: p.name };
  const token = await signSession(c.env.SESSION_SECRET, {
    sid,
    pid: p.id,
    eid: team.event_id,
    tid: team.id,
    role: p.role,
  });
  return c.json({
    token,
    me: { id: p.id, displayName: name, role: p.role, team: { code: team.code, name: team.name } },
  });
});

auth.post('/staff/login', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const key = 'pin:' + ip(c.req.header('cf-connecting-ip'));
  await assertNotLocked(c.env.DB, key, PIN_FAILURES, TEN_MIN);
  const role = body.role === 'observer' ? 'observer' : 'facilitator';
  const name =
    String(body.displayName ?? '')
      .trim()
      .slice(0, 60) || (role === 'observer' ? 'Observer' : 'Fasilitator');
  // Without an event code the PIN is checked against the current event.
  const ev = await (
    body.joinCode
      ? c.env.DB.prepare('SELECT id, facilitator_pin_hash FROM events WHERE join_code = ?').bind(norm(body.joinCode))
      : c.env.DB.prepare('SELECT id, facilitator_pin_hash FROM events ORDER BY created_at DESC, id DESC LIMIT 1')
  ).first<{ id: string; facilitator_pin_hash: string }>();
  if (!ev || !(await verifyPin(String(body.pin ?? ''), ev.facilitator_pin_hash))) {
    await recordFailure(c.env.DB, key, TEN_MIN);
    throw new HTTPException(401, { message: body.joinCode ? 'Kode event atau PIN salah.' : 'PIN salah.' });
  }
  const id = 'pt_staff_' + crypto.randomUUID();
  const sid = crypto.randomUUID();
  await c.env.DB.prepare(
    'INSERT INTO participants (id, event_id, team_id, auth_uid, display_name, role) VALUES (?, ?, NULL, ?, ?, ?)',
  )
    .bind(id, ev.id, sid, name, role)
    .run();
  const token = await signSession(c.env.SESSION_SECRET, { sid, pid: id, eid: ev.id, tid: null, role });
  return c.json({ token, me: { id, displayName: name, role, team: null } });
});

export default auth;
