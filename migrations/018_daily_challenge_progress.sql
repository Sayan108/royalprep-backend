ALTER TABLE daily_quiz_attempts ADD COLUMN started_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE daily_quiz_attempts ADD COLUMN score integer;
ALTER TABLE daily_quiz_attempts ADD COLUMN total integer;
ALTER TABLE daily_mock_results ADD COLUMN started_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE daily_mock_results ADD COLUMN total integer;
