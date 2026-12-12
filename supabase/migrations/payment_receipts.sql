-- Payment receipts: one real receipt (e.g. KES 500,000 cash picked up on 3 Dec, banked 4 Dec) applied across several orders.
--
-- Each order keeps its own order_payments row exactly as today (so ledger posting, credit, invoices and statements are unchanged).
-- A receipt only LINKS those rows: payment_receipts holds the lump-sum facts (date, reference, note); the total is always the sum
-- of the linked rows, never a typed figure, so it cannot disagree with what was applied.
--
--   record_payment_receipt   one atomic call: receipt + one payment row per order (oldest-first is a UI convenience; amounts are explicit)
--   group_payments_as_receipt  link payments that were already recorded separately (same date and same method, none reversed, none in a receipt)
--
-- receipt_id can only be set by those two functions (transaction-local flag) and never changes afterwards.
-- Run once, staging first. Safe to re-run.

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
CREATE OR REPLACE FUNCTION public.record_payment_receipt(
  p_received_on date, p_method text, p_banked_date date, p_reference text, p_note text, p_allocations jsonb, p_actor uuid, p_role text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_receipt uuid; v_n integer; v_ids uuid[]; v_total numeric := 0; a jsonb; v_oid uuid; v_amt numeric; v_pid uuid; v_seen uuid[] := '{}';
BEGIN
  IF p_role IS NULL OR p_role NOT IN ('admin','head_of_sales','production_manager','sales') THEN RAISE EXCEPTION 'Not allowed'; END IF;
  IF p_received_on IS NULL THEN RAISE EXCEPTION 'The date received is required'; END IF;
  IF p_received_on > (now() AT TIME ZONE 'Africa/Nairobi')::date THEN RAISE EXCEPTION 'The date received cannot be in the future'; END IF;
  IF NULLIF(btrim(COALESCE(p_reference, '')), '') IS NULL THEN RAISE EXCEPTION 'A reference is required'; END IF;
  IF p_method IS NULL OR p_method NOT IN ('cash','mpesa','bank','cheque') THEN RAISE EXCEPTION 'Choose how it was paid (cash, mpesa, bank or cheque)'; END IF;
  IF p_banked_date IS NOT NULL AND p_banked_date < p_received_on THEN RAISE EXCEPTION 'The banked date cannot be before the date received'; END IF;
  IF jsonb_typeof(p_allocations) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Allocations must be a list'; END IF;
  v_n := jsonb_array_length(p_allocations);
  IF v_n < 1 THEN RAISE EXCEPTION 'Apply the receipt to at least one order'; END IF;
  IF v_n > 30 THEN RAISE EXCEPTION 'A receipt can be applied to at most 30 orders'; END IF;

  -- validate everything before writing anything
  FOR a IN SELECT * FROM jsonb_array_elements(p_allocations) LOOP
    v_oid := NULLIF(a->>'order_id', '')::uuid;
    v_amt := NULLIF(a->>'amount', '')::numeric;
    IF v_oid IS NULL OR v_amt IS NULL OR v_amt <= 0 THEN RAISE EXCEPTION 'Every line needs an order and a positive amount'; END IF;
    IF scale(v_amt) > 2 THEN RAISE EXCEPTION 'Amounts have at most 2 decimals'; END IF;
    IF v_oid = ANY (v_seen) THEN RAISE EXCEPTION 'An order can appear only once in a receipt'; END IF;
    v_seen := v_seen || v_oid;
    PERFORM 1 FROM orders WHERE id = v_oid FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Order not found'; END IF;
    IF EXISTS (SELECT 1 FROM orders WHERE id = v_oid AND suspended_at IS NOT NULL) THEN RAISE EXCEPTION 'ORDER_SUSPENDED: a suspended order cannot receive payments'; END IF;
    v_total := v_total + v_amt;
  END LOOP;

  INSERT INTO payment_receipts (received_on, reference, note, created_by)
  VALUES (p_received_on, btrim(p_reference), NULLIF(btrim(COALESCE(p_note, '')), ''), p_actor) RETURNING id INTO v_receipt;

  PERFORM set_config('app.receipt_link', 'on', true);
  v_ids := '{}';
  FOR a IN SELECT * FROM jsonb_array_elements(p_allocations) LOOP
    INSERT INTO order_payments (order_id, amount, description, payment_date, payment_method, banked_date, created_by, receipt_id)
    VALUES ((a->>'order_id')::uuid, (a->>'amount')::numeric, btrim(p_reference), p_received_on, p_method, p_banked_date, p_actor, v_receipt)
    RETURNING id INTO v_pid;
    v_ids := v_ids || v_pid;
  END LOOP;
  PERFORM set_config('app.receipt_link', '', true);

  RETURN jsonb_build_object('receipt_id', v_receipt, 'payment_ids', to_jsonb(v_ids), 'total', v_total, 'lines', v_n);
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
