-- Workshop: WorkshopSession.kind, again, in a migration of its own.
--
-- The kind column (and the plan carry-over that skips driver practice) was
-- added to 20261119120000_workshop_key_dates_and_shop_boss.sql after that
-- migration had already been applied, so databases that ran the earlier
-- version never got it ("column WorkshopSession.kind does not exist").
-- Everything here is idempotent, so it's a no-op where it already ran.
--
-- * WorkshopSession.kind: what a session is, 'shop' (a shop session, as
--   every one so far) or 'driver_practice'. Only shop sessions count as shop
--   time, and plans carry over from one shop session to the next, skipping
--   driver practice.

-- ---------------------------------------------------------------------------
-- Session kinds
-- ---------------------------------------------------------------------------

ALTER TABLE public."WorkshopSession"
    ADD COLUMN IF NOT EXISTS "kind" text NOT NULL DEFAULT 'shop' CHECK ("kind" IN ('shop', 'driver_practice'));

-- A session's plan starts from the previous *shop* session's (driver
-- practice in between is skipped), and driver practice doesn't carry
-- anything over. Otherwise as in 20261019120000_workshop_app.sql.
CREATE OR REPLACE FUNCTION "public"."workshop_seed_session_plan"("p_session_id" uuid, "p_force" boolean DEFAULT false) RETURNS integer
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
DECLARE
  this_session public."WorkshopSession";
  previous_id uuid;
  next_order double precision;
  added integer := 0;
BEGIN
  IF NOT public.has_app_access('workshop') THEN
    RAISE EXCEPTION 'Workshop access is required' USING ERRCODE = '42501';
  END IF;
  IF p_force AND public.workshop_role() NOT IN ('lead', 'admin') THEN
    RAISE EXCEPTION 'Only leads and admins plan sessions' USING ERRCODE = '42501';
  END IF;

  -- Locked, so two people opening the session at once seed it only once.
  SELECT * INTO this_session FROM public."WorkshopSession" WHERE "id" = p_session_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No such session';
  END IF;
  IF this_session."plan_seeded" AND NOT p_force THEN
    RETURN 0;
  END IF;

  -- Only shop sessions carry plans over; driver practice starts empty.
  IF this_session."kind" <> 'shop' THEN
    UPDATE public."WorkshopSession" SET "plan_seeded" = true WHERE "id" = p_session_id;
    RETURN 0;
  END IF;

  SELECT s."id" INTO previous_id FROM public."WorkshopSession" s
    WHERE s."starts_at" < this_session."starts_at" AND s."kind" = 'shop'
    ORDER BY s."starts_at" DESC LIMIT 1;

  IF previous_id IS NOT NULL THEN
    -- A previous session nobody opened hasn't had its own plan carried over
    -- yet; do that first so unfinished tickets aren't lost along the way.
    IF NOT (SELECT "plan_seeded" FROM public."WorkshopSession" WHERE "id" = previous_id) THEN
      PERFORM public.workshop_seed_session_plan(previous_id, false);
    END IF;

    SELECT COALESCE(max(st."sort_order"), 0) INTO next_order FROM public."WorkshopSessionTicket" st WHERE st."session_id" = p_session_id;
    INSERT INTO public."WorkshopSessionTicket" ("session_id", "ticket_id", "sort_order", "carried_over", "added_by")
      SELECT p_session_id, pt."ticket_id", next_order + row_number() OVER (ORDER BY pt."sort_order"), true, NULL
      FROM public."WorkshopSessionTicket" pt
      JOIN public."WorkshopTicket" t ON t."id" = pt."ticket_id"
      WHERE pt."session_id" = previous_id AND t."status" <> 'closed'
      ON CONFLICT ("session_id", "ticket_id") DO NOTHING;
    GET DIAGNOSTICS added = ROW_COUNT;
  END IF;

  UPDATE public."WorkshopSession" SET "plan_seeded" = true WHERE "id" = p_session_id;
  RETURN added;
END;
$$;
