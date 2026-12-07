// Panel fasilitator. Kriteria: satu event penuh bisa diatur tanpa menyentuh database.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { api, EVENT, joinAs, staff, submittedInterview, TEAM_A } from './helpers';
import { setEventPhase } from './phase';

const setPhase = (phase: string, round = 1) => setEventPhase(env.DB, phase, round);
const count = async (sql: string) => (await env.DB.prepare(sql).first<{ n: number }>())!.n;

function csv(teams: number) {
  const partners = ['Mitra A', 'Mitra B', 'Mitra C', 'Mitra D', 'Mitra E', 'Mitra F'];
  const lines = ['nama;lembaga;tim'];
  for (let i = 0; i < teams * 3; i++) lines.push(`Peserta ${i + 1};${partners[i % 6]};`);
  return lines.join('\n');
}

describe('akses panel', () => {
  it('hanya fasilitator', async () => {
    const sup = await joinAs(TEAM_A, 1);
    for (const path of ['/facilitator/setup', '/facilitator/monitor', '/facilitator/export.csv'])
      expect((await api(path, { token: sup })).status).toBe(403);
    expect((await api('/facilitator/reset', { token: sup, body: { confirm: EVENT } })).status).toBe(403);
    expect((await api('/facilitator/monitor', { token: await staff('observer') })).status).toBe(403);
  });
});

