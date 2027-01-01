-- Align officer actions with manager job controls. Keep ownership and stale-claim checks.
do $patch$
declare
  target regprocedure;
  src text;
  actual_gate text;
  old_gate text := $old$actor_role is null or actor_role in ('supervisor','admin')
    or not tracker_private.has_dispatch_role('post')$old$;
  new_gate text := $new$actor_role is null or tracker_private.has_dispatch_role('post') is not true
    or (actor_role in ('supervisor','admin') and (
      public.operator_controls_enabled() is not true or not exists (
        select from public.staff s where s.id=auth.uid() and s.selected_profile='post'
      )))$new$;
  owner_gate text := 'or not tracker_private.owns_slot(job.creator,job.creator_session)';
  session_gate text := $own$or (actor_role in ('supervisor','admin') and
        (sid is null or job.creator_session is distinct from sid))$own$;
begin
  new_gate := replace(new_gate,chr(13),'');
  session_gate := replace(session_gate,chr(13),'');
  foreach target in array array['public.officer_request_action(bigint,text)'::regprocedure,
    'public.confirm_officer_response(bigint,text,timestamptz)'::regprocedure] loop
    src := replace(pg_get_functiondef(target),chr(13),'');
    if strpos(src,'job.creator is distinct from auth.uid()')=0 or strpos(src,owner_gate)=0 then
      raise exception 'Unexpected ownership check in %',target;
    end if;
    if strpos(src,new_gate)>0 and strpos(src,session_gate)>0 then continue; end if;
    actual_gate := substring(src from 'actor_role is null or actor_role in [^;]+?tracker_private[.]has_dispatch_role[(]''post''[)]');
    if actual_gate is null or regexp_replace(actual_gate,'[[:space:]]+',' ','g')<>regexp_replace(old_gate,'[[:space:]]+',' ','g') then raise exception 'Unexpected officer gate in %',target; end if;
    execute replace(replace(src,actual_gate,new_gate),owner_gate,owner_gate||chr(10)||'    '||session_gate);
  end loop;
end $patch$;
select 'Officer Help updated' as result;
