'use server'

import { createHmac, timingSafeEqual } from 'crypto'
import { isIP } from 'net'
import { createServiceClient } from '@/lib/supabase/server'
import { headers } from 'next/headers'
import { CONSENT_STATEMENT, CONSENT_STATEMENT_VERSION } from '@/lib/validations/prescreen'

const FORM_VERSION = '3.0'

// Completed intakes allowed per IP address inside the window. Generous on
// purpose: a real person (or a referral partner entering several clients)
// should never hit it, only a script.
const RATE_LIMIT_WINDOW_SECONDS = 10 * 60
const RATE_LIMIT_MAX = 6
// If the visitor's IP address can't be read, all such submissions share one
// larger allowance rather than going unlimited.
const RATE_LIMIT_MAX_UNKNOWN_IP = 30

// Step-one partial saves allowed per IP address (per server instance).
const PARTIAL_LIMIT_WINDOW_MS = 10 * 60 * 1000
const PARTIAL_LIMIT_MAX = 10
const recentPartialSaves = new Map<string, number[]>()

type ServiceClient = Awaited<ReturnType<typeof createServiceClient>>

// ── Input cleaning ──
// Nothing here rejects a submission. Values are trimmed, capped in length and
// limited to the fields the form really has, so an intake is never lost
// because of an odd value.

function str(value: unknown, max = 500): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, max) : null
}

function strList(value: unknown, maxItems = 25, maxLength = 120): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().slice(0, maxLength))
    .filter(Boolean)
    .slice(0, maxItems)
}

// The form sends MM/DD/YYYY. Anything else is stored as "no date" rather than
// making the whole save fail.
function dobToIso(value: unknown): string | null {
  const raw = str(value, 20)
  if (!raw) return null
  const match = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
  if (!match) return null
  const month = Number(match[1])
  const day = Number(match[2])
  const year = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1900 || year > 2100) return null
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  return `${match[3]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

// Prefer the headers the hosting platform sets itself and a visitor cannot
// override, and only accept a value that is a real IP address.
async function getClientIp(): Promise<string> {
  const headersList = await headers()
  const candidates = [
    headersList.get('x-vercel-forwarded-for'),
    headersList.get('x-real-ip'),
    headersList.get('x-forwarded-for'),
  ]
  for (const value of candidates) {
    const first = value?.split(',')[0]?.trim()
    if (first && isIP(first)) return first
  }
  return 'unknown'
}

// ── Partial-lead token ──
// After step one the browser gets "<lead id>.<signature>" instead of a bare
// lead id. Only a token this server signed can be used to update a lead, so a
// visitor cannot overwrite someone else's record by sending its id.

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function signLeadId(leadId: string): string {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!key) throw new Error('Cannot sign lead token: server key is not configured')
  return createHmac('sha256', key)
    .update(`partial-lead:${leadId}`)
    .digest('hex')
}

function makeLeadToken(leadId: string): string {
  return `${leadId}.${signLeadId(leadId)}`
}

function readLeadToken(token: unknown): string | null {
  if (typeof token !== 'string' || !process.env.SUPABASE_SERVICE_ROLE_KEY) return null
  const [leadId, signature, ...rest] = token.split('.')
  if (!leadId || !signature || rest.length > 0 || !UUID_PATTERN.test(leadId)) return null
  const expected = Buffer.from(signLeadId(leadId))
  const given = Buffer.from(signature)
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null
  return leadId
}

// ── Rate limits ──

// Counts completed intakes from this IP address. If the check itself fails we
// let the submission through: a real intake must never be blocked by it.
async function checkRateLimit(supabase: ServiceClient, ip: string): Promise<boolean> {
  const limit = ip === 'unknown' ? RATE_LIMIT_MAX_UNKNOWN_IP : RATE_LIMIT_MAX
  const windowStart = new Date(Date.now() - RATE_LIMIT_WINDOW_SECONDS * 1000).toISOString()

  const { count, error } = await supabase
    .from('intake_forms')
    .select('id', { count: 'exact', head: true })
    .eq('prescreen_json->>consentIp', ip)
    .gte('created_at', windowStart)

  if (error) {
    console.error('Intake rate limit check failed:', error.message)
    return true
  }

  return (count ?? 0) < limit
}

function partialSaveLimited(ip: string): boolean {
  const now = Date.now()
  const hits = (recentPartialSaves.get(ip) || []).filter((t) => now - t < PARTIAL_LIMIT_WINDOW_MS)
  if (hits.length >= PARTIAL_LIMIT_MAX) {
    recentPartialSaves.set(ip, hits)
    return true
  }
  recentPartialSaves.set(ip, [...hits, now])
  return false
}

async function sendStaffNotification(leadId: string) {
  if (!process.env.SENDGRID_API_KEY) {
    console.warn('SENDGRID_API_KEY not set — skipping email notification')
    return
  }

  const sgMail = (await import('@sendgrid/mail')).default
  sgMail.setApiKey(process.env.SENDGRID_API_KEY)

  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || 'https://www.walkwaytohealing.com'
  const dashboardLink = `${siteUrl}/dashboard/leads/${leadId}`
  const from = process.env.NOTIFICATION_FROM || 'info@legacylinqdigital.com'
  const toList = (process.env.NOTIFICATION_TO || '').split(',').map(e => e.trim()).filter(Boolean)

  if (toList.length === 0) {
    console.warn('NOTIFICATION_TO not set — skipping email notification')
    return
  }

  const html = `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 500px; margin: 0 auto; padding: 20px;">
  <h2 style="color: #1B6B5A; margin-bottom: 16px;">New Intake Submitted</h2>
  <p style="color: #44403C; line-height: 1.6;">A new intake has been submitted and is ready for review.</p>
  <p style="background: #F0F9F6; border-left: 4px solid #1B6B5A; padding: 12px 16px; border-radius: 4px; color: #44403C; font-size: 14px;">
    To protect patient privacy, no personal information is included in this email.
  </p>
  <p style="margin: 24px 0;">
    <a href="${dashboardLink}" style="display: inline-block; background: #1B6B5A; color: white; padding: 14px 28px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 15px;">
      View Lead in Dashboard
    </a>
  </p>
  <p style="color: #A8A29E; font-size: 13px; line-height: 1.5;">
    This link requires staff login. Do not forward this email.<br/>
    Walkway to Healing &mdash; Confidential
  </p>
