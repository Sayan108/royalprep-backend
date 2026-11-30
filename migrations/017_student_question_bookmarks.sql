CREATE TABLE student_question_bookmarks (
  owner_email text NOT NULL REFERENCES student_accounts(email),
  question_id text NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  saved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_email, question_id)
);
