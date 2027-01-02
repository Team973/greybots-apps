


SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;


COMMENT ON SCHEMA "public" IS 'standard public schema';



CREATE EXTENSION IF NOT EXISTS "pg_graphql" WITH SCHEMA "graphql";






CREATE EXTENSION IF NOT EXISTS "pg_stat_statements" WITH SCHEMA "extensions";






CREATE EXTENSION IF NOT EXISTS "pgcrypto" WITH SCHEMA "extensions";






CREATE EXTENSION IF NOT EXISTS "supabase_vault" WITH SCHEMA "vault";






CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA "extensions";





CREATE OR REPLACE FUNCTION "public"."check_app_role_change"("app" "text", "actor_role" "text", "old_role" "text", "new_role" "text") RETURNS "void"
    LANGUAGE "plpgsql" IMMUTABLE
    AS $$
DECLARE
  role_rank jsonb := '{"deactivated":-2,"pending":-1,"observer":0,"member":1,"lead":2,"admin":3}'::jsonb;
  actor_rank int := (role_rank ->> actor_role)::int;
  old_rank int := (role_rank ->> old_role)::int;
  new_rank int := (role_rank ->> new_role)::int;
BEGIN
  IF new_role IS NOT DISTINCT FROM old_role THEN
    RETURN;
  END IF;

  IF actor_rank IS NULL THEN
    RAISE EXCEPTION 'Only recognized roles may change roles';
  END IF;

  -- "deactivated" is set and cleared by deactivating or restoring the account,
  -- never as an ordinary role change.
  IF new_role = 'deactivated' OR old_role = 'deactivated' THEN
    RAISE EXCEPTION 'Deactivate or restore the account instead of changing its role';
  END IF;

  IF new_rank > old_rank THEN
    -- Promotion: the actor must outrank the target's current role, and cannot grant
    -- a role higher than their own.
    IF NOT (actor_rank > old_rank AND new_rank <= actor_rank) THEN
      RAISE EXCEPTION 'Not authorized to promote this user to % for %', new_role, app;
    END IF;
    -- Approving a pending account (giving it its first role) takes a lead or admin.
    IF old_role = 'pending' AND actor_rank < 2 THEN
      RAISE EXCEPTION 'Only % leads and admins may approve a pending user', app;
    END IF;
  ELSIF new_rank < old_rank THEN
    -- Relegation (demotion) is admin-only.
    IF actor_role IS DISTINCT FROM 'admin' THEN
      RAISE EXCEPTION 'Only % admins may relegate users', app;
    END IF;
  END IF;
END;
$$;


ALTER FUNCTION "public"."check_app_role_change"("app" "text", "actor_role" "text", "old_role" "text", "new_role" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."enforce_user_profile_update"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
DECLARE
  actor_id uuid := auth.uid();
  actor_role text;
  actor_preflight_role text;
  actor_workshop_role text;
  actor_diagnostics_role text;
  actor_is_admin boolean;
BEGIN
  -- No auth context (service_role / server-side jobs) bypasses the checks below.
  IF actor_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT "role", "preflight_role", "workshop_role", "diagnostics_role"
    INTO actor_role, actor_preflight_role, actor_workshop_role, actor_diagnostics_role
    FROM "public"."User" WHERE "user_id" = actor_id;
  -- An admin of any app can deactivate, restore, and rename people.
  actor_is_admin := actor_role = 'admin' OR actor_preflight_role = 'admin' OR actor_workshop_role = 'admin'
    OR actor_diagnostics_role = 'admin';

  -- The account a row belongs to, when it was created, and the roles saved at
  -- deactivation are never edited directly.
  NEW."user_id" := OLD."user_id";
  NEW."created_at" := OLD."created_at";

  -- Deactivating or restoring an account. Deactivating takes away the roles
  -- in every app (so every role check denies access) and remembers them;
  -- restoring puts them back.
  IF NEW."deactivated" IS DISTINCT FROM OLD."deactivated" THEN
    IF NOT COALESCE(actor_is_admin, false) THEN
      RAISE EXCEPTION 'Only admins may deactivate or restore users';
    END IF;
    IF NEW."deactivated" THEN
      IF OLD."user_id" = actor_id THEN
        RAISE EXCEPTION 'You cannot deactivate your own account';
      END IF;
      IF OLD."role" = 'admin' OR OLD."preflight_role" = 'admin' OR OLD."workshop_role" = 'admin' OR OLD."diagnostics_role" = 'admin' THEN
        RAISE EXCEPTION 'Admins cannot be deactivated';
      END IF;
      NEW."prior_role" := OLD."role";
      NEW."prior_preflight_role" := OLD."preflight_role";
      NEW."prior_workshop_role" := OLD."workshop_role";
      NEW."prior_diagnostics_role" := OLD."diagnostics_role";
      NEW."role" := 'deactivated';
      NEW."preflight_role" := 'deactivated';
      NEW."workshop_role" := 'deactivated';
      NEW."diagnostics_role" := 'deactivated';
    ELSE
      NEW."role" := COALESCE(OLD."prior_role", 'pending');
      NEW."preflight_role" := COALESCE(OLD."prior_preflight_role", 'pending');
      NEW."workshop_role" := COALESCE(OLD."prior_workshop_role", 'pending');
      NEW."diagnostics_role" := COALESCE(OLD."prior_diagnostics_role", 'pending');
      NEW."prior_role" := NULL;
      NEW."prior_preflight_role" := NULL;
      NEW."prior_workshop_role" := NULL;
      NEW."prior_diagnostics_role" := NULL;
    END IF;
    NEW."name" := OLD."name";
    RETURN NEW;
  END IF;

  NEW."prior_role" := OLD."prior_role";
  NEW."prior_preflight_role" := OLD."prior_preflight_role";
  NEW."prior_workshop_role" := OLD."prior_workshop_role";
  NEW."prior_diagnostics_role" := OLD."prior_diagnostics_role";

  -- Roles are per app: a person's role in each app is changed by someone with
  -- enough authority in that same app.
  PERFORM "public"."check_app_role_change"('scouting', actor_role, OLD."role", NEW."role");
  PERFORM "public"."check_app_role_change"('Preflight', actor_preflight_role, OLD."preflight_role", NEW."preflight_role");
  PERFORM "public"."check_app_role_change"('Workshop', actor_workshop_role, OLD."workshop_role", NEW."workshop_role");
  PERFORM "public"."check_app_role_change"('Diagnostics', actor_diagnostics_role, OLD."diagnostics_role", NEW."diagnostics_role");

  IF NEW."name" IS DISTINCT FROM OLD."name" AND actor_id IS DISTINCT FROM NEW."user_id" AND NOT COALESCE(actor_is_admin, false) THEN
    RAISE EXCEPTION 'Only admins may change another user''s name';
  END IF;

  RETURN NEW;
END;
$$;


CREATE OR REPLACE FUNCTION "public"."enforce_user_profile_insert"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    AS $$
BEGIN
  -- No auth context (service_role / server-side jobs) may create any row.
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  -- A new account always starts pending in every app, whatever the client
  -- sent: a lead or admin has to give it a role before it can see anything.
  NEW."role" := 'pending';
  NEW."preflight_role" := 'pending';
  NEW."workshop_role" := 'pending';
  NEW."diagnostics_role" := 'pending';
  NEW."deactivated" := false;
  NEW."prior_role" := NULL;
  NEW."prior_preflight_role" := NULL;
  NEW."prior_workshop_role" := NULL;
  NEW."prior_diagnostics_role" := NULL;
  RETURN NEW;
END;
$$;


ALTER FUNCTION "public"."enforce_user_profile_insert"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."has_app_access"("app" "text") RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
  -- Whether the signed-in account has been given a role in the app
  -- ('scouting', 'preflight', 'workshop' or 'diagnostics'), or in any app
  -- ('any'). Pending and deactivated accounts have none.
  SELECT EXISTS (
    SELECT 1 FROM "public"."User" u
    WHERE u."user_id" = auth.uid()
      AND NOT u."deactivated"
      AND (
        (app IN ('scouting', 'any') AND u."role" IN ('observer', 'member', 'lead', 'admin'))
        OR (app IN ('preflight', 'any') AND u."preflight_role" IN ('observer', 'member', 'lead', 'admin'))
        OR (app IN ('workshop', 'any') AND u."workshop_role" IN ('observer', 'member', 'lead', 'admin'))
        OR (app IN ('diagnostics', 'any') AND u."diagnostics_role" IN ('observer', 'member', 'lead', 'admin'))
      )
  );
$$;


ALTER FUNCTION "public"."has_app_access"("app" "text") OWNER TO "postgres";


ALTER FUNCTION "public"."enforce_user_profile_update"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."preflight_sync_row"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    AS $$
BEGIN
  -- Drop an incoming update that's older than the stored row.
  IF TG_OP = 'UPDATE' AND NEW.updated_at < OLD.updated_at THEN
    RETURN NULL;
  END IF;
  -- clock_timestamp(), not now(), so rows in one transaction still get
  -- distinct, increasing cursor values.
  NEW.synced_at := clock_timestamp();
  RETURN NEW;
END $$;


ALTER FUNCTION "public"."preflight_sync_row"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."preflight_wipe_event"("p_event_key" "text") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
DECLARE
  table_name text;
  removed bigint;
  counts jsonb := '{}'::jsonb;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "public"."User" u
    WHERE u."user_id" = auth.uid() AND NOT u."deactivated" AND u."preflight_role" = 'admin'
  ) THEN
    RAISE EXCEPTION 'Only Preflight admins can wipe an event''s data' USING ERRCODE = '42501';
  END IF;

  IF p_event_key IS NULL OR btrim(p_event_key) = '' THEN
    RAISE EXCEPTION 'An event key is required';
  END IF;

  FOREACH table_name IN ARRAY ARRAY[
    'PreflightScheduleItem',
    'PreflightTask',
    'PreflightRobotStatusLog',
    'PreflightChecklistCheck',
    'PreflightChecklistRun',
    'PreflightNote',
    'PreflightRepair'
  ] LOOP
    EXECUTE format('DELETE FROM "public".%I WHERE "event_key" = $1', table_name) USING p_event_key;
    GET DIAGNOSTICS removed = ROW_COUNT;
    counts := counts || jsonb_build_object(table_name, removed);
  END LOOP;

  RETURN counts;
END;
$$;


ALTER FUNCTION "public"."preflight_wipe_event"("p_event_key" "text") OWNER TO "postgres";

REVOKE ALL ON FUNCTION "public"."preflight_wipe_event"("p_event_key" "text") FROM PUBLIC;
REVOKE ALL ON FUNCTION "public"."preflight_wipe_event"("p_event_key" "text") FROM "anon";
GRANT EXECUTE ON FUNCTION "public"."preflight_wipe_event"("p_event_key" "text") TO "authenticated";
GRANT EXECUTE ON FUNCTION "public"."preflight_wipe_event"("p_event_key" "text") TO "service_role";


-- Moves one event's data from TBA's generic offseason placeholder teams
-- (frc9973) to the teams remap_teams maps them to (frc973B). See migration
-- 20261027120000_remap_event_teams.sql.
CREATE OR REPLACE FUNCTION "public"."remap_event_teams"("p_event_id" "text", "p_remap" "jsonb") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
DECLARE
  pair record;
  old_number text;
  new_number text;
  moved bigint;
  counts jsonb := '{}'::jsonb;
BEGIN
  IF jsonb_typeof(p_remap) IS DISTINCT FROM 'object' THEN
    RETURN counts;
  END IF;

  FOR pair IN SELECT key, value FROM jsonb_each_text(p_remap) LOOP
    -- TBA team keys ("frc9973", "frc973B") to team numbers.
    old_number := upper(regexp_replace(pair.key, '^frc', '', 'i'));
    new_number := upper(regexp_replace(pair.value, '^frc', '', 'i'));
    CONTINUE WHEN old_number !~ '^[1-9][0-9]{0,5}[A-Z]?$'
      OR new_number !~ '^[1-9][0-9]{0,5}[A-Z]?$'
      OR old_number = new_number;

    -- Team: the caller names the remapped team after this.
    IF EXISTS (SELECT 1 FROM "Team" WHERE "event_id" = p_event_id AND "team_number" = new_number) THEN
      DELETE FROM "Team" WHERE "event_id" = p_event_id AND "team_number" = old_number;
    ELSE
      UPDATE "Team" SET "team_number" = new_number, "key" = p_event_id || '_' || new_number
        WHERE "event_id" = p_event_id AND "team_number" = old_number;
    END IF;

    UPDATE "Match" SET
      "red1" = CASE WHEN "red1" = old_number THEN new_number ELSE "red1" END,
      "red2" = CASE WHEN "red2" = old_number THEN new_number ELSE "red2" END,
      "red3" = CASE WHEN "red3" = old_number THEN new_number ELSE "red3" END,
      "blue1" = CASE WHEN "blue1" = old_number THEN new_number ELSE "blue1" END,
      "blue2" = CASE WHEN "blue2" = old_number THEN new_number ELSE "blue2" END,
      "blue3" = CASE WHEN "blue3" = old_number THEN new_number ELSE "blue3" END
      WHERE "event_id" = p_event_id
        AND old_number IN ("red1", "red2", "red3", "blue1", "blue2", "blue3");

    UPDATE "MatchData" SET "prematch_team_number" = new_number
      WHERE "event" = p_event_id AND "prematch_team_number" = old_number;
    GET DIAGNOSTICS moved = ROW_COUNT;
    counts := counts || jsonb_build_object('MatchData', COALESCE((counts->>'MatchData')::bigint, 0) + moved);

    UPDATE "PitData" SET "pit_team_number" = new_number
      WHERE "event" = p_event_id AND "pit_team_number" = old_number;
    GET DIAGNOSTICS moved = ROW_COUNT;
    counts := counts || jsonb_build_object('PitData', COALESCE((counts->>'PitData')::bigint, 0) + moved);

    UPDATE "PreScoutData" SET "prescout_team_number" = new_number
      WHERE "event" = p_event_id AND "prescout_team_number" = old_number
        AND NOT EXISTS (SELECT 1 FROM "PreScoutData" d
                        WHERE d."event" = p_event_id AND d."prescout_team_number" = new_number);
    GET DIAGNOSTICS moved = ROW_COUNT;
    counts := counts || jsonb_build_object('PreScoutData', COALESCE((counts->>'PreScoutData')::bigint, 0) + moved);

    UPDATE "PreScoutComment" c SET "prescout_team_number" = new_number
      WHERE c."event" = p_event_id AND c."prescout_team_number" = old_number
        AND NOT EXISTS (SELECT 1 FROM "PreScoutComment" d
                        WHERE d."event" = p_event_id AND d."prescout_team_number" = new_number
                          AND d."scouted_by" IS NOT DISTINCT FROM c."scouted_by");
    GET DIAGNOSTICS moved = ROW_COUNT;
    counts := counts || jsonb_build_object('PreScoutComment', COALESCE((counts->>'PreScoutComment')::bigint, 0) + moved);

    -- Only one default auto path per team: keep the remapped team's.
    IF EXISTS (SELECT 1 FROM "AutoPath" WHERE "event" = p_event_id AND "team_number" = new_number AND "is_default") THEN
      UPDATE "AutoPath" SET "is_default" = false
        WHERE "event" = p_event_id AND "team_number" = old_number AND "is_default";
    END IF;
    UPDATE "AutoPath" SET "team_number" = new_number
      WHERE "event" = p_event_id AND "team_number" = old_number;
    GET DIAGNOSTICS moved = ROW_COUNT;
    counts := counts || jsonb_build_object('AutoPath', COALESCE((counts->>'AutoPath')::bigint, 0) + moved);

    IF EXISTS (SELECT 1 FROM "Watchlist" WHERE "event_id" = p_event_id AND "team_number" = new_number) THEN
      DELETE FROM "Watchlist" WHERE "event_id" = p_event_id AND "team_number" = old_number;
    ELSE
      UPDATE "Watchlist" SET "team_number" = new_number
        WHERE "event_id" = p_event_id AND "team_number" = old_number;
    END IF;

    -- Pick lists: the team keeps its place in the list (and so its divider
    -- section) and its tier.
    UPDATE "PickList" SET
      "team_numbers" = CASE WHEN new_number = ANY("team_numbers")
        THEN array_remove("team_numbers", old_number)
        ELSE array_replace("team_numbers", old_number, new_number) END,
      "picked_team_numbers" = CASE WHEN new_number = ANY("picked_team_numbers")
        THEN array_remove("picked_team_numbers", old_number)
        ELSE array_replace("picked_team_numbers", old_number, new_number) END,
      "team_tiers" = CASE
        WHEN "team_tiers" ? old_number AND NOT "team_tiers" ? new_number
          THEN ("team_tiers" - old_number) || jsonb_build_object(new_number, "team_tiers" -> old_number)
        WHEN "team_tiers" ? old_number THEN "team_tiers" - old_number
        ELSE "team_tiers" END
      WHERE "event_id" = p_event_id
        AND (old_number = ANY("team_numbers") OR old_number = ANY("picked_team_numbers")
             OR COALESCE("team_tiers" ? old_number, false));
    GET DIAGNOSTICS moved = ROW_COUNT;
    counts := counts || jsonb_build_object('PickList', COALESCE((counts->>'PickList')::bigint, 0) + moved);

    -- Playoff alliances are a list of lists of team numbers (numbers or
    -- strings), kept in order.
    UPDATE "Playoffs" SET "alliances" = remap_alliances("alliances", old_number, new_number)
      WHERE "event_id" = p_event_id AND "alliances" IS DISTINCT FROM remap_alliances("alliances", old_number, new_number);
    UPDATE "PlayoffsPrediction" SET "alliances" = remap_alliances("alliances", old_number, new_number)
      WHERE "event_id" = p_event_id AND "alliances" IS DISTINCT FROM remap_alliances("alliances", old_number, new_number);
  END LOOP;

  RETURN counts;
