-- Payment receipts: one real receipt (e.g. KES 500,000 cash picked up on 3 Dec, banked 4 Dec) applied across several orders.
--
-- Each order keeps its own order_payments row exactly as today (so ledger posting, credit, invoices and statements are unchanged).
-- A receipt only LINKS those rows: payment_receipts holds the lump-sum facts (date, reference, note); the total is always the sum
-- of the linked rows, never a typed figure, so it cannot disagree with what was applied.
--
--   record_payment_receipt   one atomic call, idempotent by request UUID; current invoice balances are checked while locked
--   group_payments_as_receipt  link payments that were already recorded separately (same date and same method, none reversed, none in a receipt)
--
-- receipt_id can only be set by those two functions (transaction-local flag) and never changes afterwards.
-- Apply before deploying the receipt API, staging first. Re-run this updated
-- file if the earlier receipt migration was already applied.

BEGIN;

CREATE TABLE IF NOT EXISTS public.payment_receipts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  received_on  date NOT NULL,
  reference    text NOT NULL CHECK (NULLIF(btrim(reference), '') IS NOT NULL),
  note         text,
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.payment_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payment_receipts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.payment_receipts TO service_role;

-- Existing receipts (including grouped historical payments) have no request
-- key. New records persist enough to return the exact first result on retry.
ALTER TABLE public.payment_receipts
  ADD COLUMN IF NOT EXISTS request_id uuid,
  ADD COLUMN IF NOT EXISTS request_payload jsonb,
  ADD COLUMN IF NOT EXISTS request_result jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_receipts_request_id ON public.payment_receipts(request_id);

ALTER TABLE public.order_payments ADD COLUMN IF NOT EXISTS receipt_id uuid REFERENCES public.payment_receipts(id);
CREATE INDEX IF NOT EXISTS idx_order_payments_receipt ON public.order_payments (receipt_id) WHERE receipt_id IS NOT NULL;

-- receipt_id: set only by the receipt functions, never edited or cleared.
CREATE OR REPLACE FUNCTION public.order_payments_receipt_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_open boolean := COALESCE(current_setting('app.receipt_link', true), '') = 'on';
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.receipt_id IS NOT NULL AND NOT v_open THEN RAISE EXCEPTION 'RECEIPT_LOCKED: receipts are created through the receipt workflow'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.receipt_id IS DISTINCT FROM OLD.receipt_id THEN
    IF OLD.receipt_id IS NOT NULL THEN RAISE EXCEPTION 'RECEIPT_LOCKED: a payment cannot be moved out of its receipt'; END IF;
    IF NOT v_open THEN RAISE EXCEPTION 'RECEIPT_LOCKED: receipts are created through the receipt workflow'; END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS order_payments_receipt_guard ON public.order_payments;
CREATE TRIGGER order_payments_receipt_guard BEFORE INSERT OR UPDATE ON public.order_payments
  FOR EACH ROW EXECUTE FUNCTION public.order_payments_receipt_guard();

