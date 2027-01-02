-- Workshop: checklists in sections, and checklists that go on every shop
-- session by themselves, starting with the End of Shop Checklist.
--
-- * A step can be in a section ("Machines"), and in a group within it
--   ("Laser"). Steps are still one ordered list; consecutive steps with the
--   same section and group are shown together.
-- * A template marked every_shop_session is added to each shop session (not
--   driver practice) without a lead doing it, owned by the shop boss. Leads
--   and admins choose which templates those are.
-- * The copy is made when the session is the one happening now or next, not
--   when it's scheduled, so editing the template changes every session after
--   that one.
--
-- Otherwise as in 20261117120000_workshop_checklists.sql.

ALTER TABLE public."WorkshopChecklistTemplate"
    ADD COLUMN IF NOT EXISTS "every_shop_session" boolean NOT NULL DEFAULT false;
ALTER TABLE public."WorkshopChecklistTemplateStep"
    ADD COLUMN IF NOT EXISTS "section" text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS "subsection" text NOT NULL DEFAULT '';
ALTER TABLE public."WorkshopChecklistStep"
    ADD COLUMN IF NOT EXISTS "section" text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS "subsection" text NOT NULL DEFAULT '';

-- Which every-shop-session templates a session has been given, so one a lead
-- takes off stays off.
CREATE TABLE IF NOT EXISTS public."WorkshopSessionAutoChecklist" (
    "session_id" uuid NOT NULL REFERENCES public."WorkshopSession"("id") ON DELETE CASCADE,
    "template_id" uuid NOT NULL REFERENCES public."WorkshopChecklistTemplate"("id") ON DELETE CASCADE,
    PRIMARY KEY ("session_id", "template_id")
);

-- ---------------------------------------------------------------------------
-- Writing templates
-- ---------------------------------------------------------------------------

-- Now takes each step's "section" and "subsection", and whether the template
-- goes on every shop session (null leaves that as it is).
DROP FUNCTION IF EXISTS public.workshop_save_checklist_template(uuid, text, text, jsonb);
CREATE OR REPLACE FUNCTION public.workshop_save_checklist_template("p_id" uuid, "p_name" text, "p_description" text, "p_steps" jsonb, "p_every_shop_session" boolean DEFAULT NULL)
    RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  saved_id uuid := p_id;
BEGIN
  IF public.workshop_role() NOT IN ('member', 'lead', 'admin') THEN
    RAISE EXCEPTION 'Workshop members write checklists' USING ERRCODE = '42501';
  END IF;
  IF btrim(COALESCE(p_name, '')) = '' THEN
    RAISE EXCEPTION 'Give the checklist a name';
  END IF;
  IF jsonb_typeof(p_steps) IS DISTINCT FROM 'array' OR jsonb_array_length(p_steps) = 0 THEN
    RAISE EXCEPTION 'A checklist needs at least one step';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_steps) s WHERE btrim(COALESCE(s->>'title', '')) = '') THEN
    RAISE EXCEPTION 'Every step needs a title';
  END IF;

  IF saved_id IS NULL THEN
    IF COALESCE(p_every_shop_session, false) AND public.workshop_role() NOT IN ('lead', 'admin') THEN
      RAISE EXCEPTION 'Only leads and admins put a checklist on every shop session' USING ERRCODE = '42501';
    END IF;
    INSERT INTO public."WorkshopChecklistTemplate" ("name", "description", "every_shop_session", "created_by", "updated_by")
      VALUES (btrim(p_name), COALESCE(p_description, ''), COALESCE(p_every_shop_session, false), auth.uid(), auth.uid())
      RETURNING "id" INTO saved_id;
  ELSE
    UPDATE public."WorkshopChecklistTemplate"
      SET "name" = btrim(p_name), "description" = COALESCE(p_description, ''),
          "every_shop_session" = COALESCE(p_every_shop_session, "every_shop_session"), "updated_at" = now(), "updated_by" = auth.uid()
      WHERE "id" = saved_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'No such checklist';
    END IF;
    DELETE FROM public."WorkshopChecklistTemplateStep" WHERE "template_id" = saved_id;
  END IF;

  INSERT INTO public."WorkshopChecklistTemplateStep" ("template_id", "section", "subsection", "title", "details", "sort_order")
    SELECT saved_id, btrim(COALESCE(s.value->>'section', '')), btrim(COALESCE(s.value->>'subsection', '')),
      btrim(s.value->>'title'), COALESCE(s.value->>'details', ''), s.ordinality
    FROM jsonb_array_elements(p_steps) WITH ORDINALITY AS s(value, ordinality);
  RETURN saved_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.enforce_workshop_checklist_template() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW."every_shop_session" IS DISTINCT FROM OLD."every_shop_session" AND public.workshop_role() NOT IN ('lead', 'admin') THEN
    RAISE EXCEPTION 'Only leads and admins change whether a checklist goes on every shop session' USING ERRCODE = '42501';
  END IF;
  NEW."id" := OLD."id";
  NEW."created_at" := OLD."created_at";
  NEW."created_by" := OLD."created_by";
  NEW."updated_at" := now();
  NEW."updated_by" := auth.uid();
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Adding checklists to sessions
-- ---------------------------------------------------------------------------