END;
$$;


-- remap_event_teams' helper: replaces old_number with new_number in a list of
-- alliances, each a list of team numbers.
CREATE OR REPLACE FUNCTION "public"."remap_alliances"("p_alliances" "jsonb", "old_number" "text", "new_number" "text") RETURNS "jsonb"
    LANGUAGE "sql" IMMUTABLE
    SET "search_path" TO 'public'
    AS $$
  SELECT CASE WHEN jsonb_typeof(p_alliances) = 'array' THEN
    COALESCE((
      SELECT jsonb_agg(
        CASE WHEN jsonb_typeof(alliance.value) = 'array' THEN
          COALESCE((
            SELECT jsonb_agg(
              CASE WHEN team.value #>> '{}' = old_number THEN to_jsonb(new_number) ELSE team.value END
              ORDER BY team.position)
            FROM jsonb_array_elements(alliance.value) WITH ORDINALITY AS team(value, position)
          ), '[]'::jsonb)
        ELSE alliance.value END
        ORDER BY alliance.position)
      FROM jsonb_array_elements(p_alliances) WITH ORDINALITY AS alliance(value, position)
    ), '[]'::jsonb)
  ELSE p_alliances END
$$;


ALTER FUNCTION "public"."remap_event_teams"("p_event_id" "text", "p_remap" "jsonb") OWNER TO "postgres";
ALTER FUNCTION "public"."remap_alliances"("p_alliances" "jsonb", "old_number" "text", "new_number" "text") OWNER TO "postgres";

REVOKE ALL ON FUNCTION "public"."remap_event_teams"("p_event_id" "text", "p_remap" "jsonb") FROM PUBLIC;
REVOKE ALL ON FUNCTION "public"."remap_event_teams"("p_event_id" "text", "p_remap" "jsonb") FROM "anon";
REVOKE ALL ON FUNCTION "public"."remap_event_teams"("p_event_id" "text", "p_remap" "jsonb") FROM "authenticated";
GRANT EXECUTE ON FUNCTION "public"."remap_event_teams"("p_event_id" "text", "p_remap" "jsonb") TO "service_role";


SET default_tablespace = '';

SET default_table_access_method = "heap";


CREATE TABLE IF NOT EXISTS "public"."Event" (
    "event_id" "text" NOT NULL,
    "name" "text" NOT NULL,
    "start_date" "date",
    "end_date" "date"
);


ALTER TABLE "public"."Event" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."MatchData" (
    "id" bigint NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "event" "text",
    "scouted_by" "uuid" DEFAULT "auth"."uid"() NOT NULL,
    "prematch_match_number" smallint NOT NULL,
    "prematch_team_number" "text" NOT NULL,
    "prematch_alliance" "text",
    "prematch_noshow" boolean DEFAULT false,
    "postmatch_cards" "text",
    "postmatch_died" boolean DEFAULT false NOT NULL,
    "postmatch_comments" "text",
    "key" "text",
    "source" "text",
    "postmatch_broke" boolean DEFAULT false NOT NULL,
    "postmatch_beached" boolean DEFAULT false NOT NULL,
    "auto_failed" boolean DEFAULT false NOT NULL,
    "postmatch_played_defense" boolean DEFAULT false NOT NULL,
    "postmatch_defense_impact" "text",
    "prematch_match_type" "text" DEFAULT 'qual'::"text" NOT NULL,
    CONSTRAINT "MatchData_match_type_check" CHECK (("prematch_match_type" = ANY (ARRAY['practice'::"text", 'qual'::"text", 'playoff'::"text"]))),
    CONSTRAINT "MatchData_defense_impact_check" CHECK (("postmatch_defense_impact" IS NULL) OR ("postmatch_defense_impact" = ANY (ARRAY['none'::"text", 'amazing'::"text", 'good'::"text", 'minimal'::"text", 'ineffective'::"text"])))
);


ALTER TABLE "public"."MatchData" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."MatchData2025" (
    "id" bigint NOT NULL,
    "prematch_team_number" "text",
    "auto_coral" smallint NOT NULL,
    "auto_leave" smallint,
    "teleop_coral" smallint,
    "teleop_net" smallint,
    "teleop_processor" smallint,
    "endgame_climb" smallint,
    "postmatch_defense" smallint,
    "postmatch_died" smallint,
    "prematch_match_number" smallint,
    "event" "text"
);


ALTER TABLE "public"."MatchData2025" OWNER TO "postgres";


COMMENT ON TABLE "public"."MatchData2025" IS 'Archived 2025-season match scouting data (2025cafr). Superseded by the 2026 MatchData schema.';


CREATE TABLE IF NOT EXISTS "public"."MatchDataUploaded2025" (
    "id" bigint NOT NULL,
    "prematch_team_number" "text",
    "auto_coral" smallint NOT NULL,
    "auto_leave" smallint,
    "teleop_coral" smallint,
    "teleop_net" smallint,
    "teleop_processor" smallint,
    "endgame_climb" smallint,
    "postmatch_defense" smallint,
    "postmatch_died" smallint,
    "prematch_match_number" smallint,
    "event" "text",
    "key" "text" NOT NULL,
    "source" "text"
);


ALTER TABLE "public"."MatchDataUploaded2025" OWNER TO "postgres";


COMMENT ON TABLE "public"."MatchDataUploaded2025" IS 'Archived 2025-season match scouting data (2025cafr). Superseded by the consolidated 2026 MatchData table.';


CREATE TABLE IF NOT EXISTS "public"."PitData" (
    "id" bigint NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "event" "text",
    "scouted_by" "uuid" DEFAULT "auth"."uid"() NOT NULL,
    "pit_team_number" "text" NOT NULL,
    "pit_drivetrain" "text",
    "pit_drive_motor_type" "text" NOT NULL,
    "pit_length" real NOT NULL,
    "pit_width" real NOT NULL,
    "pit_weight" real NOT NULL,
    "pit_archetype" "text" NOT NULL,
    "pit_language" "text" NOT NULL,
    "pit_num_batteries" smallint NOT NULL,
    "pit_num_chargers" smallint NOT NULL,
    "pit_traverse_bump" boolean DEFAULT false NOT NULL,
    "pit_traverse_trench" boolean DEFAULT false NOT NULL,
    "pit_outpost_fuel" boolean DEFAULT false NOT NULL,
    "pit_shoot_close" boolean DEFAULT false NOT NULL,
    "pit_shoot_tower" boolean DEFAULT false NOT NULL,
    "pit_shoot_corner" boolean DEFAULT false NOT NULL,
    "pit_shoot_trench" boolean DEFAULT false NOT NULL,
    "pit_climb" "text" NOT NULL,
    "pit_climb_auto" boolean DEFAULT false NOT NULL,
    "pit_auto_strategy" "text" DEFAULT ''::"text" NOT NULL,
    "pit_cycle_rate" real,
    "pit_defense" boolean DEFAULT false NOT NULL,
    "pit_driver_new" boolean DEFAULT false NOT NULL,
    "pit_system_check" "text" DEFAULT 'before_every_match'::"text" NOT NULL,
    "pit_vibe_check" smallint NOT NULL,
    "pit_comments" "text",
    CONSTRAINT "PitData_vibe_check_check" CHECK ((("pit_vibe_check" >= 1) AND ("pit_vibe_check" <= 5)))
);


ALTER TABLE "public"."PitData" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."PreScoutData" (
    "id" bigint NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "event" "text",
    "scouted_by" "uuid" DEFAULT "auth"."uid"() NOT NULL,
    "prescout_team_number" "text" NOT NULL,
    "prescout_epa" real,
    "prescout_archetype" "text",
    "prescout_scoring_tier" "text",
    "prescout_driving_tier" "text",
    "prescout_defense_tier" "text"
);


ALTER TABLE "public"."PreScoutData" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."PreScoutComment" (
    "id" bigint NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "event" "text",
    "scouted_by" "uuid" DEFAULT "auth"."uid"() NOT NULL,
    "prescout_team_number" "text" NOT NULL,
    "comment" "text" NOT NULL
);


ALTER TABLE "public"."PreScoutComment" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."AutoPath" (
    "id" bigint NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "event" "text" NOT NULL,
    "scouted_by" "uuid" DEFAULT "auth"."uid"() NOT NULL,
    "team_number" "text" NOT NULL,
    "name" "text" DEFAULT ''::"text" NOT NULL,
    "alliance" "text" NOT NULL,
    "side" "text" NOT NULL,
    "path" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "is_default" boolean DEFAULT false NOT NULL,
    CONSTRAINT "AutoPath_alliance_check" CHECK (("alliance" = ANY (ARRAY['red'::"text", 'blue'::"text"]))),
    CONSTRAINT "AutoPath_side_check" CHECK (("side" = ANY (ARRAY['left'::"text", 'right'::"text"])))
);


ALTER TABLE "public"."AutoPath" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."Match" (
    "key" "text" NOT NULL,
    "event_id" "text" NOT NULL,
    "comp_level" "text" NOT NULL,
    "set_number" smallint NOT NULL,
    "match_number" smallint NOT NULL,
    "red1" "text",
    "red2" "text",
    "red3" "text",
    "blue1" "text",
    "blue2" "text",
    "blue3" "text"
);


ALTER TABLE "public"."Match" OWNER TO "postgres";


ALTER TABLE "public"."MatchData" ALTER COLUMN "id" ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME "public"."MatchData_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);



ALTER TABLE "public"."MatchDataUploaded2025" ALTER COLUMN "id" ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME "public"."MatchDataUploaded2025_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);



ALTER TABLE "public"."MatchData2025" ALTER COLUMN "id" ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME "public"."MatchData2025_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);



ALTER TABLE "public"."PitData" ALTER COLUMN "id" ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME "public"."PitData_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);



ALTER TABLE "public"."PreScoutData" ALTER COLUMN "id" ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME "public"."PreScoutData_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);



ALTER TABLE "public"."PreScoutComment" ALTER COLUMN "id" ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME "public"."PreScoutComment_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);



ALTER TABLE "public"."AutoPath" ALTER COLUMN "id" ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME "public"."AutoPath_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


ALTER TABLE "public"."StrategyBoard" ALTER COLUMN "id" ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME "public"."StrategyBoard_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);



CREATE TABLE IF NOT EXISTS "public"."PickList" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid",
    "event_id" "text" NOT NULL,
    "type" "text" NOT NULL,
    "team_numbers" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    "team_tiers" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "picked_team_numbers" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "archetype" "text" DEFAULT 'scorer'::"text" NOT NULL,
    "dividers" "jsonb",
    CONSTRAINT "PickList_type_check" CHECK (("type" = ANY (ARRAY['personal'::"text", 'team'::"text"]))),
    CONSTRAINT "PickList_archetype_check" CHECK (("archetype" = ANY (ARRAY['scorer'::"text", 'defender'::"text"])))
);


ALTER TABLE "public"."PickList" OWNER TO "postgres";


COMMENT ON COLUMN "public"."PickList"."dividers" IS 'Team lists only: [{id, label, position}] dividers in the ranked order. NULL for tier-based lists.';