</div>`

  try {
    await sgMail.send({
      to: toList,
      from,
      subject: 'New Intake Submitted — Walkway to Healing',
      text: `A new intake has been submitted. Log in to review: ${dashboardLink}`,
      html,
    })
  } catch (err) {
    console.error('SendGrid notification failed:', err)
  }
}

// Save partial lead after Step 1 so we capture contact info even if they abandon
export async function savePartialLead(
  data: Record<string, unknown>
): Promise<{ success: boolean; leadId?: string; error?: string }> {
  try {
    const ip = await getClientIp()
    if (partialSaveLimited(ip)) {
      // The form carries on without a partial save; the full submit still works.
      return { success: false, error: 'Failed to save progress' }
    }

    const supabase = await createServiceClient()

    const leadValues = {
      full_name: str(data.fullName, 200) || 'Unknown',
      dob: dobToIso(data.dateOfBirth),
      phone: str(data.phone, 40),
      county: str(data.county, 80),
      gender_identity: str(data.genderIdentity, 80),
      referral_source: strList(data.referralSources).join(', ') || null,
      referral_center: str(data.referralCenter, 200),
      ready_now: data.readyNow === 'yes',
      status: 'new',
      source: 'website-partial',
    }

    // Only a token we issued can point at an existing lead, and only while
    // that lead is still an unfinished partial.
    const existingLeadId = readLeadToken(data._partialLeadId)

    if (existingLeadId) {
      const { data: updated } = await supabase
        .from('leads')
        .update({ ...leadValues, updated_at: new Date().toISOString() } as never)
        .eq('id', existingLeadId)
        .eq('source', 'website-partial')
        .select('id')

      if (updated && updated.length > 0) {
        return { success: true, leadId: makeLeadToken(existingLeadId) }
      }
    }

    const { data: leadRaw, error } = await supabase
      .from('leads')
      .insert(leadValues as never)
      .select('id')
      .single()

    if (error) {
      console.error('Partial lead save error:', error.message)
      return { success: false, error: 'Failed to save progress' }
    }

    return { success: true, leadId: makeLeadToken((leadRaw as { id: string }).id) }
  } catch (err) {
    console.error('Partial lead save error:', err instanceof Error ? err.message : 'unknown error')
    return { success: false, error: 'Failed to save progress' }
  }
}

interface SubmitData {
  fullName: string
  dateOfBirth?: string
  phone?: string
  county?: string
  genderIdentity?: string
  referralSources?: string[]
  referralCenter?: string
  readyNow?: string
  drugsAbusing?: string[]
  lastUseDate?: string
  medicationsPrescribed?: string
  maintenanceClinic?: string
  insuranceTypes?: string[]
  diagnosis?: string
  needsDetoxReferral?: string
  needsHousingReferral?: string
  historySeizures?: string
  mobilityIssues?: string
  mobilityDescription?: string
  hasOpenWounds?: string
  woundsSelfTreatable?: string
  pregnant?: string
  sexOffender?: string
  courtApptNext30?: string
  courtApptDetails?: string
  anythingElse?: string
  consentGiven: boolean
  signatureName: string
  _partialLeadId?: string
}

export async function submitPrescreen(
  data: SubmitData
): Promise<{ success: boolean; error?: string }> {
  const ip = await getClientIp()

  if (data.consentGiven !== true) {
    return { success: false, error: 'Consent is required to submit.' }
  }

  try {
    const supabase = await createServiceClient()

    const allowed = await checkRateLimit(supabase, ip)
    if (!allowed) {
      return {
        success: false,
        error: 'Too many submissions. Please wait a few minutes before trying again.',
      }
    }

    const fullName = str(data.fullName, 200) || 'Unknown'
    const dobIso = dobToIso(data.dateOfBirth)
    const phone = str(data.phone, 40)
    const county = str(data.county, 80)
    const genderIdentity = str(data.genderIdentity, 80)
    const referralSources = strList(data.referralSources)
    const referralCenter = str(data.referralCenter, 200)
    const drugsAbusing = strList(data.drugsAbusing)
    const lastUseDate = str(data.lastUseDate, 100)
    const medicationsPrescribed = str(data.medicationsPrescribed, 2000)
    const maintenanceClinic = str(data.maintenanceClinic, 300)
    const insuranceTypes = strList(data.insuranceTypes)
    const diagnosis = str(data.diagnosis, 2000)
    const mobilityDescription = str(data.mobilityDescription, 2000)
    const woundsSelfTreatable = str(data.woundsSelfTreatable, 300)
    const pregnant = str(data.pregnant, 10)
    const courtApptDetails = str(data.courtApptDetails, 2000)
    const anythingElse = str(data.anythingElse, 5000)
    const signatureName = str(data.signatureName, 200)
    const consentTimestamp = new Date().toISOString()

    const leadValues = {
      full_name: fullName,
      dob: dobIso,
      phone,
      county,
      gender_identity: genderIdentity,
      primary_drug: drugsAbusing[0] ?? null,
      drugs_abusing: drugsAbusing,
      last_use_date: lastUseDate,
      insurance_type: insuranceTypes.join(', ') || null,
      diagnosis,
      medications_prescribed: medicationsPrescribed,
      maintenance_clinic: maintenanceClinic,
      needs_detox_referral: data.needsDetoxReferral === 'yes',
      needs_housing_referral: data.needsHousingReferral === 'yes',
      history_seizures: data.historySeizures === 'yes',
      mobility_issues: data.mobilityIssues === 'yes',
      has_open_wounds: data.hasOpenWounds === 'yes',
      pregnant,
      sex_offender: data.sexOffender === 'yes',
      court_appt_next_30: data.courtApptNext30 === 'yes',
      court_appt_details: courtApptDetails,
      referral_source: referralSources.join(', ') || null,
      referral_center: referralCenter,
      ready_now: data.readyNow === 'yes',
      status: 'new',
      source: 'website',
      updated_at: new Date().toISOString(),
    }

    let leadId: string | null = null

    // Finish the partial lead this browser started, if its token is genuine
    // and the lead is still an unfinished partial. Once a lead is completed
    // its token stops working; anything else becomes a new lead, so no
    // submission is ever dropped.
    const existingLeadId = readLeadToken(data._partialLeadId)

    if (existingLeadId) {
      const { data: updated } = await supabase
        .from('leads')
        .update(leadValues as never)
        .eq('id', existingLeadId)
        .eq('source', 'website-partial')
        .select('id')

      if (updated && updated.length > 0) {
        leadId = existingLeadId
      }
    }

    if (!leadId) {
      const { data: leadRaw, error: leadError } = await supabase
        .from('leads')
        .insert(leadValues as never)
        .select('id')
        .single()

      if (leadError) {
        console.error('Lead insert error:', leadError.message)
      }
      leadId = (leadRaw as { id: string } | null)?.id ?? null
    }

    if (leadId) {
      // The answers exactly as given, plus the consent record: what the person
      // agreed to, the name they typed as a signature, when, and from where.
      const formRecord = {
        referralSources,
        referralCenter,
        readyNow: str(data.readyNow, 10),
        fullName,
        dateOfBirth: str(data.dateOfBirth, 20),
        phone,
        genderIdentity,
        county,
        drugsAbusing,
        lastUseDate,
        medicationsPrescribed,
        maintenanceClinic,
        insuranceTypes,
        diagnosis,
        needsDetoxReferral: str(data.needsDetoxReferral, 10),
        needsHousingReferral: str(data.needsHousingReferral, 10),
        historySeizures: str(data.historySeizures, 10),
        mobilityIssues: str(data.mobilityIssues, 10),
        mobilityDescription,
        hasOpenWounds: str(data.hasOpenWounds, 10),
        woundsSelfTreatable,
        pregnant,
        sexOffender: str(data.sexOffender, 10),
        courtApptNext30: str(data.courtApptNext30, 10),
        courtApptDetails,
        anythingElse,
        consentGiven: true,
        consentSignature: signatureName,
        consentTimestamp,
        consentIp: ip,
        consentStatementVersion: CONSENT_STATEMENT_VERSION,
        consentStatement: CONSENT_STATEMENT,
      }

      await supabase.from('intake_forms').insert({
        lead_id: leadId,
        prescreen_json: formRecord as never,
        version: FORM_VERSION,
      } as never).then(({ error }) => {
        if (error) console.error('Intake form insert error:', error.message)
      })
    }

    await sendStaffNotification(leadId || 'unknown').catch(console.error)

    return { success: true }
  } catch (err) {
    console.error('Intake submission error:', err instanceof Error ? err.message : 'unknown error')
    return {
      success: false,
      error: 'Something went wrong. Please try again or call us at (410) 934-7976.',
    }
  }
}
