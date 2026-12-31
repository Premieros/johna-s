-- Review eligibility only. No period seal, no balance or financial mutations.
BEGIN;
CREATE FUNCTION public.can_review_fiscal_period(p_branch_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
 SELECT COALESCE(
  auth.uid() IS NOT NULL
  AND EXISTS (
   SELECT 1 FROM public.users u
   JOIN public.branches primary_branch ON primary_branch.id=u.branch_id
   JOIN public.branches target_branch ON target_branch.id=p_branch_id
   JOIN public.organizations o ON o.id=target_branch.organization_id
   JOIN public.organization_members m ON m.organization_id=o.id AND m.user_id=u.id
   WHERE u.id=auth.uid() AND u.is_active AND u.role='owner'
     AND target_branch.is_active AND o.is_active
     AND primary_branch.organization_id=target_branch.organization_id
     AND m.is_active AND m.membership_role='owner'
  )
  AND public.user_may_access_branch(p_branch_id)
  AND public.can_permission('history.unlimited')
  AND public.can_permission('reports.financial')
  AND public.can_permission('accounts.view')
  AND public.can_permission('accounting.reconciliation.manage'),false);
$function$;
REVOKE ALL ON FUNCTION public.can_review_fiscal_period(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.can_review_fiscal_period(uuid) TO authenticated;
COMMIT;