-- Copy a template onto a session. The functions below decide who may.
CREATE OR REPLACE FUNCTION public.workshop_copy_checklist("p_session_id" uuid, "p_template_id" uuid, "p_owner_id" uuid, "p_created_by" uuid)
    RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  checklist_id uuid;
BEGIN
  INSERT INTO public."WorkshopChecklist" ("template_id", "session_id", "name", "description", "owner_id", "sort_order", "created_by")
    SELECT t."id", p_session_id, t."name", t."description", p_owner_id,
      (SELECT COALESCE(max(c."sort_order"), 0) + 1 FROM public."WorkshopChecklist" c WHERE c."session_id" = p_session_id), p_created_by
    FROM public."WorkshopChecklistTemplate" t WHERE t."id" = p_template_id
    RETURNING "id" INTO checklist_id;
  INSERT INTO public."WorkshopChecklistStep" ("checklist_id", "section", "subsection", "title", "details", "sort_order", "assignee_id")
    SELECT checklist_id, s."section", s."subsection", s."title", s."details", s."sort_order", p_owner_id
    FROM public."WorkshopChecklistTemplateStep" s WHERE s."template_id" = p_template_id;
  RETURN checklist_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.workshop_add_checklist("p_session_id" uuid, "p_template_id" uuid, "p_owner_id" uuid)
    RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  template public."WorkshopChecklistTemplate";
  session_kind text;
