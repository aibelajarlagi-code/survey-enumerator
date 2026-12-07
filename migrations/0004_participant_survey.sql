-- Survei per peserta: tiap peserta berlatih sebagai enumerator untuk surveinya sendiri, walau satu kelompok
-- berisi survei berbeda. NULL = ikut survei kelompok (teams.instrument_id), jadi data lama tetap berlaku.
ALTER TABLE participants ADD COLUMN instrument_id TEXT REFERENCES instruments (id);
UPDATE participants SET instrument_id = (SELECT t.instrument_id FROM teams t WHERE t.id = participants.team_id)
  WHERE team_id IS NOT NULL;
