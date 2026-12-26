-- Jonas-only isolated candidate: do NOT run on production or deploy automatically.
-- Replacing the function preserves its existing signature, ACL, owner and role
-- semantics except that explicit grants no longer authorize inactive users.
-- Existing grant rows, account state, memberships, and financial data are untouched.
CREATE OR REPLACE FUNCTION public.user_may_access_branch(p_branch_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT
    public.is_pos_admin()
    OR EXISTS (
      SELECT 1
      FROM public.user_branch_access uba
      JOIN public.users u ON u.id = uba.user_id AND u.is_active = true
      WHERE uba.user_id = auth.uid()
        AND uba.branch_id = p_branch_id
    )
    OR EXISTS (
      SELECT 1
      FROM public.users u
      WHERE u.id = auth.uid()
        AND u.is_active = true
        AND u.branch_id = p_branch_id
    );
$function$;