-- ── Record one receipt across several orders ────────────────────────────────
-- p_allocations: [{ "order_id": uuid, "amount": number }, ...]  (explicit amounts, in the order the user chose)
-- Remove the old unprotected overload when the migration is reapplied.
DROP FUNCTION IF EXISTS public.record_payment_receipt(date,text,date,text,text,jsonb,uuid,text);
CREATE OR REPLACE FUNCTION public.record_payment_receipt(
  p_received_on date, p_method text, p_banked_date date, p_reference text, p_note text, p_allocations jsonb, p_actor uuid, p_role text,
  p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_receipt uuid; v_n integer; v_ids uuid[]; v_total numeric := 0; a jsonb; v_oid uuid; v_amt numeric; v_pid uuid; v_seen uuid[] := '{}';
  v_allocations jsonb := '[]'::jsonb; v_payload jsonb; v_result jsonb; v_previous payment_receipts%ROWTYPE;
  v_order orders%ROWTYPE; v_balance numeric;
  v_today date := (now() AT TIME ZONE 'Africa/Nairobi')::date;
BEGIN
  IF p_role IS NULL OR p_role NOT IN ('admin','head_of_sales','production_manager','sales') THEN RAISE EXCEPTION 'Not allowed'; END IF;
  IF p_request_id IS NULL OR p_actor IS NULL THEN RAISE EXCEPTION 'A receipt submission ID and actor are required'; END IF;
  IF p_received_on IS NULL THEN RAISE EXCEPTION 'The date received is required'; END IF;
  IF p_received_on > v_today THEN RAISE EXCEPTION 'The date received cannot be in the future'; END IF;
  IF NULLIF(btrim(COALESCE(p_reference, '')), '') IS NULL THEN RAISE EXCEPTION 'A reference is required'; END IF;
  IF p_method IS NULL OR p_method NOT IN ('cash','mpesa','bank','cheque') THEN RAISE EXCEPTION 'Choose how it was paid (cash, mpesa, bank or cheque)'; END IF;
  IF p_banked_date IS NOT NULL AND p_banked_date < p_received_on THEN RAISE EXCEPTION 'The banked date cannot be before the date received'; END IF;
  IF jsonb_typeof(p_allocations) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Allocations must be a list'; END IF;
  v_n := jsonb_array_length(p_allocations);
  IF v_n < 1 THEN RAISE EXCEPTION 'Apply the receipt to at least one order'; END IF;
  IF v_n > 30 THEN RAISE EXCEPTION 'A receipt can be applied to at most 30 orders'; END IF;

  -- Validate and normalize inputs before claiming the submission key.
  FOR a IN SELECT * FROM jsonb_array_elements(p_allocations) LOOP
    v_oid := NULLIF(a->>'order_id', '')::uuid;
    v_amt := NULLIF(a->>'amount', '')::numeric;
    IF v_oid IS NULL OR v_amt IS NULL OR v_amt <= 0 OR v_amt >= 10000000000 THEN RAISE EXCEPTION 'Every line needs an order and a positive amount in range'; END IF;
    IF scale(v_amt) > 2 THEN RAISE EXCEPTION 'Amounts have at most 2 decimals'; END IF;
    IF v_oid = ANY (v_seen) THEN RAISE EXCEPTION 'An order can appear only once in a receipt'; END IF;
    v_seen := v_seen || v_oid;
    v_allocations := v_allocations || jsonb_build_object('order_id', v_oid, 'amount', v_amt);
    v_total := v_total + v_amt;
  END LOOP;

  -- Array order is not part of the intent. Match retries across different
  -- line orderings and acquire invoice locks in one deterministic order.
  SELECT jsonb_agg(x ORDER BY x->>'order_id') INTO v_allocations FROM jsonb_array_elements(v_allocations) x;
  v_payload := jsonb_build_object('received_on', p_received_on, 'method', p_method, 'banked_date', p_banked_date,
    'reference', btrim(p_reference), 'note', NULLIF(btrim(p_note), ''), 'allocations', v_allocations);
  INSERT INTO payment_receipts (received_on, reference, note, created_by, request_id, request_payload)
  VALUES (p_received_on, btrim(p_reference), NULLIF(btrim(p_note), ''), p_actor, p_request_id, v_payload)
  ON CONFLICT (request_id) DO NOTHING RETURNING id INTO v_receipt;
  IF NOT FOUND THEN
    -- A concurrent retry waits for the first transaction at the UNIQUE
    -- index, then reads its original result (before checking today's balance).
    SELECT * INTO v_previous FROM payment_receipts WHERE request_id = p_request_id;
    IF v_previous.created_by IS DISTINCT FROM p_actor OR v_previous.request_payload IS DISTINCT FROM v_payload THEN
      RAISE EXCEPTION 'RECEIPT_REQUEST_CONFLICT: The submission ID already belongs to a different receipt request';
    END IF;
    IF v_previous.request_result IS NULL THEN RAISE EXCEPTION 'RECEIPT_REQUEST_CONFLICT: No saved result for this receipt request'; END IF;
    RETURN v_previous.request_result || jsonb_build_object('replayed', true);
  END IF;

  -- The header rolls back if any invoice is ineligible or short of balance.
  -- FOR UPDATE serializes competing receipt saves, and waits for an existing
  -- payment insert's order foreign-key lock before reading committed payments.
  FOR a IN SELECT * FROM jsonb_array_elements(v_allocations) LOOP
    v_oid := (a->>'order_id')::uuid;
    SELECT * INTO v_order FROM orders WHERE id = v_oid FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Order not found'; END IF;
    IF v_order.suspended_at IS NOT NULL THEN RAISE EXCEPTION 'ORDER_SUSPENDED: a suspended order cannot receive payments'; END IF;
    IF v_order.status IN ('Cancelled / Refunded', 'Cancelled/Refunded', 'Cancelled', 'Refunded')
      OR NULLIF(btrim(v_order.invoice_number), '') IS NULL
      OR COALESCE((COALESCE(v_order.invoice_issued_at, v_order.created_at) AT TIME ZONE 'Africa/Nairobi')::date > v_today, true) THEN
      RAISE EXCEPTION 'RECEIPT_INVOICE_UNAVAILABLE: An order is no longer an eligible invoice';
    END IF;
    SELECT COALESCE(v_order.total_value, 0) - COALESCE(sum(amount), 0) INTO v_balance
      FROM order_payments WHERE order_id = v_oid AND reversed_at IS NULL;
    IF NOT (v_balance < 'Infinity'::numeric AND (a->>'amount')::numeric <= v_balance) THEN
      RAISE EXCEPTION 'RECEIPT_BALANCE_CHANGED: The amount exceeds what is currently owed on invoice %', v_order.invoice_number;
    END IF;
  END LOOP;

  PERFORM set_config('app.receipt_link', 'on', true);
  v_ids := '{}';
  FOR a IN SELECT * FROM jsonb_array_elements(v_allocations) LOOP
    INSERT INTO order_payments (order_id, amount, description, payment_date, payment_method, banked_date, created_by, receipt_id)
    VALUES ((a->>'order_id')::uuid, (a->>'amount')::numeric, btrim(p_reference), p_received_on, p_method, p_banked_date, p_actor, v_receipt)
    RETURNING id INTO v_pid;
    v_ids := v_ids || v_pid;
  END LOOP;
  PERFORM set_config('app.receipt_link', '', true);

  v_result := jsonb_build_object('receipt_id', v_receipt, 'payment_ids', to_jsonb(v_ids), 'total', v_total, 'lines', v_n);
  UPDATE payment_receipts SET request_result = v_result WHERE id = v_receipt;
  RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- ── Group payments that were already recorded one by one ─────────────────────
CREATE OR REPLACE FUNCTION public.group_payments_as_receipt(p_payment_ids uuid[], p_reference text, p_note text, p_actor uuid, p_role text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_ids uuid[]; v_n integer; v_found integer; v_dates integer; v_methods integer; v_date date; v_receipt uuid; v_total numeric;
BEGIN
  IF p_role IS NULL OR p_role NOT IN ('admin','head_of_sales') THEN RAISE EXCEPTION 'Not allowed'; END IF;
  IF NULLIF(btrim(COALESCE(p_reference, '')), '') IS NULL THEN RAISE EXCEPTION 'A reference is required'; END IF;
  SELECT array_agg(DISTINCT x) INTO v_ids FROM unnest(p_payment_ids) x;
  v_n := COALESCE(array_length(v_ids, 1), 0);
  IF v_n < 2 THEN RAISE EXCEPTION 'Choose at least two payments to group'; END IF;
  IF v_n > 30 THEN RAISE EXCEPTION 'A receipt can group at most 30 payments'; END IF;

  PERFORM 1 FROM order_payments WHERE id = ANY (v_ids) ORDER BY id FOR UPDATE;
  SELECT count(*), count(DISTINCT payment_date), count(DISTINCT payment_method), min(payment_date), COALESCE(sum(amount), 0)
    INTO v_found, v_dates, v_methods, v_date, v_total FROM order_payments WHERE id = ANY (v_ids);
  IF v_found <> v_n THEN RAISE EXCEPTION 'Payment not found'; END IF;
  IF EXISTS (SELECT 1 FROM order_payments WHERE id = ANY (v_ids) AND reversed_at IS NOT NULL) THEN RAISE EXCEPTION 'A reversed payment cannot be grouped'; END IF;
  IF EXISTS (SELECT 1 FROM order_payments WHERE id = ANY (v_ids) AND receipt_id IS NOT NULL) THEN RAISE EXCEPTION 'One of these payments already belongs to a receipt'; END IF;
  IF v_dates <> 1 THEN RAISE EXCEPTION 'Payments in one receipt must have the same date received'; END IF;
  IF v_methods <> 1 OR EXISTS (SELECT 1 FROM order_payments WHERE id = ANY (v_ids) AND payment_method IS NULL) THEN
    RAISE EXCEPTION 'Payments in one receipt must share the same payment method (set the method on each first)';
  END IF;

  INSERT INTO payment_receipts (received_on, reference, note, created_by)
  VALUES (v_date, btrim(p_reference), NULLIF(btrim(COALESCE(p_note, '')), ''), p_actor) RETURNING id INTO v_receipt;
  PERFORM set_config('app.receipt_link', 'on', true);
  UPDATE order_payments SET receipt_id = v_receipt WHERE id = ANY (v_ids);
  PERFORM set_config('app.receipt_link', '', true);
  RETURN jsonb_build_object('receipt_id', v_receipt, 'payment_ids', to_jsonb(v_ids), 'total', v_total, 'lines', v_n);
END $$;

DO $$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND p.proname IN ('record_payment_receipt','group_payments_as_receipt')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.sig);
  END LOOP;
END $$;

COMMIT;
NOTIFY pgrst, 'reload schema';
