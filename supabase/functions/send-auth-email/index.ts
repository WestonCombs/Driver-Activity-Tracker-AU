import { Webhook } from 'npm:standardwebhooks@1.0.0'

type AuthUser = {
  id?: string
  email?: string
  new_email?: string
  user_metadata?: Record<string, unknown>
}

type EmailData = {
  email_action_type?: string
  token?: string
  token_hash?: string
  token_new?: string
  token_hash_new?: string
  redirect_to?: string
  site_url?: string
}

type AuthEmailEvent = { user: AuthUser; email_data: EmailData }
type EmailCopy = {subject: string; title: string; intro: string; button: string; detail: string}

const encoder = new TextEncoder()

function required(name: string): string {
  const value = Deno.env.get(name)?.trim()
  if (!value) throw new Error(`Missing ${name} configuration.`)
  return value
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]!)
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase()
}

async function digestEmail(email: string, pepper: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(pepper), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(normalizeEmail(email)))
  return [...new Uint8Array(signature)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

function verifyLink(baseUrl: string, tokenHash: string, type: string, redirectTo: string): string {
  const link = new URL('/auth/v1/verify', baseUrl)
  link.searchParams.set('token', tokenHash)
  link.searchParams.set('type', type)
  link.searchParams.set('redirect_to', redirectTo)
  return link.toString()
}

function recoveryLink(appUrl: string, tokenHash: string): string {
  const link = new URL(appUrl)
  link.hash = `recovery_token=${encodeURIComponent(tokenHash)}`
  return link.toString()
}

function emailCopy(action: string, name: string): EmailCopy {
  const safeName = escapeHtml(name || 'there')
  const copy: Record<string, Omit<EmailCopy, 'title'>> = {
    signup: {
      subject: 'Confirm your AU Dispatch Hub account',
      intro: `Hi ${safeName}, a staff account was requested for AU Dispatch Hub using this email address.`,
      button: 'Confirm my email',
      detail: 'After confirming, an administrator will review the roles requested during registration. You can sign in once your account is approved.'
    },
    recovery: {
      subject: 'Reset your AU Dispatch Hub password',
      intro: `Hi ${safeName}, we received a request to reset the password for your AU Dispatch Hub account.`,
      button: 'Choose a new password',
      detail: 'This link opens the password reset page. Your password will not change until you choose and save a new one.'
    },
    email_change: {
      subject: 'Confirm your new AU Dispatch Hub email address',
      intro: `Hi ${safeName}, a request was made to use this address for your AU Dispatch Hub sign-in.`,
      button: 'Confirm this email address',
      detail: 'Your current sign-in address remains active until you confirm this change. If you did not request it, ignore this email and your account will stay as it is.'
    },
    invite: {
      subject: 'Your AU Dispatch Hub staff invitation',
      intro: `Hi ${safeName}, you have been invited to join AU Dispatch Hub.`,
      button: 'Accept invitation',
      detail: 'Use this link to accept the invitation and finish setting up your account.'
    },
    magiclink: {
      subject: 'Your AU Dispatch Hub sign-in link',
      intro: `Hi ${safeName}, use this link to sign in to AU Dispatch Hub.`,
      button: 'Sign in to AU Dispatch Hub',
      detail: 'This sign-in link is for you and can only be used once.'
    },
    reauthentication: {
      subject: 'Verify your AU Dispatch Hub account',
      intro: `Hi ${safeName}, we need to verify it is you before continuing with a sensitive account change.`,
      button: 'Verify my account',
      detail: 'Enter the verification code shown below in AU Dispatch Hub if the link does not work.'
    },
    password_changed_notification: {
      subject: 'Your AU Dispatch Hub password was changed',
      intro: `Hi ${safeName}, the password for your AU Dispatch Hub account was changed.`,
      button: 'Open AU Dispatch Hub',
      detail: 'If you did not make this change, use Forgot password to secure your account and contact your administrator.'
    },
    email_changed_notification: {
      subject: 'Your AU Dispatch Hub email address was changed',
      intro: `Hi ${safeName}, the sign-in email address for your AU Dispatch Hub account was changed.`,
      button: 'Open AU Dispatch Hub',
      detail: 'If you did not make this change, contact your administrator as soon as possible.'
    },
    identity_linked_notification: {
      subject: 'A sign-in method was added to AU Dispatch Hub',
      intro: `Hi ${safeName}, a new sign-in method was linked to your AU Dispatch Hub account.`,
      button: 'Open AU Dispatch Hub',
      detail: 'If you did not add this sign-in method, contact your administrator.'
    },
    identity_unlinked_notification: {
      subject: 'A sign-in method was removed from AU Dispatch Hub',
      intro: `Hi ${safeName}, a sign-in method was removed from your AU Dispatch Hub account.`,
      button: 'Open AU Dispatch Hub',
      detail: 'If you did not remove this sign-in method, contact your administrator.'
    },
    mfa_factor_enrolled_notification: {
      subject: 'A verification method was added to AU Dispatch Hub',
      intro: `Hi ${safeName}, a verification method was added to your AU Dispatch Hub account.`,
      button: 'Open AU Dispatch Hub',
      detail: 'If you did not add this verification method, contact your administrator.'
    },
    mfa_factor_unenrolled_notification: {
      subject: 'A verification method was removed from AU Dispatch Hub',
      intro: `Hi ${safeName}, a verification method was removed from your AU Dispatch Hub account.`,
      button: 'Open AU Dispatch Hub',
      detail: 'If you did not remove this verification method, contact your administrator.'
    }
  }
  const item = copy[action]
  if (!item) throw new Error(`Unsupported Auth email action: ${action || 'unknown'}`)
  return {title: item.subject.replace(/^.*?AU Dispatch Hub\s*/, ''), ...item}
}

function renderEmail(action: string, name: string, email: string, url: string, token?: string): {subject: string; htmlContent: string; textContent: string} {
  const copy = emailCopy(action, name)
  const safeEmail = escapeHtml(email)
  const safeUrl = escapeHtml(url)
  const code = token ? `<p style="margin:24px 0 0;color:#536275">Or enter this code in AU Dispatch Hub: <strong style="letter-spacing:3px">${escapeHtml(token)}</strong></p>` : ''
  const htmlContent = `<!doctype html><html><body style="margin:0;background:#f2f5f8;font-family:Arial,sans-serif;color:#152333"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 12px"><tr><td align="center"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#fff;border-radius:12px;overflow:hidden"><tr><td style="background:#123456;padding:22px 30px;color:#fff;font-size:19px;font-weight:bold">AU Dispatch Hub</td></tr><tr><td style="padding:32px 30px"><h1 style="font-size:24px;margin:0 0 18px">${escapeHtml(copy.title)}</h1><p style="line-height:1.6">${copy.intro}</p><p style="line-height:1.6">Account: <strong>${safeEmail}</strong></p><p style="margin:28px 0"><a href="${safeUrl}" style="display:inline-block;background:#087b70;color:#fff;text-decoration:none;font-weight:bold;padding:13px 20px;border-radius:6px">${escapeHtml(copy.button)}</a></p><p style="line-height:1.6;color:#536275">${copy.detail}</p>${code}<p style="margin-top:26px;font-size:13px;line-height:1.5;color:#687789">If the button does not work, copy this link into your browser:<br><a href="${safeUrl}" style="color:#087b70;overflow-wrap:anywhere">${safeUrl}</a></p><p style="margin-top:24px;font-size:13px;color:#687789">If you did not request this, no action is needed. You can ignore this email.</p></td></tr></table><p style="font-size:12px;color:#768394">AU Dispatch Hub account services</p></td></tr></table></body></html>`
  const textContent = `${copy.subject}\n\n${copy.intro}\n\nAccount: ${email}\n\n${copy.detail}\n\n${copy.button}: ${url}${token ? `\n\nVerification code: ${token}` : ''}\n\nIf you did not request this, no action is needed. You can ignore this email.\n\nAU Dispatch Hub account services.`
  return {subject: copy.subject, htmlContent, textContent}
}

async function sendBrevo(to: string, message: ReturnType<typeof renderEmail>): Promise<void> {
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {'api-key': required('BREVO_API_KEY'), 'content-type': 'application/json', accept: 'application/json'},
    body: JSON.stringify({
      sender: {name: Deno.env.get('BREVO_SENDER_NAME')?.trim() || 'AU Dispatch Hub', email: required('BREVO_SENDER_EMAIL')},
      to: [{email: to}],
      subject: message.subject,
      htmlContent: message.htmlContent,
      textContent: message.textContent,
      tags: ['au-dispatch-hub', 'auth']
    })
  })
  if (!response.ok) throw new Error(`Brevo rejected the Auth email (${response.status}).`)
}