describe('setup', () => {
  it('menampilkan event, klaster dengan survei, dan tim beserta anggotanya', async () => {
    const res = (await api('/facilitator/setup', { token: await staff('facilitator') })).json;
    expect(res.event).toMatchObject({ joinCode: EVENT, phase: 'setup' });
    expect(res.clusters).toHaveLength(3);
    expect(res.clusters[0].instruments.length).toBeGreaterThan(0);
    expect(res.teams).toHaveLength(14);
    expect(res.teams[0].members).toHaveLength(3);
  });

  it('mengubah nama, tanggal, dan bobot skor', async () => {
    const fac = await staff('facilitator');
    const put = (body: unknown) => api('/facilitator/event', { token: fac, method: 'PUT', body });
    expect((await put({ weights: { accuracy: -1 } })).status).toBe(400);
    expect((await put({ eventDate: '6 Nov' })).status).toBe(400);
    expect((await put({ name: 'Gladi', eventDate: '2026-11-03', weights: { accuracy: 3, probing: 0 } })).status).toBe(
      200,
    );
    const ev = (await api('/facilitator/setup', { token: fac })).json.event;
    expect(ev).toMatchObject({ name: 'Gladi', eventDate: '2026-11-03' });
    expect(ev.weights).toEqual({ accuracy: 3, probing: 0 });
  });

  it('impor CSV membangun ulang tim: kode lama dipertahankan, tim baru dibuat, peserta bisa masuk', async () => {
    const fac = await staff('facilitator');
    await setPhase('session1');
    expect((await api('/facilitator/roster', { token: fac, body: { csv: csv(3) } })).status).toBe(409);
    await setPhase('setup');
    const bad = await api('/facilitator/roster', { token: fac, body: { csv: 'nama;tim\nAni;x' } });
    expect(bad.status).toBe(400);
    expect(bad.json.issues[0]).toMatchObject({ line: 2, code: 'bad_team' });

    const res = await api('/facilitator/roster', { token: fac, body: { csv: csv(15) } });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ teams: 15, participants: 45 });
    const setup = (await api('/facilitator/setup', { token: fac })).json;
    expect(setup.teams).toHaveLength(15);
    expect(setup.teams[0].code).toBe(TEAM_A);
    expect(setup.teams[14].code).toMatch(/^[A-Z]{3}5[A-Z]{2}$/);
    for (const t of setup.teams) {
      expect(t.members.map((m: { role: string }) => m.role)).toEqual(['enumerator', 'enumerator', 'enumerator']);
      expect(new Set(t.members.map((m: { partner: string }) => m.partner)).size).toBe(3);
    }
    // The facilitator's own session survives; a new member can join with the team code.
    expect((await api('/facilitator/setup', { token: fac })).status).toBe(200);
    const lookup = await api('/join/lookup', { body: { joinCode: EVENT, teamCode: setup.teams[14].code } });
    expect(lookup.status).toBe(200);
    expect(lookup.json.members).toHaveLength(3);

    // A smaller roster removes the extra teams.
    expect((await api('/facilitator/roster', { token: fac, body: { csv: csv(2) } })).json.teams).toBe(2);
    expect(await count('SELECT COUNT(*) AS n FROM teams')).toBe(2);
  });

  it('impor CSV dengan survei, kelompok berempat, dan persona', async () => {
    const fac = await staff('facilitator');
    const lines = ['nama;lembaga;survei;persona 1;persona 2'];
    for (let i = 0; i < 7; i++) lines.push(`SPH ${i + 1};Lembaga ${i % 3};sph;;`);
    lines.push('Konsumen 1;L1;Survei Konsumen;Bu Rosmawati;Bu Maryam', 'Konsumen 2;L2;sk;;', 'Konsumen 3;L3;sk;;');
    const res = await api('/facilitator/roster', { token: fac, body: { csv: lines.join('\n') } });
    expect(res.status, res.text).toBe(200);
    expect(res.json).toMatchObject({ teams: 3, participants: 10 });
    const setup = (await api('/facilitator/setup', { token: fac })).json;
    expect(setup.event.maxRound).toBe(4);
    type M = { seat: number; persona1: string; persona2: string };
    expect(setup.teams.map((t: { surveyKey: string; members: M[] }) => [t.surveyKey, t.members.length])).toEqual([
      ['sph', 4],
      ['sph', 3],
      ['sk', 3],
    ]);
    expect(setup.teams[0].members.map((m: M) => m.seat)).toEqual([1, 2, 3, 4]);
    expect(setup.teams[2].members[0]).toMatchObject({ persona1: 'r1', persona2: 'r4' });
    for (const t of setup.teams) expect(new Set(t.members.map((m: M) => m.persona1)).size).toBe(t.members.length);
    const sk = setup.clusters
      .flatMap((c: { instruments: { key: string }[] }) => c.instruments)
      .find((i: { key: string }) => i.key === 'sk');
    // Reserve personas without an answer key cannot be given to anyone.
    expect(sk.personas.map((p: { key: string }) => p.key)).toEqual(['r1', 'r2', 'r3', 'r4']);

    const bad = await api('/facilitator/roster', {
      token: fac,
      body: { csv: 'nama;survei;persona 1\nAni;sk;Rumah tangga E\nBudi;xyz;' },
    });
    expect(bad.status).toBe(400);
    expect(bad.json.issues.map((i: { code: string }) => i.code)).toEqual(['bad_survey', 'short', 'bad_persona']);
  });

  it('impor CSV dengan survei berbeda dalam satu kelompok: tiap peserta membawa surveinya sendiri', async () => {
    const fac = await staff('facilitator');
    const lines = ['nama;lembaga;kelompok;survei', 'Ani;L1;1;sph', 'Budi;L2;1;sk', 'Citra;L3;1;sph'];
    const res = await api('/facilitator/roster', { token: fac, body: { csv: lines.join('\n') } });
    expect(res.status, res.text).toBe(200);
    const { results } = await env.DB.prepare(
      `SELECT u.display_name, u.seat, ui.survey_key AS own, pi.survey_key AS played
       FROM participants u JOIN instruments ui ON ui.id = u.instrument_id
       JOIN personas p ON p.id = u.persona1_id JOIN instruments pi ON pi.id = p.instrument_id
       WHERE u.team_id IS NOT NULL ORDER BY u.seat`,
    ).all<{ display_name: string; seat: number; own: string; played: string }>();
    expect(results.map((r) => [r.display_name, r.own])).toEqual([
      ['Ani', 'sph'],
      ['Budi', 'sk'],
      ['Citra', 'sph'],
    ]);
    // Seat 1 is interviewed by seat 3 (sph), seat 2 by seat 1 (sph), seat 3 by seat 2 (sk).
    expect(results.map((r) => r.played)).toEqual(['sph', 'sph', 'sk']);
    const setup = (await api('/facilitator/setup', { token: fac })).json;
    expect(setup.teams[0].members.map((m: { survey: string }) => m.survey)).toEqual(['sph', 'sk', 'sph']);
  });

  it('mengganti survei tim sebelum wawancara dimulai', async () => {
    const fac = await staff('facilitator');
    const put = (code: string, surveyKey: string) =>
      api(`/facilitator/teams/${code}`, { token: fac, method: 'PUT', body: { surveyKey } });
    expect((await put(TEAM_A, 'nope')).status).toBe(400);
    expect((await put(TEAM_A, 'sph')).status).toBe(200);
    const team = (await api('/facilitator/setup', { token: fac })).json.teams[0];
    expect(team.surveyKey).toBe('sph');
    // Personas follow the new survey.
    expect(team.members.map((m: { persona1: string }) => m.persona1)).toEqual(['r1', 'r2', 'r3']);
    await put(TEAM_A, 'pihps-trad');
    await setPhase('session1');
    await submittedInterview(TEAM_A);
    expect((await put(TEAM_A, 'sph')).status).toBe(409);
  });
});