BEGIN
  IF public.workshop_role() NOT IN ('lead', 'admin') THEN
    RAISE EXCEPTION 'Only leads and admins add checklists to sessions' USING ERRCODE = '42501';
  END IF;
  SELECT "kind" INTO session_kind FROM public."WorkshopSession" WHERE "id" = p_session_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No such session';
  END IF;
  SELECT * INTO template FROM public."WorkshopChecklistTemplate" WHERE "id" = p_template_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No such checklist';
  END IF;
  IF template."archived" THEN
    RAISE EXCEPTION 'That checklist is archived';
  END IF;
  IF template."every_shop_session" AND session_kind <> 'shop' THEN
    RAISE EXCEPTION 'That checklist is only for shop sessions';
  END IF;
  IF p_owner_id IS NULL THEN
    RAISE EXCEPTION 'Pick an owner for the checklist';
  END IF;
  IF NOT public.workshop_can_do_checklists(p_owner_id) THEN
    RAISE EXCEPTION 'The owner has to be a Workshop member';
  END IF;

  IF template."every_shop_session" THEN
    INSERT INTO public."WorkshopSessionAutoChecklist" ("session_id", "template_id") VALUES (p_session_id, p_template_id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN public.workshop_copy_checklist(p_session_id, p_template_id, p_owner_id, auth.uid());
END;
$$;

-- Put the every-shop-session checklists on a session, if it's the shop
-- session happening now or the next one (the one My tasks shows), or one that
-- ended in the last day (so a late one can still be closed up). Anyone with
-- access triggers it by looking at the session. Returns how many were added.
CREATE OR REPLACE FUNCTION public.workshop_add_auto_checklists("p_session_id" uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  this_session public."WorkshopSession";
  auto_template uuid;
  new_owner uuid;
  added integer := 0;
BEGIN
  IF NOT public.has_app_access('workshop') THEN
    RAISE EXCEPTION 'Workshop access is required' USING ERRCODE = '42501';
  END IF;

  -- Locked, so two people opening the session at once add them only once.
  SELECT * INTO this_session FROM public."WorkshopSession" WHERE "id" = p_session_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No such session';
  END IF;
  IF this_session."kind" <> 'shop' OR this_session."ends_at" < now() - interval '1 day' THEN
    RETURN 0;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public."WorkshopSession" s
    WHERE s."kind" = 'shop' AND s."ends_at" > now() AND s."starts_at" < this_session."starts_at"
  ) THEN
    RETURN 0;
  END IF;

  IF public.workshop_can_do_checklists(this_session."shop_boss") THEN
    new_owner := this_session."shop_boss";
  END IF;

  FOR auto_template IN
    SELECT t."id" FROM public."WorkshopChecklistTemplate" t WHERE t."every_shop_session" AND NOT t."archived" ORDER BY t."name"
  LOOP
    INSERT INTO public."WorkshopSessionAutoChecklist" VALUES (p_session_id, auto_template) ON CONFLICT DO NOTHING;
    -- Added before (a lead may have taken it off since), or by hand.
    CONTINUE WHEN NOT FOUND;
    CONTINUE WHEN EXISTS (SELECT 1 FROM public."WorkshopChecklist" c WHERE c."session_id" = p_session_id AND c."template_id" = auto_template);
    PERFORM public.workshop_copy_checklist(p_session_id, auto_template, new_owner, NULL);
    added := added + 1;
  END LOOP;
  RETURN added;
END;
$$;

-- When a session's shop boss changes, its every-shop-session checklists go
-- to the new one, unless a lead gave them to someone else. (Steps follow
-- through workshop_checklist_owner_changed.)
CREATE OR REPLACE FUNCTION public.workshop_session_boss_changed() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
  IF public.workshop_can_do_checklists(NEW."shop_boss") THEN
    UPDATE public."WorkshopChecklist" c SET "owner_id" = NEW."shop_boss"
      FROM public."WorkshopSessionAutoChecklist" a
      WHERE c."session_id" = NEW."id" AND a."session_id" = NEW."id" AND a."template_id" = c."template_id"
        AND c."signed_off_at" IS NULL AND (c."owner_id" IS NULL OR c."owner_id" = OLD."shop_boss");
  END IF;
  RETURN NULL;
END;
$$;

-- A session that turns into driver practice loses its every-shop-session
-- checklists, unless someone has started on them. They come back if it turns
-- into a shop session again.
CREATE OR REPLACE FUNCTION public.workshop_session_not_shop() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
  DELETE FROM public."WorkshopChecklist" c
    USING public."WorkshopSessionAutoChecklist" a
    WHERE c."session_id" = NEW."id" AND a."session_id" = NEW."id" AND a."template_id" = c."template_id"
      AND NOT EXISTS (SELECT 1 FROM public."WorkshopChecklistStep" s WHERE s."checklist_id" = c."id" AND s."completed_at" IS NOT NULL);
  DELETE FROM public."WorkshopSessionAutoChecklist" WHERE "session_id" = NEW."id";
  RETURN NULL;
END;
$$;

CREATE TRIGGER "workshop_session_boss_changed" AFTER UPDATE OF "shop_boss" ON public."WorkshopSession"
    FOR EACH ROW WHEN (NEW."shop_boss" IS DISTINCT FROM OLD."shop_boss")
    EXECUTE FUNCTION public.workshop_session_boss_changed();
CREATE TRIGGER "workshop_session_not_shop" AFTER UPDATE OF "kind" ON public."WorkshopSession"
    FOR EACH ROW WHEN (OLD."kind" = 'shop' AND NEW."kind" <> 'shop')
    EXECUTE FUNCTION public.workshop_session_not_shop();

-- As before, and a step's section doesn't change either.
CREATE OR REPLACE FUNCTION public.enforce_workshop_checklist_step() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  actor_id uuid := auth.uid();
  checklist public."WorkshopChecklist";
  actor_runs_it boolean;
BEGIN
  -- No auth context, or the owner-change trigger moving steps to a new owner.
  IF actor_id IS NULL OR pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;

  SELECT * INTO checklist FROM public."WorkshopChecklist" WHERE "id" = OLD."checklist_id";
  IF checklist."signed_off_at" IS NOT NULL THEN
    RAISE EXCEPTION 'Undo the checklist''s sign-off to change it';
  END IF;
  actor_runs_it := public.workshop_role() = 'admin' OR actor_id = checklist."owner_id";

  NEW."id" := OLD."id";
  NEW."checklist_id" := OLD."checklist_id";
  NEW."section" := OLD."section";
  NEW."subsection" := OLD."subsection";
  NEW."title" := OLD."title";
  NEW."details" := OLD."details";
  NEW."sort_order" := OLD."sort_order";

  IF NEW."assignee_id" IS DISTINCT FROM OLD."assignee_id" THEN
    IF NOT actor_runs_it THEN
      RAISE EXCEPTION 'Only the checklist''s owner or an admin assigns its steps';
    END IF;
    IF NEW."assignee_id" IS NULL OR NOT public.workshop_can_do_checklists(NEW."assignee_id") THEN
      RAISE EXCEPTION 'Steps go to Workshop members';
    END IF;
  END IF;

  IF (NEW."completed_at" IS NULL) <> (OLD."completed_at" IS NULL) THEN
    IF NOT (actor_runs_it OR actor_id = OLD."assignee_id") THEN
      RAISE EXCEPTION 'Only the step''s assignee, the checklist''s owner, or an admin ticks it off';
    END IF;
    IF NEW."completed_at" IS NOT NULL THEN
      NEW."completed_at" := now();
      NEW."completed_by" := actor_id;
    ELSE
      NEW."completed_by" := NULL;
    END IF;
  ELSE
    NEW."completed_at" := OLD."completed_at";
    NEW."completed_by" := OLD."completed_by";
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Access
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION public.workshop_save_checklist_template(uuid, text, text, jsonb, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.workshop_save_checklist_template(uuid, text, text, jsonb, boolean) FROM anon;
GRANT EXECUTE ON FUNCTION public.workshop_save_checklist_template(uuid, text, text, jsonb, boolean) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.workshop_add_auto_checklists(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.workshop_add_auto_checklists(uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.workshop_add_auto_checklists(uuid) TO authenticated, service_role;
-- Only for the functions above: it checks nothing itself.
REVOKE ALL ON FUNCTION public.workshop_copy_checklist(uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.workshop_session_boss_changed() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.workshop_session_not_shop() FROM PUBLIC;

-- Read and written only by the functions above.
ALTER TABLE public."WorkshopSessionAutoChecklist" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public."WorkshopSessionAutoChecklist" FROM anon, authenticated;
GRANT ALL ON public."WorkshopSessionAutoChecklist" TO service_role;

-- ---------------------------------------------------------------------------
-- The End of Shop Checklist
-- ---------------------------------------------------------------------------

DO $seed$
DECLARE
  shop_list constant uuid := '973e0d05-0f5b-4c0c-8e57-0973e0d05b09';
BEGIN
  INSERT INTO public."WorkshopChecklistTemplate" ("id", "name", "every_shop_session")
    VALUES (shop_list, 'End of Shop Checklist', true)
    ON CONFLICT ("id") DO NOTHING;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  INSERT INTO public."WorkshopChecklistTemplateStep" ("template_id", "sort_order", "section", "subsection", "title")
    SELECT shop_list, v.* FROM (VALUES
      (1, 'Machines', 'CNC Mill "Mill Port"', 'VFD OFF (look for yellow label)'),
      (2, 'Machines', 'CNC Mill "Mill Port"', 'CNC Controls OFF (look for yellow label)'),
      (3, 'Machines', 'CNC Mill "Mill Port"', 'Computer OFF'),
      (4, 'Machines', 'CNC Mill "Mill Port"', 'Cleaned (Area, Machine, and assorted tools put away)'),
      (5, 'Machines', 'WEBB Mill', 'Cleaned (Area, Machine, and assorted tools put away)'),
      (6, 'Machines', 'WEBB Mill', 'DRO OFF'),
      (7, 'Machines', 'WEBB Mill', 'Phase Converter OFF (look for yellow label)'),
      (8, 'Machines', 'Bridgeport Mill', 'Cleaned (Area, Machine, and assorted tools put away)'),
      (9, 'Machines', 'Bridgeport Mill', 'VFD OFF (look for yellow label)'),
      (10, 'Machines', 'Bridgeport Mill', 'DRO OFF'),
      (11, 'Machines', 'Leblond Regal Lathe', 'Cleaned (Area, Machine, and assorted tools put away)'),
      (12, 'Machines', 'Leblond Regal Lathe', 'Phase Converter OFF (labeled circuit breaker by rolling door above Mr Deburr)'),
      (13, 'Machines', 'Band Saw / Drill Press Area', 'Shavings Vacuumed Up'),
      (14, 'Machines', 'Band Saw / Drill Press Area', 'Fence put back on the table'),
      (15, 'Machines', 'Air Compressor', 'OFF (Air Compressor / Breaker off / Cord Unplugged and Rolled up)'),
      (16, 'Machines', 'Laser', 'Water Cooler OFF'),
      (17, 'Machines', 'Laser', 'Air Compressor OFF'),
      (18, 'Machines', 'Laser', 'Laser OFF'),
      (19, 'Machines', 'Laser', 'Vent OFF'),
      (20, 'Machines', 'Laser', 'Nothing in Laser'),
      (21, 'Machines', 'Laser', 'Nothing on top of Laser'),
      (22, 'Machines', 'Laser', 'Cut out tray empty'),
      (23, 'General Cleanup', '', 'Egress pathways clear'),
      (24, 'General Cleanup', '', 'Chairs stacked in shed and rolling chairs in the war room'),
      (25, 'General Cleanup', '', 'Benches cleared / cleaned and put back on marks'),
      (26, 'General Cleanup', '', 'Projects left out - appropriately marked'),
      (27, 'General Cleanup', '', 'Batteries Organized / All possible that can be charging are charging'),
      (28, 'General Cleanup', '', 'All tools put away in shop and around the Lathes / Mills / Routers'),
      (29, 'General Cleanup', '', 'Floor Swept (make sure to move tables around and sweep under them)'),
      (30, 'General Cleanup', '', 'Oily waste can emptied'),
      (31, 'General Cleanup', '', 'Totes closed and stored, all shelve spots are filled'),
      (32, 'General Cleanup', '', 'Flammables returned to Fire Cabinet & Door Shut and Nothing on Top (there are 3)'),
      (33, 'General Cleanup', '', 'Entry Counter Cleared (ready for food)'),
      (34, 'General Cleanup', '', 'Sink Empty, Clean, and wiped out'),
      (35, 'General Cleanup', '', 'Refrigerator cleaned out, food taken home, nothing in there except condiments'),
      (36, 'General Cleanup', '', 'Outside area trash picked up'),
      (37, 'General Cleanup', '', 'Cordless tools put back, all slots should be full'),
      (38, 'General Cleanup', '', 'TV remotes put back'),
      (39, 'General Cleanup', '', 'Brooms put up on metal rack'),
      (40, 'General Cleanup', '', 'All red bins put in tool box racks'),
      (41, 'General Cleanup', '', 'Thermostat switch OFF (do not adjust thermostat)'),
      (42, 'General Cleanup', '', 'Tools & Equipment Outside put away (i.e. chop saw)'),
      (43, 'General Cleanup', '', 'No flammable liquids or solids stored in sheds'),
      (44, 'General Cleanup', '', 'Unplug machine lights'),
      (45, 'War Room', '', 'Floor Clean'),
      (46, 'War Room', '', 'Heaters Unplugged'),
      (47, 'War Room', '', 'A/C OFF'),
      (48, 'War Room', '', 'Counter top cleared off'),
      (49, 'Shipping Container', '', 'Floor Clean'),
      (50, 'Shipping Container', '', 'Heater cord wound up neatly'),
      (51, 'Shipping Container', '', 'Tables cleared off'),
      (52, 'Shipping Container', '', 'A/C OFF'),
      (53, 'Lock Up', '', 'Vacuum Cleaners emptied (There are 2)'),
      (54, 'Lock Up', '', 'Outside garbage cans emptied (2) (after everything inside is emptied)'),
      (55, 'Lock Up', '', 'Rear Shed'),
      (56, 'Lock Up', '', 'Shipping Container'),
      (57, 'Lock Up', '', 'Front Shed'),
      (58, 'Lock Up', '', 'Door to War Room (and HASP)'),
      (59, 'Lock Up', '', 'Sliding Door Locked (Two HASPs)'),
      (60, 'Lock Up', '', 'Shop (on way out) (AND HASP)'),
      (61, 'Lock Up', '', 'Entry Gate (on way out) (Don''t lock over other locks)')
    ) AS v;
END;
$seed$;
