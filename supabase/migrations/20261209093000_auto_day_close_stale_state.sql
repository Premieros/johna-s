-- Recover fixed-time state stuck on an already closed date without changing snapshots or shifts.
CREATE OR REPLACE FUNCTION private.run_due_business_day_closes()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_branch record;
  v_state jsonb;
  v_state_date date;
  v_last_close date;
  v_candidate date;
  v_cutoff timestamptz;
  v_report jsonb;
  v_next_date date;
  v_close_id uuid;
  v_closed_count integer := 0;
  v_errors jsonb := '[]'::jsonb;
  v_closed jsonb := '[]'::jsonb;
BEGIN
  FOR v_branch IN
    SELECT b.id AS branch_id
    FROM public.branches b
    JOIN public.branch_settings bs ON bs.branch_id=b.id
    WHERE COALESCE(bs.business_day_mode,'fixed_time')='fixed_time'
    ORDER BY b.id
  LOOP
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended('auto_business_day_close:'||v_branch.branch_id::text,0));

      v_state:=public._ensure_business_day_state(v_branch.branch_id);
      v_state_date:=NULLIF(v_state->>'business_date','')::date;

      SELECT max(dc.business_date)
      INTO v_last_close
      FROM public.daily_closes dc
      WHERE dc.branch_id=v_branch.branch_id
        AND dc.status='closed';

      -- An already closed state may survive a legacy/manual premature close.
      -- Advance only across recorded closed dates whose configured cutoff has
      -- actually elapsed. Never skip a missing day or advance into the future.
      WHILE v_state_date IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.daily_closes dc
        WHERE dc.branch_id=v_branch.branch_id AND dc.business_date=v_state_date
          AND dc.status='closed'
      ) LOOP
        v_cutoff:=private.business_day_fixed_cutoff(v_branch.branch_id,v_state_date);
        EXIT WHEN v_cutoff IS NULL OR now()<v_cutoff;
        v_state_date:=v_state_date+1;
        UPDATE public.business_day_state
        SET business_date=v_state_date, started_at=v_cutoff, updated_at=now()
        WHERE branch_id=v_branch.branch_id;
      END LOOP;

      v_candidate:=COALESCE(v_last_close+1,v_state_date);

      WHILE v_candidate IS NOT NULL
        AND v_state_date IS NOT NULL
        AND v_candidate<=v_state_date
      LOOP
        v_cutoff:=private.business_day_fixed_cutoff(v_branch.branch_id,v_candidate);
        EXIT WHEN v_cutoff IS NULL OR now()<v_cutoff;

        IF EXISTS (
          SELECT 1
          FROM public.daily_closes dc
          WHERE dc.branch_id=v_branch.branch_id
            AND dc.business_date=v_candidate
        ) THEN
          v_candidate:=v_candidate+1;
          CONTINUE;
        END IF;

        -- When closing the currently active state, advance it first at the exact
        -- configured cutoff. The function call is transactional; any later error
        -- rolls the state change back with the snapshot insert.
        IF v_state_date=v_candidate THEN
          v_next_date:=public._next_unclosed_business_date(
            v_branch.branch_id,
            v_candidate+1
          );

          UPDATE public.business_day_state
          SET business_date=v_next_date,
              started_at=v_cutoff,
              updated_at=now()
          WHERE branch_id=v_branch.branch_id;

          v_state_date:=v_next_date;
        END IF;

        v_report:=private.normalize_day_close_cash(
          public._build_day_closing_report(v_branch.branch_id,v_candidate),
          v_branch.branch_id
        );

        INSERT INTO public.daily_closes(
          branch_id,
          business_date,
          status,
          closed_at,
          closed_by,
          report_snapshot
        )
        VALUES(
          v_branch.branch_id,
          v_candidate,
          'closed',
          v_cutoff,
          NULL,
          v_report
        )
        ON CONFLICT DO NOTHING
        RETURNING id INTO v_close_id;

        IF v_close_id IS NOT NULL THEN
          v_closed_count:=v_closed_count+1;
          v_closed:=v_closed || jsonb_build_array(jsonb_build_object(
            'branch_id',v_branch.branch_id,
            'business_date',v_candidate,
            'closed_at',v_cutoff,
            'daily_close_id',v_close_id
          ));
        END IF;

        v_close_id:=NULL;
        v_candidate:=v_candidate+1;
      END LOOP;
    EXCEPTION WHEN OTHERS THEN
      v_errors:=v_errors || jsonb_build_array(jsonb_build_object(
        'branch_id',v_branch.branch_id,
        'error',SQLERRM,
        'sqlstate',SQLSTATE
      ));
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'success',jsonb_array_length(v_errors)=0,
    'closed_count',v_closed_count,
    'closed',v_closed,
    'errors',v_errors,
    'checked_at',now()
  );
END;
$function$;