CREATE TABLE IF NOT EXISTS "public"."Watchlist" (
    "event_id" "text" NOT NULL,
    "team_number" "text" NOT NULL,
    "created_by" "uuid" DEFAULT "auth"."uid"(),
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."Watchlist" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."Playoffs" (
    "event_id" "text" NOT NULL,
    "alliances" "jsonb" DEFAULT '[[],[],[],[],[],[],[],[]]'::"jsonb" NOT NULL,
    "match_winners" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "updated_by" "uuid" DEFAULT "auth"."uid"(),
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."Playoffs" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."PlayoffsPrediction" (
    "event_id" "text" NOT NULL,
    "user_id" "uuid" DEFAULT "auth"."uid"() NOT NULL,
    "alliances" "jsonb" DEFAULT '[[],[],[],[],[],[],[],[]]'::"jsonb" NOT NULL,
    "match_winners" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."PlayoffsPrediction" OWNER TO "postgres";


ALTER TABLE ONLY "public"."PlayoffsPrediction"
    ADD CONSTRAINT "PlayoffsPrediction_pkey" PRIMARY KEY ("event_id", "user_id");


ALTER TABLE ONLY "public"."PlayoffsPrediction"
    ADD CONSTRAINT "PlayoffsPrediction_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "public"."Event"("event_id");


ALTER TABLE ONLY "public"."PlayoffsPrediction"
    ADD CONSTRAINT "PlayoffsPrediction_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."User"("user_id");


CREATE TABLE IF NOT EXISTS "public"."ScoutAssignment" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "event_id" "text" NOT NULL,
    "match_number" smallint NOT NULL,
    "scout_user_id" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "alliance" "text" NOT NULL,
    "slot_index" smallint NOT NULL,
    CONSTRAINT "ScoutAssignment_alliance_check" CHECK (("alliance" = ANY (ARRAY['red'::"text", 'blue'::"text"]))),
    CONSTRAINT "ScoutAssignment_slot_index_check" CHECK ((("slot_index" >= 1) AND ("slot_index" <= 3)))
);


ALTER TABLE "public"."ScoutAssignment" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."PreflightSetting" (
    "id" "uuid" NOT NULL,
    "key" "text" NOT NULL,
    "value" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "updated_at" timestamp with time zone NOT NULL,
    "deleted" boolean DEFAULT false NOT NULL,
    "synced_at" timestamp with time zone DEFAULT "clock_timestamp"() NOT NULL,
    "updated_by_name" "text"
);


ALTER TABLE "public"."PreflightSetting" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."PreflightScheduleItem" (
    "id" "uuid" NOT NULL,
    "event_key" "text" NOT NULL,
    "kind" "text" NOT NULL,
    "category" "text" NOT NULL,
    "title" "text" NOT NULL,
    "notes" "text",
    "start_at" timestamp with time zone NOT NULL,
    "end_at" timestamp with time zone NOT NULL,
    "match_key" "text",
    "match_info" "jsonb",
    "updated_at" timestamp with time zone NOT NULL,
    "deleted" boolean DEFAULT false NOT NULL,
    "synced_at" timestamp with time zone DEFAULT "clock_timestamp"() NOT NULL,
    "updated_by_name" "text",
    "phase" "text",
    CONSTRAINT "PreflightScheduleItem_kind_check" CHECK (("kind" = ANY (ARRAY['match'::"text", 'custom'::"text", 'milestone'::"text"]))),
    CONSTRAINT "PreflightScheduleItem_category_check" CHECK (("category" = ANY (ARRAY['event'::"text", 'match'::"text", 'pit'::"text", 'admin'::"text", 'practice'::"text", 'programming'::"text"]))),
    CONSTRAINT "PreflightScheduleItem_phase_check" CHECK ((("phase" IS NULL) OR ("phase" = ANY (ARRAY['prep'::"text", 'competition'::"text", 'elimination'::"text", 'closeout'::"text"]))))
);


ALTER TABLE "public"."PreflightScheduleItem" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."PreflightTask" (
    "id" "uuid" NOT NULL,
    "event_key" "text" NOT NULL,
    "title" "text" NOT NULL,
    "notes" "text",
    "sort_order" double precision DEFAULT 0 NOT NULL,
    "match_key" "text",
    "assignee" "text",
    "started_at" timestamp with time zone,
    "started_by_name" "text",
    "completed_at" timestamp with time zone,
    "completed_by_name" "text",
    "updated_at" timestamp with time zone NOT NULL,
    "deleted" boolean DEFAULT false NOT NULL,
    "synced_at" timestamp with time zone DEFAULT "clock_timestamp"() NOT NULL,
    "updated_by_name" "text"
);


ALTER TABLE "public"."PreflightTask" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."PreflightRobotStatusLog" (
    "id" "uuid" NOT NULL,
    "event_key" "text" NOT NULL,
    "status" "text" NOT NULL,
    "pending_label" "text",
    "note" "text",
    "set_at" timestamp with time zone NOT NULL,
    "set_by_name" "text",
    "updated_at" timestamp with time zone NOT NULL,
    "deleted" boolean DEFAULT false NOT NULL,
    "synced_at" timestamp with time zone DEFAULT "clock_timestamp"() NOT NULL,
    "updated_by_name" "text",
    "run_id" "uuid",
    "checklist_index" smallint,
    "match_key" "text",
    "checklist_id" "text",
    CONSTRAINT "PreflightRobotStatusLog_status_check" CHECK (("status" = ANY (ARRAY['inbound'::"text", 'pending'::"text", 'repair'::"text", 'ready'::"text", 'away'::"text", 'practice'::"text", 'break'::"text", 'day_ended'::"text"])))
);


ALTER TABLE "public"."PreflightRobotStatusLog" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."PreflightChecklistCheck" (
    "id" "uuid" NOT NULL,
    "event_key" "text" NOT NULL,
    "run_id" "uuid" NOT NULL,
    "checklist_id" "text" NOT NULL,
    "checklist_name" "text",
    "step_id" "text" NOT NULL,
    "step_title" "text",
    "completed_at" timestamp with time zone,
    "completed_by_name" "text",
    "updated_at" timestamp with time zone NOT NULL,
    "deleted" boolean DEFAULT false NOT NULL,
    "synced_at" timestamp with time zone DEFAULT "clock_timestamp"() NOT NULL,
    "updated_by_name" "text",
    "value" "text",
    "match_key" "text"
);


ALTER TABLE "public"."PreflightChecklistCheck" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."PreflightChecklistRun" (
    "id" "uuid" NOT NULL,
    "event_key" "text" NOT NULL,
    "checklist_id" "text" NOT NULL,
    "checklist_name" "text" NOT NULL,
    "snapshot" "jsonb" NOT NULL,
    "label" "text",
    "match_key" "text",
    "started_at" timestamp with time zone NOT NULL,
    "started_by_name" "text",
    "completed_at" timestamp with time zone,
    "completed_by_name" "text",
    "updated_at" timestamp with time zone NOT NULL,
    "deleted" boolean DEFAULT false NOT NULL,
    "synced_at" timestamp with time zone DEFAULT "clock_timestamp"() NOT NULL,
    "updated_by_name" "text"
);


ALTER TABLE "public"."PreflightChecklistRun" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."PreflightNote" (
    "id" "uuid" NOT NULL,
    "event_key" "text" NOT NULL,
    "title" "text" DEFAULT ''::"text" NOT NULL,
    "body" "text" DEFAULT ''::"text" NOT NULL,
    "sort_order" double precision DEFAULT 0 NOT NULL,
    "match_key" "text",
    "robot" "text",
    "subsystem" "text",
    "noted_at" timestamp with time zone NOT NULL,
    "created_by_name" "text",
    "updated_at" timestamp with time zone NOT NULL,
    "deleted" boolean DEFAULT false NOT NULL,
    "synced_at" timestamp with time zone DEFAULT "clock_timestamp"() NOT NULL,
    "updated_by_name" "text"
);


ALTER TABLE "public"."PreflightNote" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."PreflightRepair" (
    "id" "uuid" NOT NULL,
    "event_key" "text" NOT NULL,
    "title" "text" NOT NULL,
    "details" "text",
    "subsystem" "text",
    "component" "text",
    "robot" "text",
    "status" "text" DEFAULT 'open'::"text" NOT NULL,
    "assignee" "text",
    "match_key" "text",
    "task_id" "uuid",
    "run_id" "uuid",
    "source" "text" DEFAULT 'standalone'::"text" NOT NULL,
    "reported_at" timestamp with time zone NOT NULL,
    "reported_by_name" "text",
    "started_at" timestamp with time zone,
    "started_by_name" "text",
    "finished_at" timestamp with time zone,
    "finished_by_name" "text",
    "updated_at" timestamp with time zone NOT NULL,
    "deleted" boolean DEFAULT false NOT NULL,
    "synced_at" timestamp with time zone DEFAULT "clock_timestamp"() NOT NULL,
    "updated_by_name" "text",
    CONSTRAINT "PreflightRepair_status_check" CHECK (("status" = ANY (ARRAY['open'::"text", 'in_progress'::"text", 'done'::"text"]))),
    CONSTRAINT "PreflightRepair_source_check" CHECK (("source" = ANY (ARRAY['standalone'::"text", 'task'::"text", 'checklist'::"text"])))
);


ALTER TABLE "public"."PreflightRepair" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."PreflightBattery" (
    "id" "uuid" NOT NULL,
    "number" integer NOT NULL,
    "label" "text",
    "purchase_date" "date",
    "status" "text" DEFAULT 'active'::"text" NOT NULL,
    "notes" "text",
    "updated_at" timestamp with time zone NOT NULL,
    "deleted" boolean DEFAULT false NOT NULL,
    "synced_at" timestamp with time zone DEFAULT "clock_timestamp"() NOT NULL,
    "updated_by_name" "text",
    "set_name" "text",
    CONSTRAINT "PreflightBattery_status_check" CHECK (("status" = ANY (ARRAY['active'::"text", 'suspect'::"text", 'retired'::"text"])))
);


ALTER TABLE "public"."PreflightBattery" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."PreflightBatteryMeasurement" (
    "id" "uuid" NOT NULL,
    "battery_id" "uuid" NOT NULL,
    "measured_at" timestamp with time zone NOT NULL,
    "resting_voltage" numeric,
    "internal_resistance_mohm" numeric,
    "state_of_charge" numeric,
    "capacity_wh" numeric,
    "observations" "text",
    "source" "text" DEFAULT 'manual'::"text" NOT NULL,
    "measured_by_name" "text",
    "updated_at" timestamp with time zone NOT NULL,
    "deleted" boolean DEFAULT false NOT NULL,
    "synced_at" timestamp with time zone DEFAULT "clock_timestamp"() NOT NULL,
    "updated_by_name" "text"
);


ALTER TABLE "public"."PreflightBatteryMeasurement" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."PreflightBatteryUse" (
    "id" "uuid" NOT NULL,
    "battery_id" "uuid" NOT NULL,
    "event_key" "text",
    "kind" "text" DEFAULT 'match'::"text" NOT NULL,
    "match_key" "text",
    "label" "text",
    "run_id" "uuid",
    "installed_at" timestamp with time zone NOT NULL,
    "installed_by_name" "text",
    "removed_at" timestamp with time zone,
    "removed_by_name" "text",
    "updated_at" timestamp with time zone NOT NULL,
    "deleted" boolean DEFAULT false NOT NULL,
    "synced_at" timestamp with time zone DEFAULT "clock_timestamp"() NOT NULL,
    "updated_by_name" "text",
    "wh_discharged" numeric,
    CONSTRAINT "PreflightBatteryUse_kind_check" CHECK (("kind" = ANY (ARRAY['match'::"text", 'test'::"text", 'other'::"text"])))
);


ALTER TABLE "public"."PreflightBatteryUse" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."PreflightTimer" (
    "id" "uuid" NOT NULL,
    "key" "text" NOT NULL,
    "set_digits" "text" DEFAULT '0500'::"text" NOT NULL,
    "ends_at" timestamp with time zone,
    "paused_ms" integer,
    "updated_at" timestamp with time zone NOT NULL,
    "deleted" boolean DEFAULT false NOT NULL,
    "synced_at" timestamp with time zone DEFAULT "clock_timestamp"() NOT NULL,
    "updated_by_name" "text",
    CONSTRAINT "PreflightTimer_set_digits_check" CHECK (("set_digits" ~ '^[0-9]{4}$'::"text"))
);


ALTER TABLE "public"."PreflightTimer" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."StrategyBoard" (
    "id" bigint NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "event" "text" NOT NULL,
    "match_number" smallint NOT NULL,
    "scouted_by" "uuid" DEFAULT "auth"."uid"() NOT NULL,
    "board" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "auto_selections" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL
);


ALTER TABLE "public"."StrategyBoard" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."RobotPhoto" (
    "team_number" "text" NOT NULL,
    "photo_url" "text"
);


ALTER TABLE "public"."RobotPhoto" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."Team" (
    "key" "text" NOT NULL,
    "event_id" "text" NOT NULL,
    "team_number" "text",
    "name" "text",
    "custom" boolean DEFAULT false NOT NULL
);


ALTER TABLE "public"."Team" OWNER TO "postgres";


COMMENT ON COLUMN "public"."Team"."custom" IS 'Added by hand rather than from TBA: kept when the event''s team list is refreshed.';


CREATE TABLE IF NOT EXISTS "public"."User" (
    "user_id" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "role" "text" DEFAULT 'pending'::"text" NOT NULL,
    "name" "text",
    "preflight_role" "text" DEFAULT 'pending'::"text" NOT NULL,
    "deactivated" boolean DEFAULT false NOT NULL,
    "prior_role" "text",
    "prior_preflight_role" "text",
    "workshop_role" "text" DEFAULT 'pending'::"text" NOT NULL,
    "prior_workshop_role" "text",
    "diagnostics_role" "text" DEFAULT 'pending'::"text" NOT NULL,
    "prior_diagnostics_role" "text",
    CONSTRAINT "User_deactivated_check" CHECK ((("deactivated" AND ("role" = 'deactivated'::"text") AND ("preflight_role" = 'deactivated'::"text") AND ("workshop_role" = 'deactivated'::"text") AND ("diagnostics_role" = 'deactivated'::"text")) OR ((NOT "deactivated") AND ("role" <> 'deactivated'::"text") AND ("preflight_role" <> 'deactivated'::"text") AND ("workshop_role" <> 'deactivated'::"text") AND ("diagnostics_role" <> 'deactivated'::"text")))),
    CONSTRAINT "User_role_check" CHECK (("role" = ANY (ARRAY['admin'::"text", 'lead'::"text", 'member'::"text", 'observer'::"text", 'pending'::"text", 'deactivated'::"text"]))),
    CONSTRAINT "User_preflight_role_check" CHECK (("preflight_role" = ANY (ARRAY['admin'::"text", 'lead'::"text", 'member'::"text", 'observer'::"text", 'pending'::"text", 'deactivated'::"text"]))),
    CONSTRAINT "User_workshop_role_check" CHECK (("workshop_role" = ANY (ARRAY['admin'::"text", 'lead'::"text", 'member'::"text", 'observer'::"text", 'pending'::"text", 'deactivated'::"text"]))),
    CONSTRAINT "User_diagnostics_role_check" CHECK (("diagnostics_role" = ANY (ARRAY['admin'::"text", 'lead'::"text", 'member'::"text", 'observer'::"text", 'pending'::"text", 'deactivated'::"text"])))
);


ALTER TABLE "public"."User" OWNER TO "postgres";


CREATE OR REPLACE TRIGGER "enforce_user_profile_insert" BEFORE INSERT ON "public"."User" FOR EACH ROW EXECUTE FUNCTION "public"."enforce_user_profile_insert"();



CREATE OR REPLACE TRIGGER "enforce_user_profile_update" BEFORE UPDATE ON "public"."User" FOR EACH ROW EXECUTE FUNCTION "public"."enforce_user_profile_update"();



CREATE OR REPLACE TRIGGER "preflight_sync_row" BEFORE INSERT OR UPDATE ON "public"."PreflightSetting" FOR EACH ROW EXECUTE FUNCTION "public"."preflight_sync_row"();



CREATE OR REPLACE TRIGGER "preflight_sync_row" BEFORE INSERT OR UPDATE ON "public"."PreflightScheduleItem" FOR EACH ROW EXECUTE FUNCTION "public"."preflight_sync_row"();



CREATE OR REPLACE TRIGGER "preflight_sync_row" BEFORE INSERT OR UPDATE ON "public"."PreflightTask" FOR EACH ROW EXECUTE FUNCTION "public"."preflight_sync_row"();



CREATE OR REPLACE TRIGGER "preflight_sync_row" BEFORE INSERT OR UPDATE ON "public"."PreflightRobotStatusLog" FOR EACH ROW EXECUTE FUNCTION "public"."preflight_sync_row"();



CREATE OR REPLACE TRIGGER "preflight_sync_row" BEFORE INSERT OR UPDATE ON "public"."PreflightChecklistCheck" FOR EACH ROW EXECUTE FUNCTION "public"."preflight_sync_row"();



CREATE OR REPLACE TRIGGER "preflight_sync_row" BEFORE INSERT OR UPDATE ON "public"."PreflightChecklistRun" FOR EACH ROW EXECUTE FUNCTION "public"."preflight_sync_row"();



CREATE OR REPLACE TRIGGER "preflight_sync_row" BEFORE INSERT OR UPDATE ON "public"."PreflightNote" FOR EACH ROW EXECUTE FUNCTION "public"."preflight_sync_row"();



CREATE OR REPLACE TRIGGER "preflight_sync_row" BEFORE INSERT OR UPDATE ON "public"."PreflightRepair" FOR EACH ROW EXECUTE FUNCTION "public"."preflight_sync_row"();



CREATE OR REPLACE TRIGGER "preflight_sync_row" BEFORE INSERT OR UPDATE ON "public"."PreflightBattery" FOR EACH ROW EXECUTE FUNCTION "public"."preflight_sync_row"();



CREATE OR REPLACE TRIGGER "preflight_sync_row" BEFORE INSERT OR UPDATE ON "public"."PreflightBatteryMeasurement" FOR EACH ROW EXECUTE FUNCTION "public"."preflight_sync_row"();



CREATE OR REPLACE TRIGGER "preflight_sync_row" BEFORE INSERT OR UPDATE ON "public"."PreflightBatteryUse" FOR EACH ROW EXECUTE FUNCTION "public"."preflight_sync_row"();



CREATE OR REPLACE TRIGGER "preflight_sync_row" BEFORE INSERT OR UPDATE ON "public"."PreflightTimer" FOR EACH ROW EXECUTE FUNCTION "public"."preflight_sync_row"();


ALTER TABLE ONLY "public"."Event"
    ADD CONSTRAINT "Event_pkey" PRIMARY KEY ("event_id");



ALTER TABLE ONLY "public"."MatchData"
    ADD CONSTRAINT "MatchData_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."MatchData"
    ADD CONSTRAINT "MatchData_key_key" UNIQUE ("key");



ALTER TABLE ONLY "public"."MatchDataUploaded2025"
    ADD CONSTRAINT "MatchDataUploaded2025_pkey" PRIMARY KEY ("key");



ALTER TABLE ONLY "public"."MatchData2025"
    ADD CONSTRAINT "MatchData2025_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."PitData"
    ADD CONSTRAINT "PitData_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."PreScoutData"
    ADD CONSTRAINT "PreScoutData_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."PreScoutComment"
    ADD CONSTRAINT "PreScoutComment_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."AutoPath"
    ADD CONSTRAINT "AutoPath_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."StrategyBoard"
    ADD CONSTRAINT "StrategyBoard_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."Match"
    ADD CONSTRAINT "Match_pkey" PRIMARY KEY ("key");



ALTER TABLE ONLY "public"."PickList"
    ADD CONSTRAINT "PickList_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."Watchlist"
    ADD CONSTRAINT "Watchlist_pkey" PRIMARY KEY ("event_id", "team_number");



ALTER TABLE ONLY "public"."Playoffs"
    ADD CONSTRAINT "Playoffs_pkey" PRIMARY KEY ("event_id");



ALTER TABLE ONLY "public"."ScoutAssignment"
    ADD CONSTRAINT "ScoutAssignment_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."PreflightSetting"
    ADD CONSTRAINT "PreflightSetting_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."PreflightSetting"
    ADD CONSTRAINT "PreflightSetting_key_key" UNIQUE ("key");



ALTER TABLE ONLY "public"."PreflightScheduleItem"
    ADD CONSTRAINT "PreflightScheduleItem_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."PreflightTask"
    ADD CONSTRAINT "PreflightTask_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."PreflightRobotStatusLog"
    ADD CONSTRAINT "PreflightRobotStatusLog_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."PreflightChecklistCheck"
    ADD CONSTRAINT "PreflightChecklistCheck_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."PreflightChecklistRun"
    ADD CONSTRAINT "PreflightChecklistRun_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."PreflightNote"
    ADD CONSTRAINT "PreflightNote_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."PreflightRepair"
    ADD CONSTRAINT "PreflightRepair_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."PreflightBattery"
    ADD CONSTRAINT "PreflightBattery_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."PreflightBatteryMeasurement"
    ADD CONSTRAINT "PreflightBatteryMeasurement_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."PreflightBatteryUse"
    ADD CONSTRAINT "PreflightBatteryUse_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."PreflightTimer"
    ADD CONSTRAINT "PreflightTimer_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."RobotPhoto"
    ADD CONSTRAINT "RobotPhoto_pkey" PRIMARY KEY ("team_number");



ALTER TABLE ONLY "public"."RobotPhoto"
    ADD CONSTRAINT "RobotPhoto_team_number_key" UNIQUE ("team_number");



ALTER TABLE ONLY "public"."Team"
    ADD CONSTRAINT "Team_pkey" PRIMARY KEY ("key");



ALTER TABLE ONLY "public"."User"
    ADD CONSTRAINT "User_pkey" PRIMARY KEY ("user_id");



CREATE UNIQUE INDEX "autopath_default_unique" ON "public"."AutoPath" USING "btree" ("team_number", "event") WHERE ("is_default" = true);



CREATE UNIQUE INDEX "prescout_data_team_unique" ON "public"."PreScoutData" USING "btree" ("event", "prescout_team_number");



CREATE UNIQUE INDEX "prescout_comment_scout_unique" ON "public"."PreScoutComment" USING "btree" ("event", "prescout_team_number", "scouted_by");



CREATE UNIQUE INDEX "strategyboard_match_unique" ON "public"."StrategyBoard" USING "btree" ("event", "match_number");



CREATE UNIQUE INDEX "picklist_personal_unique" ON "public"."PickList" USING "btree" ("user_id", "event_id", "type", "archetype") WHERE ("type" = 'personal'::"text");



CREATE UNIQUE INDEX "picklist_team_unique" ON "public"."PickList" USING "btree" ("event_id", "type", "archetype") WHERE ("type" = 'team'::"text");



CREATE UNIQUE INDEX "scoutassignment_slot_unique" ON "public"."ScoutAssignment" USING "btree" ("event_id", "match_number", "alliance", "slot_index");



CREATE INDEX "preflight_setting_synced_at_idx" ON "public"."PreflightSetting" USING "btree" ("synced_at");



CREATE INDEX "preflight_schedule_item_synced_at_idx" ON "public"."PreflightScheduleItem" USING "btree" ("synced_at");



CREATE INDEX "preflight_task_synced_at_idx" ON "public"."PreflightTask" USING "btree" ("synced_at");



CREATE INDEX "preflight_robot_status_log_synced_at_idx" ON "public"."PreflightRobotStatusLog" USING "btree" ("synced_at");



CREATE INDEX "preflight_checklist_check_synced_at_idx" ON "public"."PreflightChecklistCheck" USING "btree" ("synced_at");



CREATE INDEX "preflight_checklist_run_synced_at_idx" ON "public"."PreflightChecklistRun" USING "btree" ("synced_at");



CREATE INDEX "preflight_note_synced_at_idx" ON "public"."PreflightNote" USING "btree" ("synced_at");



CREATE INDEX "preflight_repair_synced_at_idx" ON "public"."PreflightRepair" USING "btree" ("synced_at");



CREATE INDEX "preflight_battery_synced_at_idx" ON "public"."PreflightBattery" USING "btree" ("synced_at");



CREATE INDEX "preflight_battery_measurement_synced_at_idx" ON "public"."PreflightBatteryMeasurement" USING "btree" ("synced_at");



CREATE INDEX "preflight_battery_use_synced_at_idx" ON "public"."PreflightBatteryUse" USING "btree" ("synced_at");



CREATE INDEX "preflight_timer_synced_at_idx" ON "public"."PreflightTimer" USING "btree" ("synced_at");



ALTER TABLE ONLY "public"."PickList"
    ADD CONSTRAINT "PickList_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id");



ALTER TABLE ONLY "public"."User"
    ADD CONSTRAINT "User_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id");



