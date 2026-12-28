begin;

alter table public.job_options add column sort_position bigint;

create function public.reorder_job_options(
  p_category text, p_current_ids bigint[], p_ordered_ids bigint[]
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  current_ids bigint[];
begin
  if coalesce(public.staff_role(), '') not in ('supervisor', 'admin') then
    raise exception 'Only supervisors and admins can reorder options.' using errcode = '42501';
  end if;
  if p_category is null or p_category not in ('service', 'action', 'location', 'supervisor_action') then
    raise exception 'Invalid option category.';
  end if;

  lock table public.job_options in share row exclusive mode;
  select coalesce(array_agg(id order by sort_position nulls last, id), '{}'::bigint[])
    into current_ids
    from public.job_options where category = p_category;
  if current_ids is distinct from p_current_ids then
    raise exception 'The option list changed. Review the refreshed list and try again.';
  end if;
  if p_ordered_ids is null or
    array(select id from unnest(p_ordered_ids) as requested(id) order by id)
    is distinct from array(select id from unnest(current_ids) as existing(id) order by id)
  then
    raise exception 'The new order must contain every option in the category exactly once.';
  end if;

  update public.job_options as options
    set sort_position = requested.position
    from unnest(p_ordered_ids) with ordinality as requested(id, position)
    where options.id = requested.id and options.category = p_category
      and options.sort_position is distinct from requested.position;
end;
$$;

revoke execute on function public.reorder_job_options(text, bigint[], bigint[]) from public, anon;
grant execute on function public.reorder_job_options(text, bigint[], bigint[]) to authenticated;

commit;
