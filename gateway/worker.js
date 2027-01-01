const methods = new Map([
  ['jobs', ['GET', 'HEAD']],
  ['job_options', ['GET', 'POST', 'PATCH', 'DELETE']],
  ['rpc/reorder_job_options', ['POST']],
  ['tracker_audit', ['GET']],
  ['tracker_blocks', ['GET']],
  ['rpc/tracker_session', ['POST']],
  ['rpc/account_status', ['POST']],
  ['rpc/check_in_shift', ['POST']],
  ['rpc/report_shift_alerts', ['POST']],
  ['rpc/my_shift_status', ['POST']],
  ['rpc/stop_shift_alerts', ['POST']],
  ['rpc/shift_alert_summary', ['POST']],
  ['rpc/record_shift_presence', ['POST']],
  ['rpc/current_shift_roster', ['POST']],
  ['rpc/staff_directory', ['POST']],
  ['rpc/manage_staff', ['POST']],
  ['rpc/select_dispatch_post', ['POST']],
  ['rpc/request_tracker_role', ['POST']],
  ['rpc/tracker_role_requests', ['POST']],
  ['rpc/approve_tracker_role', ['POST']],
  ['rpc/deny_tracker_role', ['POST']],
  ['rpc/tracker_profile', ['POST']],
  ['rpc/update_tracker_profile', ['POST']],
  ['rpc/update_dispatch_display', ['POST']],
  ['rpc/save_dispatch_profile', ['POST']],
  ['rpc/delete_tracker_account', ['POST']],
  ['rpc/staff_role', ['POST']],
  ['rpc/operator_controls_enabled', ['POST']],
  ['rpc/create_job', ['POST']],
  ['rpc/delete_unfinished_job', ['POST']],
  ['rpc/start_supervisor_activity', ['POST']],
  ['rpc/start_transport', ['POST']],
  ['rpc/transport_notes', ['POST']],
  ['rpc/dispatch_messenger', ['POST']],
  ['rpc/finish_supervisor_activity', ['POST']],
  ['rpc/claim_job', ['POST']],
  ['rpc/update_dispatch_slot', ['POST']],
  ['rpc/request_driver_assistance', ['POST']],
  ['rpc/request_supervisor_support', ['POST']],
  ['rpc/officer_request_action', ['POST']],
  ['rpc/confirm_officer_response', ['POST']],
  ['rpc/finish_job', ['POST']],
  ['rpc/finish_job_with_comment', ['POST']],
  ['rpc/comment_on_job', ['POST']],
  ['rpc/job_comments', ['POST']],
  ['rpc/dispatch_message_alerts', ['POST']],
  ['rpc/dispatch_request_alerts', ['POST']],
  ['rpc/dispatch_communicate_unread', ['POST']],
  ['rpc/dispatch_push_preferences', ['POST']],
  ['rpc/save_dispatch_push', ['POST']],
  ['rpc/remove_dispatch_push', ['POST']],
  ['rpc/send_dispatch_message', ['POST']],
  ['rpc/read_job_messages', ['POST']],
  ['rpc/tracker_add_block', ['POST']],
  ['rpc/tracker_lift_block', ['POST']]
]);
const forwardedHeaders = ['authorization', 'apikey', 'accept', 'content-type', 'prefer', 'range', 'range-unit'];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    if (!env.APP_ORIGIN || origin !== env.APP_ORIGIN) return new Response(null, {status: 403});
    const headers = new Headers({
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Expose-Headers': 'Content-Range, Range-Unit',
      'Cache-Control': 'no-store',
      'Vary': 'Origin'
    });
    const respond = (message, status) => Response.json({message}, {status, headers});
    const route = url.pathname.startsWith('/rest/v1/') && url.pathname.slice('/rest/v1/'.length);
    if (!methods.has(route)) return respond('Unknown tracker endpoint.', 404);
    const allowed = methods.get(route);
    if (request.method === 'OPTIONS') {
      headers.set('Access-Control-Allow-Methods', allowed.join(', '));
      headers.set('Access-Control-Allow-Headers',
        [...forwardedHeaders, 'accept-profile', 'content-profile', 'x-client-info'].join(', '));
      return new Response(null, {status: 204, headers});
    }
    if (!allowed.includes(request.method)) return respond('Method not allowed.', 405);
    const ip = request.headers.get('CF-Connecting-IP');
    if (!request.cf || !ip || !env.GATEWAY_SECRET || !env.SUPABASE_URL) {
      return respond('Tracker gateway is unavailable.', 503);
    }
    const upstream = new URL(url.pathname + url.search, env.SUPABASE_URL);
    const upstreamHeaders = new Headers();
    for (const name of forwardedHeaders) {
      if (request.headers.has(name)) upstreamHeaders.set(name, request.headers.get(name));
    }
    upstreamHeaders.set('x-tracker-gateway', env.GATEWAY_SECRET);
    upstreamHeaders.set('x-tracker-ip', ip);
    try {
      const response = await fetch(upstream, {
        method: request.method, headers: upstreamHeaders, body: request.body, redirect: 'manual'
      });
      if (response.status >= 300 && response.status < 400) return respond('Unexpected tracker gateway response.', 502);
      for (const name of ['Content-Type', 'Content-Range', 'Range-Unit']) {
        if (response.headers.has(name)) headers.set(name, response.headers.get(name));
      }
      return new Response(response.body, {status: response.status, headers});
    } catch {
      return respond('Could not reach Supabase.', 502);
    }
  }
};