ALTER TABLE ONLY "public"."MatchData"
    ADD CONSTRAINT "MatchData_scouted_by_fkey" FOREIGN KEY ("scouted_by") REFERENCES "public"."User"("user_id");



ALTER TABLE ONLY "public"."PitData"
    ADD CONSTRAINT "PitData_scouted_by_fkey" FOREIGN KEY ("scouted_by") REFERENCES "public"."User"("user_id");



ALTER TABLE ONLY "public"."PreScoutData"
    ADD CONSTRAINT "PreScoutData_scouted_by_fkey" FOREIGN KEY ("scouted_by") REFERENCES "public"."User"("user_id");



ALTER TABLE ONLY "public"."PreScoutComment"
    ADD CONSTRAINT "PreScoutComment_scouted_by_fkey" FOREIGN KEY ("scouted_by") REFERENCES "public"."User"("user_id");



ALTER TABLE ONLY "public"."AutoPath"
    ADD CONSTRAINT "AutoPath_scouted_by_fkey" FOREIGN KEY ("scouted_by") REFERENCES "public"."User"("user_id");



ALTER TABLE ONLY "public"."StrategyBoard"
    ADD CONSTRAINT "StrategyBoard_scouted_by_fkey" FOREIGN KEY ("scouted_by") REFERENCES "public"."User"("user_id");



ALTER TABLE ONLY "public"."Match"
    ADD CONSTRAINT "Match_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "public"."Event"("event_id");



ALTER TABLE ONLY "public"."Watchlist"
    ADD CONSTRAINT "Watchlist_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "public"."Event"("event_id");



ALTER TABLE ONLY "public"."Playoffs"
    ADD CONSTRAINT "Playoffs_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "public"."Event"("event_id");



ALTER TABLE ONLY "public"."Playoffs"
    ADD CONSTRAINT "Playoffs_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "public"."User"("user_id");



ALTER TABLE ONLY "public"."Watchlist"
    ADD CONSTRAINT "Watchlist_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "public"."User"("user_id");



ALTER TABLE ONLY "public"."ScoutAssignment"
    ADD CONSTRAINT "ScoutAssignment_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "public"."Event"("event_id");



ALTER TABLE ONLY "public"."ScoutAssignment"
    ADD CONSTRAINT "ScoutAssignment_scout_user_id_fkey" FOREIGN KEY ("scout_user_id") REFERENCES "public"."User"("user_id");



CREATE POLICY "Enable insert for authenticated users" ON "public"."RobotPhoto" FOR INSERT TO "authenticated" WITH CHECK (true);



CREATE POLICY "Enable insert for authenticated users only" ON "public"."AutoPath" FOR INSERT TO "authenticated" WITH CHECK (("scouted_by" = "auth"."uid"()));



CREATE POLICY "Enable read access for logged in users" ON "public"."AutoPath" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable update for authenticated users only" ON "public"."AutoPath" FOR UPDATE TO "authenticated" USING (true);



CREATE POLICY "Enable delete for authenticated users only" ON "public"."AutoPath" FOR DELETE TO "authenticated" USING (true);



CREATE POLICY "Enable insert for authenticated users only" ON "public"."StrategyBoard" FOR INSERT TO "authenticated" WITH CHECK (("scouted_by" = "auth"."uid"()));



CREATE POLICY "Enable read access for logged in users" ON "public"."StrategyBoard" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable update for authenticated users only" ON "public"."StrategyBoard" FOR UPDATE TO "authenticated" USING (true);



CREATE POLICY "Enable delete for authenticated users only" ON "public"."StrategyBoard" FOR DELETE TO "authenticated" USING (true);



CREATE POLICY "Enable insert for authenticated users only" ON "public"."MatchData" FOR INSERT TO "authenticated" WITH CHECK (("scouted_by" = "auth"."uid"()));



CREATE POLICY "Enable insert for authenticated users only" ON "public"."PitData" FOR INSERT TO "authenticated" WITH CHECK (("scouted_by" = "auth"."uid"()));



CREATE POLICY "Enable insert for authenticated users only" ON "public"."PreScoutData" FOR INSERT TO "authenticated" WITH CHECK (("scouted_by" = "auth"."uid"()));



CREATE POLICY "Enable insert for authenticated users only" ON "public"."PreScoutComment" FOR INSERT TO "authenticated" WITH CHECK (("scouted_by" = "auth"."uid"()));



CREATE POLICY "Enable read access for authenticated users" ON "public"."PickList" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable read access for logged in users" ON "public"."Event" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable read access for logged in users" ON "public"."MatchData" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable read access for logged in users" ON "public"."PitData" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable read access for logged in users" ON "public"."PreScoutData" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable read access for logged in users" ON "public"."PreScoutComment" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable read access for logged in users" ON "public"."MatchData2025" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable read access for logged in users" ON "public"."Match" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable read access for authenticated users" ON "public"."MatchDataUploaded2025" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable read access for logged in users" ON "public"."RobotPhoto" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable read access for logged in users" ON "public"."Team" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable insert of custom teams for leads and admins" ON "public"."Team" FOR INSERT TO "authenticated" WITH CHECK (("custom" AND (EXISTS ( SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."role" = ANY (ARRAY['lead'::"text", 'admin'::"text"])))))));



CREATE POLICY "Enable delete of custom teams for leads and admins" ON "public"."Team" FOR DELETE TO "authenticated" USING (("custom" AND (EXISTS ( SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."role" = ANY (ARRAY['lead'::"text", 'admin'::"text"])))))));



CREATE POLICY "Enable read access for logged in users" ON "public"."User" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable insert for own profile" ON "public"."User" FOR INSERT TO "authenticated" WITH CHECK (("user_id" = "auth"."uid"()));



CREATE POLICY "Enable update for authenticated users" ON "public"."User" FOR UPDATE TO "authenticated" USING (true) WITH CHECK (true);



CREATE POLICY "Enable update for authenticated users" ON "public"."RobotPhoto" FOR UPDATE TO "authenticated" USING (true);



CREATE POLICY "Enable update for authenticated users only" ON "public"."MatchData" FOR UPDATE TO "authenticated" USING (true);



CREATE POLICY "Enable delete for authenticated users only" ON "public"."MatchData" FOR DELETE TO "authenticated" USING (true);



CREATE POLICY "Enable update for authenticated users only" ON "public"."PitData" FOR UPDATE TO "authenticated" USING (true);



CREATE POLICY "Enable update for authenticated users only" ON "public"."PreScoutData" FOR UPDATE TO "authenticated" USING (true);



CREATE POLICY "Enable update for authenticated users only" ON "public"."PreScoutComment" FOR UPDATE TO "authenticated" USING (true);



CREATE POLICY "Enable write access for personal lists" ON "public"."PickList" TO "authenticated" USING ((("type" = 'personal'::"text") AND ("user_id" = "auth"."uid"()))) WITH CHECK ((("type" = 'personal'::"text") AND ("user_id" = "auth"."uid"())));

CREATE POLICY "Enable write access to team lists for leads and admins" ON "public"."PickList" TO "authenticated" USING ((("type" = 'team'::"text") AND (EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."role" = ANY (ARRAY['lead'::"text", 'admin'::"text"]))))))) WITH CHECK ((("type" = 'team'::"text") AND (EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."role" = ANY (ARRAY['lead'::"text", 'admin'::"text"])))))));



CREATE POLICY "Enable read access for logged in users" ON "public"."Watchlist" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable insert for leads and admins" ON "public"."Watchlist" FOR INSERT TO "authenticated" WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."role" = ANY (ARRAY['lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable delete for leads and admins" ON "public"."Watchlist" FOR DELETE TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."role" = ANY (ARRAY['lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable read access for logged in users" ON "public"."Playoffs" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable read access for own prediction" ON "public"."PlayoffsPrediction" FOR SELECT TO "authenticated" USING (("user_id" = "auth"."uid"()));



CREATE POLICY "Enable insert for own prediction" ON "public"."PlayoffsPrediction" FOR INSERT TO "authenticated" WITH CHECK (("user_id" = "auth"."uid"()));



CREATE POLICY "Enable update for own prediction" ON "public"."PlayoffsPrediction" FOR UPDATE TO "authenticated" USING (("user_id" = "auth"."uid"())) WITH CHECK (("user_id" = "auth"."uid"()));



CREATE POLICY "Enable insert for leads and admins" ON "public"."Playoffs" FOR INSERT TO "authenticated" WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."role" = ANY (ARRAY['lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable update for leads and admins" ON "public"."Playoffs" FOR UPDATE TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."role" = ANY (ARRAY['lead'::"text", 'admin'::"text"])))))) WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."role" = ANY (ARRAY['lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable read access for logged in users" ON "public"."ScoutAssignment" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable insert for leads and admins" ON "public"."ScoutAssignment" FOR INSERT TO "authenticated" WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."role" = ANY (ARRAY['lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable update for leads and admins" ON "public"."ScoutAssignment" FOR UPDATE TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."role" = ANY (ARRAY['lead'::"text", 'admin'::"text"])))))) WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."role" = ANY (ARRAY['lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable delete for leads and admins" ON "public"."ScoutAssignment" FOR DELETE TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."role" = ANY (ARRAY['lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable read access for logged in users" ON "public"."PreflightSetting" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable insert for leads and admins" ON "public"."PreflightSetting" FOR INSERT TO "authenticated" WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable update for leads and admins" ON "public"."PreflightSetting" FOR UPDATE TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['lead'::"text", 'admin'::"text"])))))) WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable read access for logged in users" ON "public"."PreflightScheduleItem" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable insert for leads and admins" ON "public"."PreflightScheduleItem" FOR INSERT TO "authenticated" WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable update for leads and admins" ON "public"."PreflightScheduleItem" FOR UPDATE TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['lead'::"text", 'admin'::"text"])))))) WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable read access for members" ON "public"."PreflightTask" FOR SELECT TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable insert for members" ON "public"."PreflightTask" FOR INSERT TO "authenticated" WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable update for members" ON "public"."PreflightTask" FOR UPDATE TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"])))))) WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable read access for logged in users" ON "public"."PreflightRobotStatusLog" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable insert for members" ON "public"."PreflightRobotStatusLog" FOR INSERT TO "authenticated" WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable update for members" ON "public"."PreflightRobotStatusLog" FOR UPDATE TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"])))))) WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));




