import type { Pool, PoolClient } from "pg";

export async function recordStudyQuestion(client: Pool | PoolClient, owner: string, source: "practice" | "recall" | "fawzia", question: string, timestamp: number) {
  await client.query(
    `INSERT INTO student_goal_events (owner_email,event_date,source,event_id,total) VALUES ($1,$2,$3,$4,1)
     ON CONFLICT (owner_email,event_date,source,event_id) DO NOTHING`,
    [owner, new Date(timestamp).toISOString().slice(0, 10), source, question],
  );
}
