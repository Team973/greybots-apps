-- Workshop: a ticket moved to In progress goes on the plan for the shop
-- session happening now, or the next one if none is (driver practice doesn't
-- count). It goes at the end of that plan, as if a lead had added it, unless
-- it's already there. If there's no shop session ahead, nothing happens.
--
-- It's a trigger so it holds however the ticket is moved (the ticket page,
-- the board, the command line), and it runs as the database because members
-- can move tickets but only leads and admins add to plans. Opening a ticket
-- straight into In progress counts too. Moving it back out of In progress
-- leaves the plan as it is.
--
-- Needs WorkshopSession.kind (20261203120000_workshop_session_kind.sql).

CREATE OR REPLACE FUNCTION public.workshop_plan_in_progress_ticket() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  target_session uuid;
BEGIN
  IF NEW."status" <> 'in_progress' OR (TG_OP = 'UPDATE' AND OLD."status" = 'in_progress') THEN
    RETURN NULL;
  END IF;

  -- The same session My tasks shows: the shop session that hasn't ended yet
  -- and starts first.
  SELECT s."id" INTO target_session FROM public."WorkshopSession" s
    WHERE s."kind" = 'shop' AND s."ends_at" > now()
    ORDER BY s."starts_at" LIMIT 1;
  IF target_session IS NULL THEN
    RETURN NULL;
  END IF;

  INSERT INTO public."WorkshopSessionTicket" ("session_id", "ticket_id", "sort_order", "carried_over")
    SELECT target_session, NEW."id", COALESCE(max(st."sort_order"), 0) + 1, false
    FROM public."WorkshopSessionTicket" st WHERE st."session_id" = target_session
    ON CONFLICT ("session_id", "ticket_id") DO NOTHING;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.workshop_plan_in_progress_ticket() FROM PUBLIC;

DROP TRIGGER IF EXISTS "workshop_plan_in_progress_ticket" ON public."WorkshopTicket";
CREATE TRIGGER "workshop_plan_in_progress_ticket" AFTER INSERT OR UPDATE OF "status" ON public."WorkshopTicket"
    FOR EACH ROW EXECUTE FUNCTION public.workshop_plan_in_progress_ticket();
