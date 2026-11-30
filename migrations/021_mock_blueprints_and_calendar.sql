ALTER TABLE daily_challenges ADD COLUMN chapter_codes jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE daily_mock_results ADD COLUMN flags jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE mock_blueprints (
  id uuid PRIMARY KEY,
  title text NOT NULL,
  mix jsonb NOT NULL,
  question_ids jsonb NOT NULL,
  calculator boolean NOT NULL,
  ranked boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