describe('pantauan, mode latihan, dan ekspor', () => {
  it('pantauan menghitung anggota, wawancara, record, dan observasi tiap tim', async () => {
    await setPhase('session1');
    await submittedInterview(TEAM_A);
    await setPhase('session1', 2);
    await api('/interviews', { token: await joinAs(TEAM_A, 2), body: {} });
    const res = (await api('/facilitator/monitor', { token: await staff('facilitator') })).json;
    expect(res).toMatchObject({ phase: 'session1', round: 2, maxRound: 3 });
    expect(res.teams).toHaveLength(14);
    const a = res.teams[0];
    expect(a).toMatchObject({ code: TEAM_A, members: 3, inProgress: 1, submitted: 1, observations: 0 });
    expect(a.joined).toBeGreaterThanOrEqual(2);
    expect(a.records).toBeGreaterThan(0);
  });

  it('mode latihan menghapus pekerjaan tim, tim dan peserta tetap', async () => {
    await setPhase('session1');
    await submittedInterview(TEAM_A);
    const fac = await staff('facilitator');
    expect((await api('/facilitator/reset', { token: fac, body: { confirm: 'SALAH' } })).status).toBe(400);
    expect((await api('/facilitator/reset', { token: fac, body: { confirm: EVENT.toLowerCase() } })).status).toBe(200);
    expect(await count('SELECT COUNT(*) AS n FROM interviews')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM record_versions')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM participants WHERE team_id IS NOT NULL')).toBe(42);
    expect((await env.DB.prepare('SELECT phase FROM events').first<{ phase: string }>())!.phase).toBe('setup');
  });

  it('ekspor skor dan seluruh data event sebagai CSV', async () => {
    await setPhase('session1');
    await submittedInterview(TEAM_A);
    const fac = await staff('facilitator');
    for (const kind of ['individuals', 'partners', 'surveys']) {
      const r = await api(`/facilitator/scores.csv?kind=${kind}`, { token: fac });
      expect(r.status).toBe(200);
      expect(r.type).toContain('text/csv');
    }
    // One row per participant (42 in the seed), with Sesi 1 and Sesi 2 columns.
    const people = (await api('/facilitator/scores.csv', { token: fac })).text.trim().split('\n');
    expect(people).toHaveLength(43);
    expect(people[0]).toContain('nama,lembaga,survei,tim,accuracy,accuracy_sesi1,accuracy_sesi2,probing');
    expect((await api('/facilitator/export.csv', { token: fac })).status).toBe(400);
    const all = await api(`/facilitator/export.csv?team=${TEAM_A}`, { token: fac });
    expect(all.text).toContain('tim,kode_tim,survei,sesi,ronde,wawancara');
    expect(all.text).toContain('Tim 1,PSR1KQ,pihps-trad,1,1,');
  });
});
