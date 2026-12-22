CREATE TABLE users (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 name text NOT NULL, email text NOT NULL UNIQUE,
 password_hash text, role text NOT NULL CHECK(role IN ('CUSTOMER','RESTAURANT','RIDER','ADMIN')),
 is_active boolean NOT NULL DEFAULT true, is_evaluation boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK (is_evaluation OR password_hash IS NOT NULL)
);
CREATE UNIQUE INDEX uq_email_ci ON users(lower(email));
CREATE TABLE restaurants (
 id uuid PRIMARY KEY REFERENCES users, name text NOT NULL,
 latitude double precision NOT NULL CHECK(latitude BETWEEN -90 AND 90),
 longitude double precision NOT NULL CHECK(longitude BETWEEN -180 AND 180),
 is_active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE riders (
 id uuid PRIMARY KEY REFERENCES users, capacity smallint NOT NULL DEFAULT 1 CHECK(capacity>0),
 is_available boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE orders (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL REFERENCES users,
 restaurant_id uuid NOT NULL REFERENCES restaurants,
 status text NOT NULL DEFAULT 'PLACED' CHECK(status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
 payment_status text NOT NULL DEFAULT 'PENDING' CHECK(payment_status IN ('PENDING','SUCCEEDED','FAILED')),
 total numeric(12,2) NOT NULL CHECK(total>0 AND total<>'NaN'),
 delivery_lat double precision NOT NULL CHECK(delivery_lat BETWEEN -90 AND 90),
 delivery_lng double precision NOT NULL CHECK(delivery_lng BETWEEN -180 AND 180),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 accepted_at timestamptz, ready_at timestamptz, picked_up_at timestamptz,
 delivered_at timestamptz, cancelled_at timestamptz, cancellation_reason text,
 version integer NOT NULL DEFAULT 1 CHECK(version>0),
 CHECK(status IN ('PLACED','CANCELLED') OR payment_status='SUCCEEDED'),
 UNIQUE(id,customer_id)
);
CREATE INDEX orders_customer ON orders(customer_id,created_at DESC);
CREATE INDEX orders_restaurant ON orders(restaurant_id,status,created_at);
CREATE TABLE idempotency_keys (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL REFERENCES users,
 idempotency_key text NOT NULL CHECK(length(idempotency_key) BETWEEN 1 AND 255),
 request_hash text NOT NULL, order_id uuid NOT NULL, response_body jsonb NOT NULL,
 response_status smallint NOT NULL CHECK(response_status BETWEEN 100 AND 599),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(customer_id,idempotency_key), FOREIGN KEY(order_id,customer_id) REFERENCES orders(id,customer_id)
);
CREATE TABLE payment_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), provider_event_id text NOT NULL UNIQUE,
 order_id uuid NOT NULL REFERENCES orders, event_type text NOT NULL,
 amount numeric(12,2) NOT NULL CHECK(amount>0 AND amount<>'NaN'),
 processing_status text NOT NULL DEFAULT 'RECEIVED',
 received_at timestamptz NOT NULL DEFAULT clock_timestamp(), processed_at timestamptz
);
CREATE INDEX payments_order ON payment_events(order_id);
CREATE TABLE dispatch_offers (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES orders,
 rider_id uuid NOT NULL REFERENCES riders,
 status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','ACCEPTED','EXPIRED','REJECTED','CANCELLED')),
 distance_meters integer NOT NULL CHECK(distance_meters>=0),
 attempt_number integer NOT NULL CHECK(attempt_number>0),
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT statement_timestamp()+interval '30 seconds',
 responded_at timestamptz, CHECK(expires_at>created_at),
 UNIQUE(id,order_id,rider_id), UNIQUE(id,order_id), UNIQUE(order_id,attempt_number)
);
CREATE UNIQUE INDEX uq_pending_offer_per_order ON dispatch_offers(order_id) WHERE status='PENDING';
CREATE INDEX offers_rider ON dispatch_offers(rider_id,status,expires_at);
CREATE TABLE assignments (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES orders,
 rider_id uuid NOT NULL REFERENCES riders, offer_id uuid NOT NULL UNIQUE,
 assigned_at timestamptz NOT NULL DEFAULT clock_timestamp(), ended_at timestamptz, end_reason text,
 FOREIGN KEY(offer_id,order_id,rider_id) REFERENCES dispatch_offers(id,order_id,rider_id),
 CHECK(ended_at IS NULL OR ended_at>=assigned_at)
);
CREATE UNIQUE INDEX uq_active_assignment_per_order ON assignments(order_id) WHERE ended_at IS NULL;
CREATE INDEX active_rider ON assignments(rider_id) WHERE ended_at IS NULL;
CREATE TABLE dispatch_jobs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES orders,
 offer_id uuid, FOREIGN KEY(offer_id,order_id) REFERENCES dispatch_offers(id,order_id),
 job_type text NOT NULL CHECK(job_type IN ('DISPATCH_ORDER','EXPIRE_OFFER','RETRY_DISPATCH')),
 CHECK((job_type='EXPIRE_OFFER')=(offer_id IS NOT NULL)),
 status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','PROCESSING','COMPLETED','FAILED')),
 available_at timestamptz NOT NULL DEFAULT clock_timestamp(), attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
 lease_token uuid, lease_until timestamptz, deduplication_key text NOT NULL, last_error text,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), completed_at timestamptz,
 CHECK((status='PROCESSING')=(lease_token IS NOT NULL)),
 CHECK((status='PROCESSING')=(lease_until IS NOT NULL))
);
CREATE UNIQUE INDEX uq_active_dispatch_job_dedup ON dispatch_jobs(deduplication_key)
 WHERE status IN ('PENDING','PROCESSING');
CREATE INDEX jobs_due ON dispatch_jobs(available_at,id) WHERE status='PENDING';
CREATE INDEX jobs_lease ON dispatch_jobs(lease_until,id) WHERE status='PROCESSING';
CREATE INDEX jobs_order ON dispatch_jobs(order_id);
CREATE TABLE order_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders,
 event_type text NOT NULL, actor_id uuid REFERENCES users, reason_code text,
 metadata jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX timeline ON order_events(order_id,id);
CREATE TABLE support_audits (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL, customer_id uuid NOT NULL,
 FOREIGN KEY(order_id,customer_id) REFERENCES orders(id,customer_id),
 intent text NOT NULL, tools_called jsonb NOT NULL DEFAULT '[]', delay_reason text,
 response_mode text NOT NULL, grounding_passed boolean NOT NULL,
 latency_ms integer NOT NULL CHECK(latency_ms>=0), created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX audits_order ON support_audits(order_id,created_at);
