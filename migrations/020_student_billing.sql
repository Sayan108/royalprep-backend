CREATE TABLE student_payment_orders (
  id uuid PRIMARY KEY,
  owner_email text NOT NULL REFERENCES student_accounts(email),
  plan_id text NOT NULL,
  gateway text NOT NULL CHECK (gateway IN ('stripe','razorpay','demo')),
  currency text NOT NULL CHECK (currency IN ('INR','GBP','USD')),
  amount integer NOT NULL CHECK (amount > 0),
  coupon text,
  credited_order uuid UNIQUE REFERENCES student_payment_orders(id),
  gateway_ref text,
  payment_ref text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed','refunded')),
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz,
  UNIQUE (gateway,gateway_ref),
  UNIQUE (gateway,payment_ref)
);
CREATE INDEX student_payment_orders_owner_idx ON student_payment_orders (owner_email,created_at);