CREATE POLICY "Enable read access for logged in users" ON "public"."PreflightChecklistCheck" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable insert for members" ON "public"."PreflightChecklistCheck" FOR INSERT TO "authenticated" WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable update for members" ON "public"."PreflightChecklistCheck" FOR UPDATE TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"])))))) WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable read access for logged in users" ON "public"."PreflightChecklistRun" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable insert for members" ON "public"."PreflightChecklistRun" FOR INSERT TO "authenticated" WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable update for members" ON "public"."PreflightChecklistRun" FOR UPDATE TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"])))))) WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable read access for members" ON "public"."PreflightNote" FOR SELECT TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable insert for members" ON "public"."PreflightNote" FOR INSERT TO "authenticated" WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable update for members" ON "public"."PreflightNote" FOR UPDATE TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"])))))) WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable read access for logged in users" ON "public"."PreflightRepair" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable insert for members" ON "public"."PreflightRepair" FOR INSERT TO "authenticated" WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable update for members" ON "public"."PreflightRepair" FOR UPDATE TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"])))))) WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable read access for logged in users" ON "public"."PreflightBattery" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable insert for members" ON "public"."PreflightBattery" FOR INSERT TO "authenticated" WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable update for members" ON "public"."PreflightBattery" FOR UPDATE TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"])))))) WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable read access for logged in users" ON "public"."PreflightBatteryMeasurement" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable insert for members" ON "public"."PreflightBatteryMeasurement" FOR INSERT TO "authenticated" WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable update for members" ON "public"."PreflightBatteryMeasurement" FOR UPDATE TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"])))))) WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable read access for logged in users" ON "public"."PreflightBatteryUse" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable read access for logged in users" ON "public"."PreflightTimer" FOR SELECT TO "authenticated" USING (true);



CREATE POLICY "Enable insert for members" ON "public"."PreflightTimer" FOR INSERT TO "authenticated" WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable update for members" ON "public"."PreflightTimer" FOR UPDATE TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"])))))) WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable insert for members" ON "public"."PreflightBatteryUse" FOR INSERT TO "authenticated" WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));



CREATE POLICY "Enable update for members" ON "public"."PreflightBatteryUse" FOR UPDATE TO "authenticated" USING ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"])))))) WITH CHECK ((EXISTS (SELECT 1 FROM "public"."User" "u" WHERE (("u"."user_id" = "auth"."uid"()) AND ("u"."preflight_role" = ANY (ARRAY['member'::"text", 'lead'::"text", 'admin'::"text"]))))));


CREATE POLICY "Require an approved account to read" ON "public"."AutoPath" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."AutoPath" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."AutoPath" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to delete" ON "public"."AutoPath" AS RESTRICTIVE FOR DELETE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read" ON "public"."StrategyBoard" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."StrategyBoard" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."StrategyBoard" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to delete" ON "public"."StrategyBoard" AS RESTRICTIVE FOR DELETE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read" ON "public"."MatchData" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."MatchData" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."MatchData" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to delete" ON "public"."MatchData" AS RESTRICTIVE FOR DELETE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read" ON "public"."PitData" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."PitData" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."PitData" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to delete" ON "public"."PitData" AS RESTRICTIVE FOR DELETE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read" ON "public"."PreScoutData" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."PreScoutData" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."PreScoutData" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to delete" ON "public"."PreScoutData" AS RESTRICTIVE FOR DELETE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read" ON "public"."PreScoutComment" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."PreScoutComment" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."PreScoutComment" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to delete" ON "public"."PreScoutComment" AS RESTRICTIVE FOR DELETE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read" ON "public"."PickList" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."PickList" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."PickList" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to delete" ON "public"."PickList" AS RESTRICTIVE FOR DELETE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read" ON "public"."Event" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."Event" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."Event" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to delete" ON "public"."Event" AS RESTRICTIVE FOR DELETE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read" ON "public"."MatchData2025" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."MatchData2025" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."MatchData2025" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to delete" ON "public"."MatchData2025" AS RESTRICTIVE FOR DELETE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read" ON "public"."Match" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."Match" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."Match" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to delete" ON "public"."Match" AS RESTRICTIVE FOR DELETE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read" ON "public"."MatchDataUploaded2025" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."MatchDataUploaded2025" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."MatchDataUploaded2025" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to delete" ON "public"."MatchDataUploaded2025" AS RESTRICTIVE FOR DELETE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read" ON "public"."RobotPhoto" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."RobotPhoto" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."RobotPhoto" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to delete" ON "public"."RobotPhoto" AS RESTRICTIVE FOR DELETE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read" ON "public"."Team" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."Team" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."Team" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to delete" ON "public"."Team" AS RESTRICTIVE FOR DELETE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read" ON "public"."Watchlist" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."Watchlist" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."Watchlist" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to delete" ON "public"."Watchlist" AS RESTRICTIVE FOR DELETE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read" ON "public"."PlayoffsPrediction" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."PlayoffsPrediction" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."PlayoffsPrediction" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read" ON "public"."Playoffs" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."Playoffs" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."Playoffs" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to delete" ON "public"."Playoffs" AS RESTRICTIVE FOR DELETE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read" ON "public"."ScoutAssignment" AS RESTRICTIVE FOR SELECT TO "authenticated" USING (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to insert" ON "public"."ScoutAssignment" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to update" ON "public"."ScoutAssignment" AS RESTRICTIVE FOR UPDATE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require scouting access to delete" ON "public"."ScoutAssignment" AS RESTRICTIVE FOR DELETE TO "authenticated" USING (( SELECT "public"."has_app_access"('scouting'::"text") AS "has_app_access"));


CREATE POLICY "Require Preflight access" ON "public"."PreflightSetting" AS RESTRICTIVE TO "authenticated" USING (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access")) WITH CHECK (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access"));


CREATE POLICY "Require Preflight access" ON "public"."PreflightScheduleItem" AS RESTRICTIVE TO "authenticated" USING (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access")) WITH CHECK (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access"));


CREATE POLICY "Require Preflight access" ON "public"."PreflightTask" AS RESTRICTIVE TO "authenticated" USING (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access")) WITH CHECK (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access"));


CREATE POLICY "Require Preflight access" ON "public"."PreflightRobotStatusLog" AS RESTRICTIVE TO "authenticated" USING (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access")) WITH CHECK (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access"));


CREATE POLICY "Require Preflight access" ON "public"."PreflightChecklistCheck" AS RESTRICTIVE TO "authenticated" USING (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access")) WITH CHECK (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access"));


CREATE POLICY "Require Preflight access" ON "public"."PreflightChecklistRun" AS RESTRICTIVE TO "authenticated" USING (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access")) WITH CHECK (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access"));


CREATE POLICY "Require Preflight access" ON "public"."PreflightNote" AS RESTRICTIVE TO "authenticated" USING (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access")) WITH CHECK (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access"));


CREATE POLICY "Require Preflight access" ON "public"."PreflightRepair" AS RESTRICTIVE TO "authenticated" USING (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access")) WITH CHECK (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access"));


CREATE POLICY "Require Preflight access" ON "public"."PreflightBattery" AS RESTRICTIVE TO "authenticated" USING (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access")) WITH CHECK (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access"));


CREATE POLICY "Require Preflight access" ON "public"."PreflightBatteryMeasurement" AS RESTRICTIVE TO "authenticated" USING (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access")) WITH CHECK (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access"));


CREATE POLICY "Require Preflight access" ON "public"."PreflightBatteryUse" AS RESTRICTIVE TO "authenticated" USING (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access")) WITH CHECK (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access"));


CREATE POLICY "Require Preflight access" ON "public"."PreflightTimer" AS RESTRICTIVE TO "authenticated" USING (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access")) WITH CHECK (( SELECT "public"."has_app_access"('preflight'::"text") AS "has_app_access"));


CREATE POLICY "Require an approved account to read other profiles" ON "public"."User" AS RESTRICTIVE FOR SELECT TO "authenticated" USING ((("user_id" = "auth"."uid"()) OR (( SELECT "public"."has_app_access"('any'::"text") AS "has_app_access"))));


ALTER TABLE "public"."Event" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."MatchData" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."PitData" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."PreScoutData" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."PreScoutComment" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."AutoPath" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."StrategyBoard" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."Match" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."MatchData2025" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."MatchDataUploaded2025" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."PickList" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."RobotPhoto" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."Team" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."User" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."Watchlist" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."Playoffs" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."PlayoffsPrediction" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."ScoutAssignment" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."PreflightSetting" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."PreflightScheduleItem" ENABLE ROW LEVEL SECURITY;



ALTER TABLE "public"."PreflightTask" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."PreflightRobotStatusLog" ENABLE ROW LEVEL SECURITY;



ALTER TABLE "public"."PreflightChecklistCheck" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."PreflightChecklistRun" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."PreflightNote" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."PreflightRepair" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."PreflightBattery" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."PreflightBatteryMeasurement" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."PreflightBatteryUse" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."PreflightTimer" ENABLE ROW LEVEL SECURITY;




ALTER PUBLICATION "supabase_realtime" OWNER TO "postgres";


GRANT USAGE ON SCHEMA "public" TO "postgres";
GRANT USAGE ON SCHEMA "public" TO "anon";
GRANT USAGE ON SCHEMA "public" TO "authenticated";
GRANT USAGE ON SCHEMA "public" TO "service_role";








































































































































































SET SESSION AUTHORIZATION "postgres";
RESET SESSION AUTHORIZATION;



SET SESSION AUTHORIZATION "postgres";
RESET SESSION AUTHORIZATION;



SET SESSION AUTHORIZATION "postgres";
RESET SESSION AUTHORIZATION;












GRANT ALL ON TABLE "public"."Event" TO "anon";
GRANT ALL ON TABLE "public"."Event" TO "authenticated";
GRANT ALL ON TABLE "public"."Event" TO "service_role";



GRANT ALL ON TABLE "public"."MatchData" TO "anon";
GRANT ALL ON TABLE "public"."MatchData" TO "authenticated";
GRANT ALL ON TABLE "public"."MatchData" TO "service_role";



GRANT ALL ON SEQUENCE "public"."MatchData_id_seq" TO "anon";
GRANT ALL ON SEQUENCE "public"."MatchData_id_seq" TO "authenticated";
GRANT ALL ON SEQUENCE "public"."MatchData_id_seq" TO "service_role";



GRANT ALL ON TABLE "public"."PitData" TO "anon";
GRANT ALL ON TABLE "public"."PitData" TO "authenticated";
GRANT ALL ON TABLE "public"."PitData" TO "service_role";



GRANT ALL ON TABLE "public"."PreScoutData" TO "anon";
GRANT ALL ON TABLE "public"."PreScoutData" TO "authenticated";
GRANT ALL ON TABLE "public"."PreScoutData" TO "service_role";



GRANT ALL ON TABLE "public"."PreScoutComment" TO "anon";
GRANT ALL ON TABLE "public"."PreScoutComment" TO "authenticated";
GRANT ALL ON TABLE "public"."PreScoutComment" TO "service_role";



GRANT ALL ON SEQUENCE "public"."PitData_id_seq" TO "anon";
GRANT ALL ON SEQUENCE "public"."PitData_id_seq" TO "authenticated";
GRANT ALL ON SEQUENCE "public"."PitData_id_seq" TO "service_role";



GRANT ALL ON SEQUENCE "public"."PreScoutData_id_seq" TO "anon";
GRANT ALL ON SEQUENCE "public"."PreScoutData_id_seq" TO "authenticated";
GRANT ALL ON SEQUENCE "public"."PreScoutData_id_seq" TO "service_role";



GRANT ALL ON SEQUENCE "public"."PreScoutComment_id_seq" TO "anon";
GRANT ALL ON SEQUENCE "public"."PreScoutComment_id_seq" TO "authenticated";
GRANT ALL ON SEQUENCE "public"."PreScoutComment_id_seq" TO "service_role";



GRANT ALL ON TABLE "public"."AutoPath" TO "anon";
GRANT ALL ON TABLE "public"."AutoPath" TO "authenticated";
GRANT ALL ON TABLE "public"."AutoPath" TO "service_role";



GRANT ALL ON SEQUENCE "public"."AutoPath_id_seq" TO "anon";
GRANT ALL ON SEQUENCE "public"."AutoPath_id_seq" TO "authenticated";
GRANT ALL ON SEQUENCE "public"."AutoPath_id_seq" TO "service_role";



GRANT ALL ON TABLE "public"."StrategyBoard" TO "anon";
GRANT ALL ON TABLE "public"."StrategyBoard" TO "authenticated";
GRANT ALL ON TABLE "public"."StrategyBoard" TO "service_role";



GRANT ALL ON SEQUENCE "public"."StrategyBoard_id_seq" TO "anon";
GRANT ALL ON SEQUENCE "public"."StrategyBoard_id_seq" TO "authenticated";
GRANT ALL ON SEQUENCE "public"."StrategyBoard_id_seq" TO "service_role";



GRANT ALL ON TABLE "public"."Match" TO "anon";
GRANT ALL ON TABLE "public"."Match" TO "authenticated";
GRANT ALL ON TABLE "public"."Match" TO "service_role";



GRANT ALL ON TABLE "public"."MatchData2025" TO "anon";
GRANT ALL ON TABLE "public"."MatchData2025" TO "authenticated";
GRANT ALL ON TABLE "public"."MatchData2025" TO "service_role";



GRANT ALL ON TABLE "public"."MatchDataUploaded2025" TO "anon";
GRANT ALL ON TABLE "public"."MatchDataUploaded2025" TO "authenticated";
GRANT ALL ON TABLE "public"."MatchDataUploaded2025" TO "service_role";



GRANT ALL ON SEQUENCE "public"."MatchDataUploaded2025_id_seq" TO "anon";
GRANT ALL ON SEQUENCE "public"."MatchDataUploaded2025_id_seq" TO "authenticated";
GRANT ALL ON SEQUENCE "public"."MatchDataUploaded2025_id_seq" TO "service_role";



GRANT ALL ON SEQUENCE "public"."MatchData2025_id_seq" TO "anon";
GRANT ALL ON SEQUENCE "public"."MatchData2025_id_seq" TO "authenticated";
GRANT ALL ON SEQUENCE "public"."MatchData2025_id_seq" TO "service_role";



GRANT ALL ON TABLE "public"."PickList" TO "anon";
GRANT ALL ON TABLE "public"."PickList" TO "authenticated";
GRANT ALL ON TABLE "public"."PickList" TO "service_role";



GRANT ALL ON TABLE "public"."Playoffs" TO "anon";
GRANT ALL ON TABLE "public"."Playoffs" TO "authenticated";
GRANT ALL ON TABLE "public"."Playoffs" TO "service_role";



GRANT ALL ON TABLE "public"."PlayoffsPrediction" TO "authenticated";
GRANT ALL ON TABLE "public"."PlayoffsPrediction" TO "service_role";



GRANT ALL ON TABLE "public"."PreflightSetting" TO "anon";
GRANT ALL ON TABLE "public"."PreflightSetting" TO "authenticated";
GRANT ALL ON TABLE "public"."PreflightSetting" TO "service_role";



GRANT ALL ON TABLE "public"."PreflightScheduleItem" TO "anon";
GRANT ALL ON TABLE "public"."PreflightScheduleItem" TO "authenticated";
GRANT ALL ON TABLE "public"."PreflightScheduleItem" TO "service_role";




GRANT ALL ON TABLE "public"."PreflightTask" TO "anon";
GRANT ALL ON TABLE "public"."PreflightTask" TO "authenticated";
GRANT ALL ON TABLE "public"."PreflightTask" TO "service_role";



GRANT ALL ON TABLE "public"."PreflightRobotStatusLog" TO "anon";
GRANT ALL ON TABLE "public"."PreflightRobotStatusLog" TO "authenticated";
GRANT ALL ON TABLE "public"."PreflightRobotStatusLog" TO "service_role";




GRANT ALL ON TABLE "public"."PreflightChecklistCheck" TO "anon";
GRANT ALL ON TABLE "public"."PreflightChecklistCheck" TO "authenticated";
GRANT ALL ON TABLE "public"."PreflightChecklistCheck" TO "service_role";



GRANT ALL ON TABLE "public"."PreflightChecklistRun" TO "anon";
GRANT ALL ON TABLE "public"."PreflightChecklistRun" TO "authenticated";
GRANT ALL ON TABLE "public"."PreflightChecklistRun" TO "service_role";



GRANT ALL ON TABLE "public"."PreflightNote" TO "anon";
GRANT ALL ON TABLE "public"."PreflightNote" TO "authenticated";
GRANT ALL ON TABLE "public"."PreflightNote" TO "service_role";



GRANT ALL ON TABLE "public"."PreflightRepair" TO "anon";
GRANT ALL ON TABLE "public"."PreflightRepair" TO "authenticated";
GRANT ALL ON TABLE "public"."PreflightRepair" TO "service_role";



GRANT ALL ON TABLE "public"."PreflightBattery" TO "anon";
GRANT ALL ON TABLE "public"."PreflightBattery" TO "authenticated";
GRANT ALL ON TABLE "public"."PreflightBattery" TO "service_role";



GRANT ALL ON TABLE "public"."PreflightBatteryMeasurement" TO "anon";
GRANT ALL ON TABLE "public"."PreflightBatteryMeasurement" TO "authenticated";
GRANT ALL ON TABLE "public"."PreflightBatteryMeasurement" TO "service_role";



GRANT ALL ON TABLE "public"."PreflightBatteryUse" TO "anon";
GRANT ALL ON TABLE "public"."PreflightBatteryUse" TO "authenticated";
GRANT ALL ON TABLE "public"."PreflightBatteryUse" TO "service_role";



GRANT ALL ON TABLE "public"."PreflightTimer" TO "anon";
GRANT ALL ON TABLE "public"."PreflightTimer" TO "authenticated";
GRANT ALL ON TABLE "public"."PreflightTimer" TO "service_role";



GRANT ALL ON TABLE "public"."RobotPhoto" TO "anon";
GRANT ALL ON TABLE "public"."RobotPhoto" TO "authenticated";
GRANT ALL ON TABLE "public"."RobotPhoto" TO "service_role";



GRANT ALL ON TABLE "public"."Team" TO "anon";
GRANT ALL ON TABLE "public"."Team" TO "authenticated";
GRANT ALL ON TABLE "public"."Team" TO "service_role";



GRANT ALL ON TABLE "public"."User" TO "anon";
GRANT ALL ON TABLE "public"."User" TO "authenticated";
GRANT ALL ON TABLE "public"."User" TO "service_role";



SET SESSION AUTHORIZATION "postgres";
RESET SESSION AUTHORIZATION;



SET SESSION AUTHORIZATION "postgres";
RESET SESSION AUTHORIZATION;



-- ---------------------------------------------------------------------------
-- Workshop (see supabase/migrations/20261019120000_workshop_app.sql)
-- ---------------------------------------------------------------------------

-- The signed-in account's Workshop role ('pending' when there's none), for
-- the policies and triggers below.
CREATE OR REPLACE FUNCTION "public"."workshop_role"() RETURNS "text"
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
  SELECT COALESCE(
    (SELECT u."workshop_role" FROM "public"."User" u WHERE u."user_id" = auth.uid() AND NOT u."deactivated"),
    'pending'
  );
