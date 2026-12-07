// Umpan balik (Tahap 5). Setelah fasilitator membuka fase Umpan balik, peserta melihat wawancara yang ia lakukan
// sebagai enumerator: jawabannya dibanding kunci persona, jenis kesalahan yang terpicu, dan lembar observer.
// Kunci jawaban baru keluar di fase ini (dan Selesai); sebelumnya rute ini menolak.
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { toQuestion, type InstrumentMeta, type QuestionRow } from '../../shared/instrument';
import type { Answer, Answers } from '../../shared/validation';
import { mistakeOf } from '../lib/feedback';
import { computeScores, isCorrect, loadScoreFacts } from '../lib/scoring';
import type { AppEnv } from '../lib/types';
import { readStored } from './observations';
import { challengesOf } from './guide';

const feedback = new Hono<AppEnv>();

interface IvRow {
  id: string;
  session: number;
  round: number;
  status: string;
  draft: string;
  persona_key: string;
  instrument_id: string;
  persona_name: string;
  profile: string | null;
  answer_key: string;
  clarifications: string;
  behavior: string;
  respondent: string | null;
}

feedback.get('/feedback', async (c) => {
  const me = c.get('me');
  if (me.role !== 'enumerator' || !me.teamId)
    throw new HTTPException(403, { message: 'Umpan balik hanya untuk peserta.' });
  const db = c.env.DB;
  const ev = await db.prepare('SELECT phase, settings FROM events WHERE id = ?').bind(me.eventId).first<{
    phase: string;
    settings: string;
  }>();
  if (ev!.phase !== 'feedback' && ev!.phase !== 'closed')
    throw new HTTPException(409, { message: 'Umpan balik dibuka fasilitator setelah Sesi 2 selesai.' });

  const mine = `SELECT i.id FROM interviews i WHERE i.team_id = ? AND i.enumerator_id = ? AND i.status IN ('in_progress', 'submitted')`;
  const [ivs, recs, qs, obs, meta] = await db.batch([
    db
      .prepare(
        `SELECT i.id, i.session, i.round, i.status, i.draft, p.key AS persona_key, p.name AS persona_name, p.profile, p.instrument_id,
           p.answer_key, p.clarifications, p.behavior, u.display_name AS respondent
         FROM interviews i JOIN personas p ON p.id = i.persona_id LEFT JOIN participants u ON u.id = i.respondent_id
         WHERE i.id IN (${mine}) ORDER BY i.session, i.round`,
      )
      .bind(me.teamId, me.id),
    db
      .prepare(
        `SELECT r.interview_id, q.key, v.value FROM records r JOIN questions q ON q.id = r.question_id
         JOIN record_versions v ON v.id = r.current_version_id WHERE r.interview_id IN (${mine})`,
      )
      .bind(me.teamId, me.id),
    db
      .prepare(
        `SELECT q.* FROM questions q WHERE q.instrument_id IN
           (SELECT p.instrument_id FROM interviews i JOIN personas p ON p.id = i.persona_id WHERE i.id IN (${mine}))
         ORDER BY q.instrument_id, q.ord`,
      )
      .bind(me.teamId, me.id),
    db
      .prepare(
        `SELECT o.interview_id, o.indicator_scores, o.leading_questions, o.neutral_probes, o.notes,
           u.display_name AS observer, u.role FROM observations o JOIN participants u ON u.id = o.observer_id
         WHERE o.interview_id IN (${mine}) ORDER BY o.created_at`,
      )
      .bind(me.teamId, me.id),
    db
      .prepare(
        `SELECT DISTINCT p.instrument_id, ins.meta FROM interviews i JOIN personas p ON p.id = i.persona_id
         JOIN instruments ins ON ins.id = p.instrument_id WHERE i.id IN (${mine})`,
      )
      .bind(me.teamId, me.id),
  ]);

  // Interviews can be of different surveys (each enumerator practises their own), so questions and the period label
  // are kept per survey.
  const periods = new Map(
    (meta.results as { instrument_id: string; meta?: string }[]).map((m) => [
      m.instrument_id,
      (JSON.parse(m.meta ?? '{}') as InstrumentMeta).current_label ?? '',
    ]),
  );
  const indicators =
    (JSON.parse(ev!.settings) as { witness_indicators?: { id: string; text: string; group?: string }[] })
      .witness_indicators ?? [];
  const questionsOf = new Map<string, { q: ReturnType<typeof toQuestion>; prior: Record<string, number[]> }[]>();
  for (const r of qs.results as (QuestionRow & { prior_value: string; instrument_id: string })[]) {
    if (!questionsOf.has(r.instrument_id)) questionsOf.set(r.instrument_id, []);
    questionsOf
      .get(r.instrument_id)!
      .push({ q: toQuestion(r), prior: JSON.parse(r.prior_value) as Record<string, number[]> });
  }

  const recorded = new Map<string, Answers>();
  for (const r of recs.results as { interview_id: string; key: string; value: string }[]) {
    if (!recorded.has(r.interview_id)) recorded.set(r.interview_id, {});
    recorded.get(r.interview_id)![r.key] = JSON.parse(r.value) as Answer;
  }

  // The official score (sent interviews only), for this participant alone.
  const { facts, weights } = await loadScoreFacts(db, me.eventId, me.teamId);
  const own = computeScores(facts, weights).individuals.find((i) => i.id === me.id);

  return c.json({
    score: own ? { scores: own.scores, sessions: own.sessions, total: own.total } : null,
    indicators,
    interviews: (ivs.results as unknown as IvRow[]).map((iv) => {
      const key = JSON.parse(iv.answer_key) as Answers;
      const notes = JSON.parse(iv.clarifications) as Record<string, string>;
      const challenges = challengesOf(iv.behavior);
      // Submitted: the records. Not sent before the session closed: the last autosaved draft.
      const answers =
        iv.status === 'submitted'
          ? (recorded.get(iv.id) ?? {})
          : ((JSON.parse(iv.draft) as { answers?: Answers }).answers ?? {});
      const period = periods.get(iv.instrument_id) ?? '';
      let correct = 0;
      let scored = 0;
      const items = (questionsOf.get(iv.instrument_id) ?? []).flatMap(({ q, prior }) => {
        const k = key[q.key];
        const a = answers[q.key];
        if (!k && !a) return [];
        // Same rule as the score: every keyed question except free text.
        const counted = !!k && q.answerType !== 'text';
        const ok = counted ? isCorrect(q, k, a, period) : null;
        if (counted) {
          scored++;
          if (ok) correct++;
        }
        const hist = prior[iv.persona_key] ?? [];
        return [
          {
            ...q,
            mine: a ?? null,
            expected: k ?? null,
            correct: ok,
            mistake: counted && !ok ? mistakeOf(q, k!, a, hist.length ? hist[hist.length - 1] : null, period) : null,
            note: notes[q.key] ?? null,
            challenge: challenges[q.key] ?? null,
          },
        ];
      });
      return {
        id: iv.id,
        session: iv.session,
        round: iv.round,
        status: iv.status,
        respondent: iv.respondent,
        persona: { name: iv.persona_name, profile: iv.profile },
        correct,
        scored,
        questions: items,
        observations: (
          obs.results as {
            interview_id: string;
            indicator_scores: string;
            leading_questions: number;
            neutral_probes: number;
            notes: string | null;
            observer: string;
            role: string;
          }[]
        )
          .filter((o) => o.interview_id === iv.id)
          .map((o) => ({
            observer: o.observer,
            staff: o.role !== 'enumerator',
            ...readStored(o.indicator_scores),
            leading: o.leading_questions,
            neutral: o.neutral_probes,
            notes: o.notes ?? '',
          })),
      };
    }),
  });
});

export default feedback;