async function consumeQuota(accountId: string | undefined, email: string): Promise<boolean> {
  const baseUrl = required('SUPABASE_URL').replace(/\/$/, '')
  const serviceKey = required('SUPABASE_SERVICE_ROLE_KEY')
  const emailDigest = await digestEmail(email, required('AUTH_EMAIL_RATE_LIMIT_PEPPER'))
  const response = await fetch(`${baseUrl}/rest/v1/rpc/consume_auth_email_quota`, {
    method: 'POST',
    headers: {'apikey': serviceKey, authorization: `Bearer ${serviceKey}`, 'content-type': 'application/json'},
    body: JSON.stringify({p_account_id: accountId ?? null, p_email_digest: emailDigest})
  })
  if (!response.ok) throw new Error('Could not verify the Auth email sending limit.')
  return await response.json() === true
}

function outgoingEmails(event: AuthEmailEvent, projectUrl: string): Array<{to: string; action: string; tokenHash: string; token?: string; type: string; redirectTo: string}> {
  const {user, email_data: data} = event
  const action = data.email_action_type ?? ''
  const redirectTo = data.redirect_to || data.site_url || required('AUTH_APP_URL')
  if (action.endsWith('_notification')) {
    if (!user.email) throw new Error('Auth notification is missing its recipient.')
    return [{to: user.email, action, tokenHash: '', type: action, redirectTo: required('AUTH_APP_URL')}]
  }
  if (action === 'email_change' && user.new_email && data.token_hash && data.token_hash_new) {
    // Supabase's field mapping is legacy: token_hash_new belongs to user.email.
    return [
      {to: user.email || '', action, tokenHash: data.token_hash_new, token: data.token, type: action, redirectTo},
      {to: user.new_email, action, tokenHash: data.token_hash, token: data.token_new, type: action, redirectTo}
    ]
  }
  const to = action === 'email_change' ? user.new_email : user.email
  const tokenHash = data.token_hash
  if (!to || !tokenHash) throw new Error('Auth email event is missing its recipient or confirmation token.')
  return [{to, action, tokenHash, token: data.token ?? data.token_new, type: action, redirectTo}]
}