$$;

REVOKE ALL ON FUNCTION public.workshop_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workshop_role() TO authenticated;
GRANT EXECUTE ON FUNCTION public.workshop_role() TO service_role;

-- ---------------------------------------------------------------------------
-- Components and milestones
-- ---------------------------------------------------------------------------

-- The parts of the team a ticket touches (Mechanical, Electrical, ...).
-- Archived rather than deleted, so old tickets keep their labels.
CREATE TABLE IF NOT EXISTS public."WorkshopComponent" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "name" text NOT NULL CHECK (btrim("name") <> ''),
    "color" text,
    "sort_order" double precision NOT NULL DEFAULT 0,
    "archived" boolean NOT NULL DEFAULT false,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public."WorkshopMilestone" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "name" text NOT NULL CHECK (btrim("name") <> ''),
    "description" text NOT NULL DEFAULT '',
    "target_date" date,
    -- Set when the milestone is finished with; it drops off the active list.
    "closed_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "created_by" uuid DEFAULT auth.uid() REFERENCES public."User"("user_id") ON DELETE SET NULL,
    -- Burnup forecasts, each shown or hidden for everyone. The plan forecast
    -- uses a lead's estimate of tickets closed and opened a week; the session
    -- forecast takes the closure rate from the last N shop sessions, and the
    -- open rate either from the same sessions or as set (per session).
    "forecast_plan_visible" boolean NOT NULL DEFAULT false,
    "forecast_plan_closed_per_week" numeric CHECK ("forecast_plan_closed_per_week" >= 0),
    "forecast_plan_opened_per_week" numeric NOT NULL DEFAULT 0 CHECK ("forecast_plan_opened_per_week" >= 0),
    "forecast_sessions_visible" boolean NOT NULL DEFAULT true,
    "forecast_sessions" integer NOT NULL DEFAULT 4 CHECK ("forecast_sessions" BETWEEN 1 AND 52),
    "forecast_sessions_opened_auto" boolean NOT NULL DEFAULT false,
    "forecast_sessions_opened_per_session" numeric NOT NULL DEFAULT 0 CHECK ("forecast_sessions_opened_per_session" >= 0)
);

-- ---------------------------------------------------------------------------
-- Tickets
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public."WorkshopTicket" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    -- The short number people call a ticket by ("#42").
    "number" integer GENERATED ALWAYS AS IDENTITY UNIQUE,
    "title" text NOT NULL CHECK (btrim("title") <> ''),
    "description" text NOT NULL DEFAULT '',
    "milestone_id" uuid REFERENCES public."WorkshopMilestone"("id") ON DELETE SET NULL,
    "component_ids" uuid[] NOT NULL DEFAULT '{}',
    -- Responsible for the ticket succeeding.
    "owner_id" uuid REFERENCES public."User"("user_id") ON DELETE SET NULL,
    -- Doing the work.
    "assignee_ids" uuid[] NOT NULL DEFAULT '{}',
    -- The estimated completion date.
    "due_date" date,
    -- Overdue is set by hand from In progress; anything not closed counts as open.
    "status" text NOT NULL DEFAULT 'open' CONSTRAINT "WorkshopTicket_status_check" CHECK ("status" IN ('open', 'in_progress', 'overdue', 'closed')),
    "close_reason" text CHECK ("close_reason" IN ('complete', 'duplicate', 'wont_do')),
    "closed_at" timestamp with time zone,
    "closed_by" uuid REFERENCES public."User"("user_id") ON DELETE SET NULL,
    "created_by" uuid DEFAULT auth.uid() REFERENCES public."User"("user_id") ON DELETE SET NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT "WorkshopTicket_closed_check" CHECK (("status" = 'closed') = ("close_reason" IS NOT NULL AND "closed_at" IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS "workshop_ticket_milestone_idx" ON public."WorkshopTicket" ("milestone_id");
CREATE INDEX IF NOT EXISTS "workshop_ticket_owner_idx" ON public."WorkshopTicket" ("owner_id");
CREATE INDEX IF NOT EXISTS "workshop_ticket_assignees_idx" ON public."WorkshopTicket" USING gin ("assignee_ids");
CREATE INDEX IF NOT EXISTS "workshop_ticket_status_idx" ON public."WorkshopTicket" ("status");

-- Who's allowed to do what to a ticket.
-- * Members and above open and edit tickets; observers can't (RLS).
-- * Only leads and admins close or reopen one, and a closed ticket can't be
--   edited until it's reopened (except to move it to another milestone, which
--   is also what deleting its milestone does).
CREATE OR REPLACE FUNCTION "public"."enforce_workshop_ticket"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
DECLARE
  actor_id uuid := auth.uid();
  actor_is_lead boolean := public.workshop_role() IN ('lead', 'admin');
  unmoved public."WorkshopTicket";
BEGIN
  -- Each person once, in the order they were added.
  NEW."assignee_ids" := COALESCE(ARRAY(
    SELECT a FROM unnest(NEW."assignee_ids") WITH ORDINALITY AS t(a, i)
    WHERE a IS NOT NULL GROUP BY a ORDER BY min(i)
  ), '{}');
  NEW."component_ids" := COALESCE(ARRAY(SELECT DISTINCT c FROM unnest(NEW."component_ids") AS c WHERE c IS NOT NULL), '{}');

  -- No auth context (service_role / server-side jobs) bypasses the checks below.
  IF actor_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW."status" = 'closed' THEN
      RAISE EXCEPTION 'A new ticket can''t start out closed';
    END IF;
    NEW."created_by" := actor_id;
    NEW."created_at" := now();
    NEW."close_reason" := NULL;
    NEW."closed_at" := NULL;
    NEW."closed_by" := NULL;
    NEW."updated_at" := now();
    RETURN NEW;
  END IF;

  NEW."id" := OLD."id";
  NEW."number" := OLD."number";
  NEW."created_by" := OLD."created_by";
  NEW."created_at" := OLD."created_at";

  IF OLD."status" = 'closed' AND NEW."status" = 'closed' THEN
    unmoved := NEW;
    unmoved."milestone_id" := OLD."milestone_id";
    IF unmoved IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'Reopen the ticket to change it';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD."status" <> 'closed' AND NEW."status" = 'closed' THEN
    -- Closing.
    IF NOT actor_is_lead THEN
      RAISE EXCEPTION 'Only leads and admins close tickets';
    END IF;
    IF NEW."close_reason" IS NULL THEN
      RAISE EXCEPTION 'Say why the ticket is being closed';
    END IF;
    NEW."closed_at" := now();
    NEW."closed_by" := actor_id;
  ELSIF OLD."status" = 'closed' AND NEW."status" <> 'closed' THEN
    -- Reopening.
    IF NOT actor_is_lead THEN
      RAISE EXCEPTION 'Only leads and admins reopen tickets';
    END IF;
    NEW."close_reason" := NULL;
    NEW."closed_at" := NULL;
    NEW."closed_by" := NULL;
  ELSE
    NEW."close_reason" := NULL;
    NEW."closed_at" := NULL;
    NEW."closed_by" := NULL;
  END IF;

  NEW."updated_at" := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER "enforce_workshop_ticket" BEFORE INSERT OR UPDATE ON public."WorkshopTicket"
    FOR EACH ROW EXECUTE FUNCTION public.enforce_workshop_ticket();

-- A ticket's history through its stages, recorded by a trigger on every change
-- of stage (nobody writes it directly). Rows marked `backfilled` were filled
-- in for tickets that existed before history was kept (opened, current stage,
-- closed), so the steps in between are missing.
CREATE TABLE IF NOT EXISTS public."WorkshopTicketStageChange" (
    "id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    "ticket_id" uuid NOT NULL REFERENCES public."WorkshopTicket"("id") ON DELETE CASCADE,
    -- Null for the ticket being opened (and for backfilled rows).
    "from_status" text,
    "to_status" text NOT NULL,
    -- Why, when it was closed.
    "close_reason" text,
    "changed_at" timestamp with time zone NOT NULL DEFAULT now(),
    "changed_by" uuid REFERENCES public."User"("user_id") ON DELETE SET NULL,
    "backfilled" boolean NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS "workshop_ticket_stage_change_ticket_idx" ON public."WorkshopTicketStageChange" ("ticket_id", "changed_at");

CREATE OR REPLACE FUNCTION public.workshop_ticket_stage_history() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW."status" IS DISTINCT FROM OLD."status" THEN
    INSERT INTO public."WorkshopTicketStageChange" ("ticket_id", "from_status", "to_status", "close_reason", "changed_by")
    VALUES (
      NEW."id",
      CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD."status" END,
      NEW."status",
      CASE WHEN NEW."status" = 'closed' THEN NEW."close_reason" END,
      -- Only someone with a profile (never fails a ticket save over it).
      (SELECT u."user_id" FROM public."User" u WHERE u."user_id" = auth.uid())
    );
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER "workshop_ticket_stage_history" AFTER INSERT OR UPDATE OF "status" ON public."WorkshopTicket"
    FOR EACH ROW EXECUTE FUNCTION public.workshop_ticket_stage_history();

-- A ticket moved to In progress goes on the plan for the shop session
-- happening now, or the next one (20261203130000_workshop_in_progress_joins_session.sql).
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

-- ---------------------------------------------------------------------------
-- Shop sessions and their plans
-- ---------------------------------------------------------------------------

-- A repeating schedule ("Tuesdays and Thursdays, 6 to 9pm"). Its sessions are
-- ordinary rows in WorkshopSession, created by the app when the series is,
-- so each one can be moved or cancelled on its own like a calendar event.
CREATE TABLE IF NOT EXISTS public."WorkshopSessionSeries" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "title" text NOT NULL CHECK (btrim("title") <> ''),
    -- 0 = Sunday ... 6 = Saturday.
    "weekdays" smallint[] NOT NULL CHECK (cardinality("weekdays") > 0 AND "weekdays" <@ ARRAY[0, 1, 2, 3, 4, 5, 6]::smallint[]),
    -- Local wall-clock times, "HH:MM".
    "start_time" text NOT NULL CHECK ("start_time" ~ '^\d{2}:\d{2}$'),
    "end_time" text NOT NULL CHECK ("end_time" ~ '^\d{2}:\d{2}$'),
    "starts_on" date NOT NULL,
    "ends_on" date NOT NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT "WorkshopSessionSeries_range_check" CHECK ("ends_on" >= "starts_on")
);

CREATE TABLE IF NOT EXISTS public."WorkshopSession" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "series_id" uuid REFERENCES public."WorkshopSessionSeries"("id") ON DELETE SET NULL,
    "title" text NOT NULL CHECK (btrim("title") <> ''),
    "starts_at" timestamp with time zone NOT NULL,
    "ends_at" timestamp with time zone NOT NULL,
    "notes" text NOT NULL DEFAULT '',
    -- Whether the plan has been started from the previous session's
    -- unfinished tickets (see workshop_seed_session_plan).
    "plan_seeded" boolean NOT NULL DEFAULT false,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    -- The person running the session (20261119120000_workshop_key_dates_and_shop_boss.sql).
    "shop_boss" uuid REFERENCES public."User"("user_id") ON DELETE SET NULL,
    -- 'shop' or 'driver_practice' (same migration): only shop sessions count as shop time.
    "kind" text NOT NULL DEFAULT 'shop' CHECK ("kind" IN ('shop', 'driver_practice')),
    CONSTRAINT "WorkshopSession_time_check" CHECK ("ends_at" > "starts_at")
);

