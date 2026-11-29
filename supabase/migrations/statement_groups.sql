-- Saved "Statement groups": a named selection of customer profiles that regularly share one account
-- statement (e.g. a client who orders through several companies).
--
-- A group only remembers WHICH profiles to include. It never merges them: each profile keeps its own
-- invoices, payments, opening balance and credit limit, and the statement reports each company
-- separately with a combined total. Nothing is grouped automatically (no matching on contact or phone).
--
-- Access is through server routes only (service_role); browser roles have no access.
-- Safe to re-run.

BEGIN;

CREATE TABLE IF NOT EXISTS public.statement_groups (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  created_by      uuid,
  created_by_name text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_statement_groups_name ON public.statement_groups (lower(btrim(name)));

CREATE TABLE IF NOT EXISTS public.statement_group_members (
  group_id    uuid NOT NULL REFERENCES public.statement_groups(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  added_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, customer_id)
);
CREATE INDEX IF NOT EXISTS idx_statement_group_members_customer ON public.statement_group_members(customer_id);

ALTER TABLE public.statement_groups        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.statement_group_members ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.statement_groups, public.statement_group_members FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.statement_groups, public.statement_group_members TO service_role;

-- Create (p_group_id NULL) or update a group and replace its members in ONE transaction.
CREATE OR REPLACE FUNCTION public.save_statement_group(
  p_group_id uuid, p_name text, p_customer_ids uuid[], p_by uuid, p_by_name text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_id    uuid;
  v_ids   uuid[];
  v_found integer;
BEGIN
  IF p_name IS NULL OR length(btrim(p_name)) < 2 THEN RAISE EXCEPTION 'NAME_REQUIRED'; END IF;

  SELECT array_agg(DISTINCT x) INTO v_ids FROM unnest(COALESCE(p_customer_ids, ARRAY[]::uuid[])) AS x;
  IF v_ids IS NULL OR array_length(v_ids, 1) < 1 THEN RAISE EXCEPTION 'MEMBERS_REQUIRED'; END IF;
  IF array_length(v_ids, 1) > 25 THEN RAISE EXCEPTION 'TOO_MANY_MEMBERS'; END IF;

  SELECT count(*) INTO v_found FROM public.customers WHERE id = ANY (v_ids);
  IF v_found <> array_length(v_ids, 1) THEN RAISE EXCEPTION 'CUSTOMER_NOT_FOUND'; END IF;

  IF p_group_id IS NULL THEN
    INSERT INTO public.statement_groups (name, created_by, created_by_name)
    VALUES (btrim(p_name), p_by, p_by_name) RETURNING id INTO v_id;
  ELSE
    UPDATE public.statement_groups SET name = btrim(p_name), updated_at = now()
     WHERE id = p_group_id RETURNING id INTO v_id;
    IF v_id IS NULL THEN RAISE EXCEPTION 'GROUP_NOT_FOUND'; END IF;
    DELETE FROM public.statement_group_members WHERE group_id = v_id;
  END IF;

  INSERT INTO public.statement_group_members (group_id, customer_id)
  SELECT v_id, unnest(v_ids);

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.save_statement_group(uuid, text, uuid[], uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_statement_group(uuid, text, uuid[], uuid, text) TO service_role;

COMMIT;
NOTIFY pgrst, 'reload schema';