Deno.serve(async request => {
  if (request.method !== 'POST') return new Response('Method not allowed.', {status: 405})
  try {
    const body = await request.text()
    const secret = required('SEND_EMAIL_HOOK_SECRET').replace(/^v1,whsec_/, '')
    const event = new Webhook(secret).verify(body, Object.fromEntries(request.headers)) as AuthEmailEvent
    const projectUrl = required('SUPABASE_URL')
    const messages = outgoingEmails(event, projectUrl)
    for (const item of messages) {
      if (!item.to) throw new Error('Auth email event is missing its recipient.')
      if (!await consumeQuota(event.user.id, item.to)) {
        return Response.json({error: 'You have requested three account emails in the last 30 minutes. Please wait before requesting another.'}, {status: 429})
      }
      const url = item.action === 'recovery'
        ? recoveryLink(item.redirectTo, item.tokenHash)
        : item.action.endsWith('_notification')
          ? item.redirectTo
          : verifyLink(projectUrl, item.tokenHash, item.type, item.redirectTo)
      const displayName = String(event.user.user_metadata?.nickname || event.user.user_metadata?.first_name || '').trim()
      await sendBrevo(item.to, renderEmail(item.action, displayName, item.to, url, item.token))
    }
    return Response.json({})
  } catch (error) {
    console.error('AU Dispatch Hub Auth email hook failed:', error instanceof Error ? error.message : 'Unknown error')
    return Response.json({error: 'The account email could not be sent. Please try again later.'}, {status: 500})
  }
})