CREATE INDEX IF NOT EXISTS "workshop_session_starts_at_idx" ON public."WorkshopSession" ("starts_at");
CREATE INDEX IF NOT EXISTS "workshop_session_series_idx" ON public."WorkshopSession" ("series_id");

-- The tickets planned for a session.
CREATE TABLE IF NOT EXISTS public."WorkshopSessionTicket" (
    "session_id" uuid NOT NULL REFERENCES public."WorkshopSession"("id") ON DELETE CASCADE,
    "ticket_id" uuid NOT NULL REFERENCES public."WorkshopTicket"("id") ON DELETE CASCADE,
    "sort_order" double precision NOT NULL DEFAULT 0,
    -- Brought over from the previous session rather than added by hand.
    "carried_over" boolean NOT NULL DEFAULT false,
    "added_at" timestamp with time zone NOT NULL DEFAULT now(),
    "added_by" uuid DEFAULT auth.uid() REFERENCES public."User"("user_id") ON DELETE SET NULL,
    PRIMARY KEY ("session_id", "ticket_id")
);

CREATE INDEX IF NOT EXISTS "workshop_session_ticket_ticket_idx" ON public."WorkshopSessionTicket" ("ticket_id");

-- Start a session's plan from the previous session's: every ticket planned
-- for the last session before it that isn't closed yet. Happens once per
-- session, the first time anyone looks at it (so members see their carried-
-- over tickets without waiting for a lead), and again whenever a lead asks
-- (p_force) to pull in anything added to the previous session since. Returns
-- how many tickets were added.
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

REVOKE ALL ON FUNCTION public.workshop_seed_session_plan(uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.workshop_seed_session_plan(uuid, boolean) FROM anon;
GRANT EXECUTE ON FUNCTION public.workshop_seed_session_plan(uuid, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.workshop_seed_session_plan(uuid, boolean) TO service_role;

-- ---------------------------------------------------------------------------
-- Dashboard
-- ---------------------------------------------------------------------------

-- Burnup charts leads set up, each over the tickets matching its filter (any
-- of some milestones, and any of some components; an empty list doesn't
-- filter), with the same forecasts a milestone has.
CREATE TABLE IF NOT EXISTS public."WorkshopDashboardChart" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "title" text NOT NULL CHECK (btrim("title") <> ''),
    "sort_order" double precision NOT NULL DEFAULT 0,
    -- The filter. Ids of deleted milestones or components just stop matching.
    "milestone_ids" uuid[] NOT NULL DEFAULT '{}',
    "component_ids" uuid[] NOT NULL DEFAULT '{}',
    "target_date" date,
    "forecast_plan_visible" boolean NOT NULL DEFAULT false,
    "forecast_plan_closed_per_week" numeric CHECK ("forecast_plan_closed_per_week" >= 0),
    "forecast_plan_opened_per_week" numeric NOT NULL DEFAULT 0 CHECK ("forecast_plan_opened_per_week" >= 0),
    "forecast_sessions_visible" boolean NOT NULL DEFAULT true,
    "forecast_sessions" integer NOT NULL DEFAULT 4 CHECK ("forecast_sessions" BETWEEN 1 AND 52),
    "forecast_sessions_opened_auto" boolean NOT NULL DEFAULT false,
    "forecast_sessions_opened_per_session" numeric NOT NULL DEFAULT 0 CHECK ("forecast_sessions_opened_per_session" >= 0),
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "created_by" uuid DEFAULT auth.uid() REFERENCES public."User"("user_id") ON DELETE SET NULL
);

-- ---------------------------------------------------------------------------
-- Access
-- ---------------------------------------------------------------------------

ALTER TABLE public."WorkshopComponent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."WorkshopMilestone" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."WorkshopTicket" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."WorkshopSessionSeries" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."WorkshopSession" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."WorkshopSessionTicket" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."WorkshopDashboardChart" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."WorkshopTicketStageChange" ENABLE ROW LEVEL SECURITY;

GRANT ALL ON public."WorkshopComponent" TO authenticated, service_role;
GRANT ALL ON public."WorkshopMilestone" TO authenticated, service_role;
GRANT ALL ON public."WorkshopTicket" TO authenticated, service_role;
GRANT ALL ON public."WorkshopSessionSeries" TO authenticated, service_role;
GRANT ALL ON public."WorkshopSession" TO authenticated, service_role;
GRANT ALL ON public."WorkshopSessionTicket" TO authenticated, service_role;
GRANT ALL ON public."WorkshopDashboardChart" TO authenticated, service_role;
-- Read-only for people: the trigger writes it.
GRANT SELECT ON public."WorkshopTicketStageChange" TO authenticated;
GRANT ALL ON public."WorkshopTicketStageChange" TO service_role;

-- Everyone in Workshop (observers included) can see everything.
CREATE POLICY "Enable read access for Workshop" ON public."WorkshopComponent" FOR SELECT TO authenticated USING ((SELECT public.has_app_access('workshop')));
CREATE POLICY "Enable read access for Workshop" ON public."WorkshopMilestone" FOR SELECT TO authenticated USING ((SELECT public.has_app_access('workshop')));
CREATE POLICY "Enable read access for Workshop" ON public."WorkshopTicket" FOR SELECT TO authenticated USING ((SELECT public.has_app_access('workshop')));
CREATE POLICY "Enable read access for Workshop" ON public."WorkshopSessionSeries" FOR SELECT TO authenticated USING ((SELECT public.has_app_access('workshop')));
CREATE POLICY "Enable read access for Workshop" ON public."WorkshopSession" FOR SELECT TO authenticated USING ((SELECT public.has_app_access('workshop')));
CREATE POLICY "Enable read access for Workshop" ON public."WorkshopSessionTicket" FOR SELECT TO authenticated USING ((SELECT public.has_app_access('workshop')));
CREATE POLICY "Enable read access for Workshop" ON public."WorkshopDashboardChart" FOR SELECT TO authenticated USING ((SELECT public.has_app_access('workshop')));
CREATE POLICY "Enable read access for Workshop" ON public."WorkshopTicketStageChange" FOR SELECT TO authenticated USING ((SELECT public.has_app_access('workshop')));

-- Tickets: members and above open and edit them (the trigger decides who
-- closes them). Nobody deletes one; it's closed instead.
CREATE POLICY "Enable insert for members" ON public."WorkshopTicket" FOR INSERT TO authenticated
    WITH CHECK ((SELECT public.workshop_role()) IN ('member', 'lead', 'admin'));
CREATE POLICY "Enable update for members" ON public."WorkshopTicket" FOR UPDATE TO authenticated
    USING ((SELECT public.workshop_role()) IN ('member', 'lead', 'admin'))
    WITH CHECK ((SELECT public.workshop_role()) IN ('member', 'lead', 'admin'));

-- Leads and admins run the rest: components, milestones, the schedule and
-- session plans, and the dashboard.
CREATE POLICY "Enable insert for leads and admins" ON public."WorkshopComponent" FOR INSERT TO authenticated WITH CHECK ((SELECT public.workshop_role()) IN ('lead', 'admin'));
CREATE POLICY "Enable update for leads and admins" ON public."WorkshopComponent" FOR UPDATE TO authenticated USING ((SELECT public.workshop_role()) IN ('lead', 'admin')) WITH CHECK ((SELECT public.workshop_role()) IN ('lead', 'admin'));

CREATE POLICY "Enable insert for leads and admins" ON public."WorkshopMilestone" FOR INSERT TO authenticated WITH CHECK ((SELECT public.workshop_role()) IN ('lead', 'admin'));
CREATE POLICY "Enable update for leads and admins" ON public."WorkshopMilestone" FOR UPDATE TO authenticated USING ((SELECT public.workshop_role()) IN ('lead', 'admin')) WITH CHECK ((SELECT public.workshop_role()) IN ('lead', 'admin'));
CREATE POLICY "Enable delete for leads and admins" ON public."WorkshopMilestone" FOR DELETE TO authenticated USING ((SELECT public.workshop_role()) IN ('lead', 'admin'));

CREATE POLICY "Enable insert for leads and admins" ON public."WorkshopDashboardChart" FOR INSERT TO authenticated WITH CHECK ((SELECT public.workshop_role()) IN ('lead', 'admin'));
CREATE POLICY "Enable update for leads and admins" ON public."WorkshopDashboardChart" FOR UPDATE TO authenticated USING ((SELECT public.workshop_role()) IN ('lead', 'admin')) WITH CHECK ((SELECT public.workshop_role()) IN ('lead', 'admin'));
CREATE POLICY "Enable delete for leads and admins" ON public."WorkshopDashboardChart" FOR DELETE TO authenticated USING ((SELECT public.workshop_role()) IN ('lead', 'admin'));

CREATE POLICY "Enable insert for leads and admins" ON public."WorkshopSessionSeries" FOR INSERT TO authenticated WITH CHECK ((SELECT public.workshop_role()) IN ('lead', 'admin'));
CREATE POLICY "Enable update for leads and admins" ON public."WorkshopSessionSeries" FOR UPDATE TO authenticated USING ((SELECT public.workshop_role()) IN ('lead', 'admin')) WITH CHECK ((SELECT public.workshop_role()) IN ('lead', 'admin'));
CREATE POLICY "Enable delete for leads and admins" ON public."WorkshopSessionSeries" FOR DELETE TO authenticated USING ((SELECT public.workshop_role()) IN ('lead', 'admin'));

CREATE POLICY "Enable insert for leads and admins" ON public."WorkshopSession" FOR INSERT TO authenticated WITH CHECK ((SELECT public.workshop_role()) IN ('lead', 'admin'));
CREATE POLICY "Enable update for leads and admins" ON public."WorkshopSession" FOR UPDATE TO authenticated USING ((SELECT public.workshop_role()) IN ('lead', 'admin')) WITH CHECK ((SELECT public.workshop_role()) IN ('lead', 'admin'));
CREATE POLICY "Enable delete for leads and admins" ON public."WorkshopSession" FOR DELETE TO authenticated USING ((SELECT public.workshop_role()) IN ('lead', 'admin'));

CREATE POLICY "Enable insert for leads and admins" ON public."WorkshopSessionTicket" FOR INSERT TO authenticated WITH CHECK ((SELECT public.workshop_role()) IN ('lead', 'admin'));
CREATE POLICY "Enable update for leads and admins" ON public."WorkshopSessionTicket" FOR UPDATE TO authenticated USING ((SELECT public.workshop_role()) IN ('lead', 'admin')) WITH CHECK ((SELECT public.workshop_role()) IN ('lead', 'admin'));
CREATE POLICY "Enable delete for leads and admins" ON public."WorkshopSessionTicket" FOR DELETE TO authenticated USING ((SELECT public.workshop_role()) IN ('lead', 'admin'));

-- ---------------------------------------------------------------------------
-- Workshop checklists (see supabase/migrations/20261117120000_workshop_checklists.sql
-- and 20270101120000_workshop_end_of_shop_checklist.sql, which also adds the
-- End of Shop Checklist itself)
-- ---------------------------------------------------------------------------

-- Workshop: checklists. A checklist template is a list of steps the team
-- keeps (members and above write and edit them). Leads and admins add a copy
-- of one to a shop session, with an owner; its steps start out assigned to
-- the owner, who can hand any of them to someone else.
--
-- * Steps are done in any order. A step is ticked off by its assignee, the
--   checklist's owner, or an admin, and who did it and when is kept.
-- * Once every step is done, the owner or an admin signs the checklist off.
--   A signed-off checklist can't be changed until the sign-off is undone (by
--   the owner or an admin).
-- * A checklist is a copy: editing the template later doesn't change
--   checklists already added to sessions.
--
-- Templates and checklists are written through the functions below (so a
-- template's steps are saved all at once, and a checklist always starts as a
-- full copy); the triggers decide who may change what afterwards.

-- ---------------------------------------------------------------------------
-- Templates
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public."WorkshopChecklistTemplate" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "name" text NOT NULL CHECK (btrim("name") <> ''),
    "description" text NOT NULL DEFAULT '',
    -- Archived rather than deleted; archived ones can't be added to sessions.
    "archived" boolean NOT NULL DEFAULT false,
    -- Added to each shop session (not driver practice) by itself, owned by the
    -- shop boss. Leads and admins set it.
    "every_shop_session" boolean NOT NULL DEFAULT false,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "created_by" uuid DEFAULT auth.uid() REFERENCES public."User"("user_id") ON DELETE SET NULL,
    "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_by" uuid DEFAULT auth.uid() REFERENCES public."User"("user_id") ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS public."WorkshopChecklistTemplateStep" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "template_id" uuid NOT NULL REFERENCES public."WorkshopChecklistTemplate"("id") ON DELETE CASCADE,
    -- The heading it's under ("Machines"), and the group within that
    -- ("Laser"); '' for neither.
    "section" text NOT NULL DEFAULT '',
    "subsection" text NOT NULL DEFAULT '',
    "title" text NOT NULL CHECK (btrim("title") <> ''),
    "details" text NOT NULL DEFAULT '',
    "sort_order" double precision NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS "workshop_checklist_template_step_template_idx" ON public."WorkshopChecklistTemplateStep" ("template_id", "sort_order");

-- ---------------------------------------------------------------------------
-- Checklists on shop sessions
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public."WorkshopChecklist" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    -- The template it was copied from (kept for reference only).
    "template_id" uuid REFERENCES public."WorkshopChecklistTemplate"("id") ON DELETE SET NULL,
    "session_id" uuid NOT NULL REFERENCES public."WorkshopSession"("id") ON DELETE CASCADE,
    -- As the template was when it was added.
    "name" text NOT NULL CHECK (btrim("name") <> ''),
    "description" text NOT NULL DEFAULT '',
    -- Responsible for the checklist; signs it off. Always set when added.
    "owner_id" uuid REFERENCES public."User"("user_id") ON DELETE SET NULL,
    "sort_order" double precision NOT NULL DEFAULT 0,
    "signed_off_at" timestamp with time zone,
    "signed_off_by" uuid REFERENCES public."User"("user_id") ON DELETE SET NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "created_by" uuid DEFAULT auth.uid() REFERENCES public."User"("user_id") ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS "workshop_checklist_session_idx" ON public."WorkshopChecklist" ("session_id", "sort_order");
CREATE INDEX IF NOT EXISTS "workshop_checklist_owner_idx" ON public."WorkshopChecklist" ("owner_id");

CREATE TABLE IF NOT EXISTS public."WorkshopChecklistStep" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "checklist_id" uuid NOT NULL REFERENCES public."WorkshopChecklist"("id") ON DELETE CASCADE,
    -- The heading it's under ("Machines"), and the group within that
    -- ("Laser"); '' for neither.
    "section" text NOT NULL DEFAULT '',
    "subsection" text NOT NULL DEFAULT '',
    "title" text NOT NULL CHECK (btrim("title") <> ''),
    "details" text NOT NULL DEFAULT '',
    "sort_order" double precision NOT NULL DEFAULT 0,
    -- Starts as the checklist's owner.
    "assignee_id" uuid REFERENCES public."User"("user_id") ON DELETE SET NULL,
    -- Who ticked it off, and when.
    "completed_at" timestamp with time zone,
    "completed_by" uuid REFERENCES public."User"("user_id") ON DELETE SET NULL,
    CONSTRAINT "WorkshopChecklistStep_completed_check" CHECK ("completed_at" IS NOT NULL OR "completed_by" IS NULL)
);

CREATE INDEX IF NOT EXISTS "workshop_checklist_step_checklist_idx" ON public."WorkshopChecklistStep" ("checklist_id", "sort_order");
CREATE INDEX IF NOT EXISTS "workshop_checklist_step_assignee_idx" ON public."WorkshopChecklistStep" ("assignee_id") WHERE "completed_at" IS NULL;

-- Which every-shop-session templates a session has been given, so one a lead
-- takes off stays off.
CREATE TABLE IF NOT EXISTS public."WorkshopSessionAutoChecklist" (
    "session_id" uuid NOT NULL REFERENCES public."WorkshopSession"("id") ON DELETE CASCADE,
    "template_id" uuid NOT NULL REFERENCES public."WorkshopChecklistTemplate"("id") ON DELETE CASCADE,
    PRIMARY KEY ("session_id", "template_id")
);

-- Whether someone can own a checklist or be given one of its steps: a member
-- or above in Workshop (observers can't tick anything off).
CREATE OR REPLACE FUNCTION public.workshop_can_do_checklists("p_user_id" uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM public."User" u
    WHERE u."user_id" = p_user_id AND NOT u."deactivated" AND u."workshop_role" IN ('member', 'lead', 'admin')
  );
$$;

-- ---------------------------------------------------------------------------
-- Writing templates
-- ---------------------------------------------------------------------------

-- Create a template (p_id null) or replace an existing one's name,
-- description, and steps. p_steps is a JSON array of
-- {"section", "subsection", "title", "details"}, in order.
-- p_every_shop_session null leaves that as it is. Returns the template's id.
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

-- Members and above archive and restore templates directly (and save them
-- through workshop_save_checklist_template). Either way, who made a template
-- stays, and who changed it last is recorded.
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

-- Add a copy of a template to a session, owned by p_owner_id, with every
-- step assigned to the owner. Leads and admins. Returns the checklist's id.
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

-- Who may change a checklist on a session:
-- * Leads and admins change its owner (to another member). Steps that were
--   assigned to the old owner go to the new one.
-- * The owner or an admin signs it off once every step is done, or undoes
--   the sign-off.
-- * Nothing else about it changes, and a signed-off checklist doesn't change
--   at all until the sign-off is undone.
CREATE OR REPLACE FUNCTION public.enforce_workshop_checklist() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  actor_id uuid := auth.uid();
  actor_role text := public.workshop_role();
  actor_runs_it boolean;
BEGIN
  IF actor_id IS NULL THEN
    RETURN NEW;
  END IF;
  actor_runs_it := actor_role = 'admin' OR actor_id = OLD."owner_id";

  NEW."id" := OLD."id";
  NEW."template_id" := OLD."template_id";
  NEW."session_id" := OLD."session_id";
  NEW."name" := OLD."name";
  NEW."description" := OLD."description";
  NEW."created_at" := OLD."created_at";
  NEW."created_by" := OLD."created_by";

  IF OLD."signed_off_at" IS NOT NULL AND NEW."signed_off_at" IS NOT NULL THEN
    RAISE EXCEPTION 'Undo the sign-off to change this checklist';
  END IF;

  IF OLD."signed_off_at" IS NOT NULL AND NEW."signed_off_at" IS NULL THEN
    -- Undoing the sign-off, and nothing else at the same time.
    IF NOT actor_runs_it THEN
      RAISE EXCEPTION 'Only the checklist''s owner or an admin undoes its sign-off';
    END IF;
    NEW."owner_id" := OLD."owner_id";
    NEW."sort_order" := OLD."sort_order";
    NEW."signed_off_by" := NULL;
    RETURN NEW;
  END IF;

  IF NEW."owner_id" IS DISTINCT FROM OLD."owner_id" THEN
    IF actor_role NOT IN ('lead', 'admin') THEN
      RAISE EXCEPTION 'Only leads and admins change a checklist''s owner';
    END IF;
    IF NEW."owner_id" IS NULL OR NOT public.workshop_can_do_checklists(NEW."owner_id") THEN
      RAISE EXCEPTION 'The owner has to be a Workshop member';
    END IF;
  END IF;

  IF NEW."sort_order" IS DISTINCT FROM OLD."sort_order" AND actor_role NOT IN ('lead', 'admin') THEN
    RAISE EXCEPTION 'Only leads and admins reorder a session''s checklists';
  END IF;

  IF NEW."signed_off_at" IS NOT NULL THEN
    -- Signing off, by whoever owned it before this change.
    IF NOT actor_runs_it THEN
      RAISE EXCEPTION 'Only the checklist''s owner or an admin signs it off';
    END IF;
    IF NEW."owner_id" IS DISTINCT FROM OLD."owner_id" THEN
      RAISE EXCEPTION 'Change the owner and sign off separately';
    END IF;
    IF EXISTS (SELECT 1 FROM public."WorkshopChecklistStep" WHERE "checklist_id" = OLD."id" AND "completed_at" IS NULL) THEN
      RAISE EXCEPTION 'Every step has to be done before the checklist is signed off';
    END IF;
    NEW."signed_off_at" := now();
    NEW."signed_off_by" := actor_id;
  ELSE
    NEW."signed_off_by" := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.workshop_checklist_owner_changed() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
  -- The new owner takes over the steps the old owner had (done ones keep who
  -- did them).
  UPDATE public."WorkshopChecklistStep" SET "assignee_id" = NEW."owner_id"
    WHERE "checklist_id" = NEW."id" AND "assignee_id" IS NOT DISTINCT FROM OLD."owner_id" AND "completed_at" IS NULL;
  RETURN NULL;
END;
$$;

-- Who may change a step:
-- * The checklist's owner or an admin assigns it to a member.
-- * Its assignee, the checklist's owner, or an admin ticks it off (who and
--   when are recorded here, not by the client) or unticks it.
-- * Nothing else about a step changes, and nothing changes once the
--   checklist is signed off.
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

CREATE TRIGGER "enforce_workshop_checklist_template" BEFORE UPDATE ON public."WorkshopChecklistTemplate"
    FOR EACH ROW EXECUTE FUNCTION public.enforce_workshop_checklist_template();
CREATE TRIGGER "enforce_workshop_checklist" BEFORE UPDATE ON public."WorkshopChecklist"
    FOR EACH ROW EXECUTE FUNCTION public.enforce_workshop_checklist();
CREATE TRIGGER "workshop_checklist_owner_changed" AFTER UPDATE OF "owner_id" ON public."WorkshopChecklist"
    FOR EACH ROW WHEN (NEW."owner_id" IS DISTINCT FROM OLD."owner_id")
    EXECUTE FUNCTION public.workshop_checklist_owner_changed();
CREATE TRIGGER "enforce_workshop_checklist_step" BEFORE UPDATE ON public."WorkshopChecklistStep"
    FOR EACH ROW EXECUTE FUNCTION public.enforce_workshop_checklist_step();

-- ---------------------------------------------------------------------------
-- Access
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION public.workshop_can_do_checklists(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workshop_can_do_checklists(uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.workshop_save_checklist_template(uuid, text, text, jsonb, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.workshop_save_checklist_template(uuid, text, text, jsonb, boolean) FROM anon;
GRANT EXECUTE ON FUNCTION public.workshop_save_checklist_template(uuid, text, text, jsonb, boolean) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.workshop_add_checklist(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.workshop_add_checklist(uuid, uuid, uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.workshop_add_checklist(uuid, uuid, uuid) TO authenticated, service_role;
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

ALTER TABLE public."WorkshopChecklistTemplate" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."WorkshopChecklistTemplateStep" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."WorkshopChecklist" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."WorkshopChecklistStep" ENABLE ROW LEVEL SECURITY;

-- People read everything and change only what the policies below allow; the
-- rest is written by the functions above.
GRANT SELECT, UPDATE ON public."WorkshopChecklistTemplate" TO authenticated;
GRANT SELECT ON public."WorkshopChecklistTemplateStep" TO authenticated;
GRANT SELECT, UPDATE, DELETE ON public."WorkshopChecklist" TO authenticated;
GRANT SELECT, UPDATE ON public."WorkshopChecklistStep" TO authenticated;
GRANT ALL ON public."WorkshopChecklistTemplate" TO service_role;
GRANT ALL ON public."WorkshopChecklistTemplateStep" TO service_role;
GRANT ALL ON public."WorkshopChecklist" TO service_role;
GRANT ALL ON public."WorkshopChecklistStep" TO service_role;

CREATE POLICY "Enable read access for Workshop" ON public."WorkshopChecklistTemplate" FOR SELECT TO authenticated USING ((SELECT public.has_app_access('workshop')));
CREATE POLICY "Enable read access for Workshop" ON public."WorkshopChecklistTemplateStep" FOR SELECT TO authenticated USING ((SELECT public.has_app_access('workshop')));
CREATE POLICY "Enable read access for Workshop" ON public."WorkshopChecklist" FOR SELECT TO authenticated USING ((SELECT public.has_app_access('workshop')));
CREATE POLICY "Enable read access for Workshop" ON public."WorkshopChecklistStep" FOR SELECT TO authenticated USING ((SELECT public.has_app_access('workshop')));

-- Templates: members and above archive and restore them.
CREATE POLICY "Enable update for members" ON public."WorkshopChecklistTemplate" FOR UPDATE TO authenticated
    USING ((SELECT public.workshop_role()) IN ('member', 'lead', 'admin'))
    WITH CHECK ((SELECT public.workshop_role()) IN ('member', 'lead', 'admin'));

-- Checklists and their steps: members and above (the triggers decide who
-- changes what). Leads and admins take a checklist off a session, unless it's
-- signed off.
CREATE POLICY "Enable update for members" ON public."WorkshopChecklist" FOR UPDATE TO authenticated
    USING ((SELECT public.workshop_role()) IN ('member', 'lead', 'admin'))
    WITH CHECK ((SELECT public.workshop_role()) IN ('member', 'lead', 'admin'));
CREATE POLICY "Enable delete for leads and admins" ON public."WorkshopChecklist" FOR DELETE TO authenticated
    USING ((SELECT public.workshop_role()) IN ('lead', 'admin') AND "signed_off_at" IS NULL);
CREATE POLICY "Enable update for members" ON public."WorkshopChecklistStep" FOR UPDATE TO authenticated
    USING ((SELECT public.workshop_role()) IN ('member', 'lead', 'admin'))
    WITH CHECK ((SELECT public.workshop_role()) IN ('member', 'lead', 'admin'));

-- ---------------------------------------------------------------------------
-- Diagnostics (see supabase/migrations/20261101120000_diagnostics_library.sql)
-- ---------------------------------------------------------------------------

-- The signed-in account's Diagnostics role ('pending' when there's none),
-- for the policies below.
CREATE OR REPLACE FUNCTION "public"."diagnostics_role"() RETURNS "text"
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
  SELECT COALESCE(
    (SELECT u."diagnostics_role" FROM "public"."User" u WHERE u."user_id" = auth.uid() AND NOT u."deactivated"),
    'pending'
  );
$$;

REVOKE ALL ON FUNCTION public.diagnostics_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.diagnostics_role() TO authenticated;
GRANT EXECUTE ON FUNCTION public.diagnostics_role() TO service_role;

-- ---------------------------------------------------------------------------
-- The library
-- ---------------------------------------------------------------------------

-- One row per item, the item itself kept whole in "body" as the app keeps
-- it on disk (apps/diagnostics/src/shared/library.ts). The app checks every
-- body it receives, so a bad one can't break it; the columns beside it are
-- for listing and for knowing what's changed.
CREATE TABLE IF NOT EXISTS public."DiagnosticsLibraryItem" (
    "id" uuid PRIMARY KEY,
    "kind" text NOT NULL CHECK ("kind" IN ('view', 'template', 'pipeline', 'mapping')),
    "name" text NOT NULL CHECK (btrim("name") <> ''),
    -- Saved for one robot's data only ("frc254"), or null for any.
    "robot" text,
    "body" jsonb NOT NULL CHECK (jsonb_typeof("body") = 'object'),
    -- When the item was last changed, on whichever computer it was changed.
    "changed_at" timestamp with time zone NOT NULL,
    "created_by" uuid DEFAULT auth.uid() REFERENCES public."User"("user_id") ON DELETE SET NULL,
    "updated_by" uuid DEFAULT auth.uid() REFERENCES public."User"("user_id") ON DELETE SET NULL,
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "diagnostics_library_kind_idx" ON public."DiagnosticsLibraryItem" ("kind");

-- Who made a row and when stay as they were; who last changed it is
-- whoever's signed in.
CREATE OR REPLACE FUNCTION "public"."enforce_diagnostics_library_item"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF auth.uid() IS NOT NULL THEN
      NEW."created_by" := auth.uid();
    END IF;
    NEW."created_at" := now();
  ELSE
    NEW."id" := OLD."id";
    NEW."created_by" := OLD."created_by";
    NEW."created_at" := OLD."created_at";
  END IF;
  IF auth.uid() IS NOT NULL THEN
    NEW."updated_by" := auth.uid();
  END IF;
  NEW."updated_at" := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER "enforce_diagnostics_library_item" BEFORE INSERT OR UPDATE ON public."DiagnosticsLibraryItem"
    FOR EACH ROW EXECUTE FUNCTION public.enforce_diagnostics_library_item();

ALTER TABLE public."DiagnosticsLibraryItem" ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public."DiagnosticsLibraryItem" TO authenticated, service_role;

-- Everyone in Diagnostics (observers included) can see the library;
-- members and above add to it and change it; leads and admins delete.
CREATE POLICY "Enable read access for Diagnostics" ON public."DiagnosticsLibraryItem" FOR SELECT TO authenticated
    USING ((SELECT public.has_app_access('diagnostics')));
CREATE POLICY "Enable insert for members" ON public."DiagnosticsLibraryItem" FOR INSERT TO authenticated
    WITH CHECK ((SELECT public.diagnostics_role()) IN ('member', 'lead', 'admin'));
CREATE POLICY "Enable update for members" ON public."DiagnosticsLibraryItem" FOR UPDATE TO authenticated
    USING ((SELECT public.diagnostics_role()) IN ('member', 'lead', 'admin'))
    WITH CHECK ((SELECT public.diagnostics_role()) IN ('member', 'lead', 'admin'));
CREATE POLICY "Enable delete for leads and admins" ON public."DiagnosticsLibraryItem" FOR DELETE TO authenticated
    USING ((SELECT public.diagnostics_role()) IN ('lead', 'admin'));



ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "service_role";






ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "service_role";






ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "service_role";

-- Workshop key dates on the schedule (see supabase/migrations/20261119120000_workshop_key_dates_and_shop_boss.sql)

-- ---------------------------------------------------------------------------
-- Key dates
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public."WorkshopKeyDate" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "title" text NOT NULL CHECK (btrim("title") <> ''),
    -- The days it covers, inclusive.
    "start_date" date NOT NULL,
    "end_date" date NOT NULL,
    "notes" text NOT NULL DEFAULT '',
    "created_at" timestamp with time zone NOT NULL DEFAULT now(),
    "created_by" uuid DEFAULT auth.uid() REFERENCES public."User"("user_id") ON DELETE SET NULL,
    CONSTRAINT "WorkshopKeyDate_range_check" CHECK ("end_date" >= "start_date")
);

CREATE INDEX IF NOT EXISTS "workshop_key_date_start_idx" ON public."WorkshopKeyDate" ("start_date");

ALTER TABLE public."WorkshopKeyDate" ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public."WorkshopKeyDate" TO authenticated, service_role;

CREATE POLICY "Enable read access for Workshop" ON public."WorkshopKeyDate" FOR SELECT TO authenticated USING ((SELECT public.has_app_access('workshop')));
CREATE POLICY "Enable insert for leads and admins" ON public."WorkshopKeyDate" FOR INSERT TO authenticated WITH CHECK ((SELECT public.workshop_role()) IN ('lead', 'admin'));
CREATE POLICY "Enable update for leads and admins" ON public."WorkshopKeyDate" FOR UPDATE TO authenticated USING ((SELECT public.workshop_role()) IN ('lead', 'admin')) WITH CHECK ((SELECT public.workshop_role()) IN ('lead', 'admin'));
CREATE POLICY "Enable delete for leads and admins" ON public."WorkshopKeyDate" FOR DELETE TO authenticated USING ((SELECT public.workshop_role()) IN ('lead', 'admin'));































