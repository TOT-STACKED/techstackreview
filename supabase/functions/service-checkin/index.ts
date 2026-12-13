/**
 * service-checkin
 *
 * Backs the SERVICE event check-in tech check (service-check/index.html on
 * GitHub Pages). While guests queue, staff on an iPad pick a guest from the
 * Luma guest list and tap their EPOS, inventory and workforce management
 * system. Each answer is one entry in the San Sebastián prize draw and feeds
 * the Intelligence data.
 *
 *   GET  ?op=events               Events staff can pick from.
 *   GET  ?op=guests&event=evt-..  The event's guest list (name, email,
 *                                 company, job title, whether already done,
 *                                 whether checked in on Luma, and their Luma
 *                                 check-in link).
 *   POST {event, guest, operator, epos, inventory, workforce,
 *         epos_score, inventory_score, workforce_score}
 *                                 Saves the answers. The guest's details are
 *                                 read from Luma here, never trusted from the
 *                                 browser. Submitting again updates the row.
 *                                 operator=false (suppliers, partners: usually
 *                                 paid tickets) just checks in: no tech
 *                                 answers, and not in the draw (only
 *                                 operators can win). Tagged non_operator.
 *
 * Intelligence: each operator's answers and 0-10 scores are also written to
 * public.submissions in the same shape as the Intelligence form (stack +
 * product_nps). Its insert trigger then does what it does for the form:
 * Slack, Airtable Master Lead Sheet and Zoho. A second submit updates that
 * same submission (no second Slack post). If STACKCOLLECT_INGEST_URL and
 * STACKCOLLECT_INGEST_SECRET are set, the scores are also sent to the
 * StackCollect (Lovable) app so they count towards each product's score.
 *
 * Luma check-in: Luma's public API can read check-ins (event_tickets[].
 * checked_in_at) but has no endpoint to write one. So the page offers the
 * guest's own Luma check-in link (what their QR code opens). On an iPad signed
 * in to Luma as an event host, that link checks them in.
 *
 * Every request needs the staff PIN in the x-checkin-pin header. The guest
 * list is personal data, so without the PIN nothing is returned.
 *
 * Secrets (Chris adds these; never in the repo):
 *   CHECKIN_PIN            Staff PIN for the iPad. Use 6+ characters.
 *   LUMA_API_KEY_SERVICE   Luma API key for the SERVICE calendar. Falls back
 *                          to LUMA_API_KEY if the events are on that calendar.
 *   STACKCOLLECT_INGEST_URL / STACKCOLLECT_INGEST_SECRET
 *                          Optional. The Lovable ingest endpoint and its
 *                          shared secret (sent as x-ingest-secret).
 *   CHECKIN_EVENT_IDS      Optional, comma-separated evt-... ids. When unset,
 *                          events on the calendar from 12h ago to 180 days
 *                          ahead are offered.
 * SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
 *
 * Deploy with verify_jwt = false (the page calls it without a Supabase JWT;
 * the PIN is the gate). Table: migrations/013_service_tech_checks.sql
 */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? ""
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
const PIN = Deno.env.get("CHECKIN_PIN") ?? ""
const LUMA_KEY = Deno.env.get("LUMA_API_KEY_SERVICE") || Deno.env.get("LUMA_API_KEY") || ""
const EVENT_IDS = (Deno.env.get("CHECKIN_EVENT_IDS") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
const INGEST_URL = Deno.env.get("STACKCOLLECT_INGEST_URL") ?? ""
const INGEST_SECRET = Deno.env.get("STACKCOLLECT_INGEST_SECRET") ?? ""
const LUMA = "https://public-api.luma.com"

const ALLOWED_ORIGINS = [
    "https://tot-stacked.github.io",
    "https://weareservice.co.uk",
    "https://www.weareservice.co.uk",
]
const ALLOWED_SUFFIXES = [".netlify.app", ".framer.website", ".framer.app"]

function allowedOrigin(origin: string): boolean {
    if (!origin) return true
    if (ALLOWED_ORIGINS.includes(origin)) return true
    try {
        const u = new URL(origin)
        if (u.hostname === "localhost" || u.hostname === "127.0.0.1") return true
        return ALLOWED_SUFFIXES.some((s) => u.hostname.endsWith(s))
    } catch {
        return false
    }
}

function cors(origin: string): Record<string, string> {
    return {
        "Access-Control-Allow-Origin": allowedOrigin(origin) && origin ? origin : "https://tot-stacked.github.io",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "content-type, x-checkin-pin",
        "Access-Control-Max-Age": "86400",
        Vary: "Origin",
    }
}

function json(body: unknown, status: number, origin: string): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { ...cors(origin), "Content-Type": "application/json", "Cache-Control": "no-store" },
    })
}

function str(v: unknown, max = 120): string {
    return typeof v === "string" ? v.trim().slice(0, max) : ""
}

function sameString(a: string, b: string): boolean {
    if (a.length !== b.length) return false
    let diff = 0
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
    return diff === 0
}

// Slows down PIN guessing from one address. Per isolate only, so it's a
// speed bump rather than a lock, which is why the PIN should be 6+ chars.
const failures = new Map<string, { n: number; until: number }>()
function lockedOut(ip: string): boolean {
    const f = failures.get(ip)
    return !!f && f.n >= 5 && Date.now() < f.until
}
function recordFailure(ip: string) {
    const f = failures.get(ip) ?? { n: 0, until: 0 }
    f.n += 1
    f.until = Date.now() + 5 * 60_000
    failures.set(ip, f)
}

function db(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
        ...init,
        headers: {
            apikey: SERVICE_KEY,
            Authorization: `Bearer ${SERVICE_KEY}`,
            "Content-Type": "application/json",
            ...(init.headers ?? {}),
        },
    })
}

async function luma(path: string): Promise<any> {
    const res = await fetch(`${LUMA}${path}`, { headers: { "x-luma-api-key": LUMA_KEY } })
    if (!res.ok) {
        const err = new Error(`luma ${path.split("?")[0]} ${res.status}`) as Error & { status?: number }
        err.status = res.status
        throw err
    }
    return res.json()
}

/** Luma renamed its endpoints (e.g. /v1/event/get-guests -> /v1/events/guests/list).
 *  Try the current path first and fall back to the legacy one on a 404. */
async function lumaTry(current: string, legacy: string): Promise<any> {
    try {
        return await luma(current)
    } catch (e) {
        if ((e as { status?: number }).status !== 404) throw e
        return luma(legacy)
    }
}

// ---- Events ---------------------------------------------------------------

type EventInfo = { id: string; name: string; start_at: string | null }

function toEvent(e: any): EventInfo | null {
    const ev = e?.event ?? e
    const id = ev?.id ?? ev?.api_id
    if (!id) return null
    return { id: String(id), name: String(ev?.name ?? "SERVICE event"), start_at: ev?.start_at ?? null }
}

async function listEvents(): Promise<EventInfo[]> {
    if (EVENT_IDS.length) {
        const out: EventInfo[] = []
        for (const id of EVENT_IDS) {
            try {
                const q = encodeURIComponent(id)
                const ev = toEvent(await lumaTry(`/v1/events/get?event_id=${q}`, `/v1/event/get?api_id=${q}`))
                out.push(ev ?? { id, name: id, start_at: null })
            } catch {
                out.push({ id, name: id, start_at: null })
            }
        }
        return out
    }
    const after = new Date(Date.now() - 12 * 3600_000).toISOString()
    const before = new Date(Date.now() + 180 * 86400_000).toISOString()
    const range = `after=${encodeURIComponent(after)}&before=${encodeURIComponent(before)}&pagination_limit=50`
    const body = await lumaTry(
        `/v1/calendars/events/list?${range}&sort_column=start_at&sort_direction=asc`,
        `/v1/calendar/list-events?${range}`
    )
    return ((body?.entries ?? []) as any[])
        .map(toEvent)
        .filter((e): e is EventInfo => !!e)
        .sort((a, b) => String(a.start_at).localeCompare(String(b.start_at)))
}

async function allowedEvent(id: string): Promise<EventInfo | null> {
    if (!/^evt-[A-Za-z0-9]+$/.test(id)) return null
    const events = await cachedEvents()
    return events.find((e) => e.id === id) ?? null
}

let eventsCache: { at: number; list: EventInfo[] } | null = null
async function cachedEvents(): Promise<EventInfo[]> {
    if (eventsCache && Date.now() - eventsCache.at < 5 * 60_000) return eventsCache.list
    const list = await listEvents()
    eventsCache = { at: Date.now(), list }
    return list
}

// ---- Guests ---------------------------------------------------------------

type Guest = {
    id: string
    name: string
    email: string
    company: string
    job_title: string
    status: string
    checked_in: boolean
    check_in_url: string
    paid: boolean
    ticket_name: string
}

const COMPANY_RE = /(company|business|venue|organi[sz]ation|employer|restaurant|brand|operator|group|where do you work)/i
const TITLE_RE = /(job|title|role|position)/i
const FREE_DOMAINS = new Set([
    "gmail.com", "googlemail.com", "hotmail.com", "hotmail.co.uk", "outlook.com", "live.com",
    "live.co.uk", "yahoo.com", "yahoo.co.uk", "icloud.com", "me.com", "aol.com", "btinternet.com",
    "sky.com", "proton.me", "protonmail.com", "msn.com",
])

function checkInUrl(code: string, eventId: string): string {
    if (!code) return ""
    if (/^https:\/\/(www\.)?(luma\.com|lu\.ma)\//.test(code)) return code
    if (/^[A-Za-z0-9_-]+$/.test(code)) return `https://luma.com/check-in/${eventId}?pk=${encodeURIComponent(code)}`
    return ""
}

function answerText(a: any): string {
    const v = a?.answer ?? a?.value
    if (typeof v === "string") return v.trim()
    if (Array.isArray(v)) return v.filter((x) => typeof x === "string").join(", ")
    if (v && typeof v === "object") return String(v.company ?? v.name ?? v.label ?? "")
    return ""
}

function domainCompany(email: string): string {
    const d = email.split("@")[1]?.toLowerCase() ?? ""
    if (!d || FREE_DOMAINS.has(d)) return ""
    const base = d.replace(/^(mail|email)\./, "").split(".")[0]
    return base ? base.charAt(0).toUpperCase() + base.slice(1) : ""
}

function toGuest(e: any, eventId: string): Guest | null {
    const g = e?.guest ?? e
    const id = g?.id ?? g?.api_id
    if (!id) return null
    const email = String(g?.user_email ?? g?.email ?? "").toLowerCase()
    const first = String(g?.user_first_name ?? "").trim()
    const last = String(g?.user_last_name ?? "").trim()
    const name = String(g?.user_name ?? g?.name ?? "").trim() || [first, last].filter(Boolean).join(" ")
    const tickets = (g?.event_tickets ?? []) as any[]
    let company = ""
    let job_title = ""
    for (const a of (g?.registration_answers ?? []) as any[]) {
        const label = String(a?.label ?? a?.question ?? "")
        const qt = String(a?.question_type ?? "")
        if (qt === "company" && a?.value && typeof a.value === "object") {
            // Luma's built-in company question: value is {company, job_title}.
            company ||= String(a.value.company ?? "").trim()
            job_title ||= String(a.value.job_title ?? "").trim()
        } else if (!company && (qt === "company" || COMPANY_RE.test(label))) company = answerText(a)
        else if (!job_title && (qt === "job_title" || TITLE_RE.test(label))) job_title = answerText(a)
    }
    return {
        id: String(id),
        name: name || email.split("@")[0],
        email,
        company: (company || domainCompany(email)).slice(0, 120),
        job_title: job_title.slice(0, 120),
        status: String(g?.approval_status ?? ""),
        checked_in: !!g?.checked_in_at ||
            ((g?.event_tickets ?? []) as any[]).some((t) => !!t?.checked_in_at),
        check_in_url: checkInUrl(String(g?.check_in_qr_code ?? ""), eventId),
        paid: tickets.some((t) => Number(t?.amount ?? 0) > 0),
        ticket_name: String(tickets[0]?.name ?? "").slice(0, 80),
    }
}

const guestCache = new Map<string, { at: number; list: Guest[] }>()

async function fetchGuests(eventId: string, fresh = false): Promise<Guest[]> {
    const hit = guestCache.get(eventId)
    if (!fresh && hit && Date.now() - hit.at < 60_000) return hit.list
    const out: Guest[] = []
    let cursor = ""
    for (let n = 0; n < 40; n++) {
        const page = `pagination_limit=100` + (cursor ? `&pagination_cursor=${encodeURIComponent(cursor)}` : "")
        const ev = encodeURIComponent(eventId)
        const body = await lumaTry(
            `/v1/events/guests/list?event_id=${ev}&${page}`,
            `/v1/event/get-guests?event_api_id=${ev}&${page}`
        )
        for (const e of (body?.entries ?? []) as any[]) {
            const g = toGuest(e, eventId)
            if (g && g.status !== "declined") out.push(g)
        }
        if (!body?.has_more || !body?.next_cursor) break
        cursor = String(body.next_cursor)
    }
    out.sort((a, b) => a.name.localeCompare(b.name))
    guestCache.set(eventId, { at: Date.now(), list: out })
    return out
}

async function doneIds(eventId: string): Promise<Set<string>> {
    const res = await db(
        `service_tech_checks?select=luma_guest_id&event_id=eq.${encodeURIComponent(eventId)}`
    )
    const rows = res.ok ? ((await res.json()) as { luma_guest_id: string }[]) : []
    return new Set(rows.map((r) => r.luma_guest_id))
}

// ---- Answers ----------------------------------------------------------------

/** "Lightspeed", "None", or "Other: <free text>". */
function answer(v: unknown): string {
    const s = str(v, 80).replace(/\s+/g, " ")
    if (!s) return ""
    return s
}

function score(v: unknown): number | null {
    const n = typeof v === "number" ? v : typeof v === "string" && v !== "" ? Number(v) : NaN
    return Number.isInteger(n) && n >= 0 && n <= 10 ? n : null
}

// Answers that aren't a product: kept in the stack as text, never scored.
const NOT_A_PRODUCT = new Set(["None", "Built into my EPOS", "Spreadsheets"])

/** One Intelligence-form stack category from a check-in answer. */
function stackCategory(ans: string, sc: number | null) {
    if (ans === "None") return { tools: [], other: "", none: true, nps: {} }
    if (NOT_A_PRODUCT.has(ans)) return { tools: [], other: ans, none: false, nps: {} }
    if (ans.startsWith("Other: ")) {
        const name = ans.slice(7).trim()
        return { tools: [], other: name, none: false, nps: sc === null ? {} : { [`__other__:${name}`]: sc } }
    }
    return { tools: [ans], other: "", none: false, nps: sc === null ? {} : { [ans]: sc } }
}

function productName(ans: string): string {
    if (!ans || NOT_A_PRODUCT.has(ans)) return ""
    return ans.startsWith("Other: ") ? ans.slice(7).trim() : ans
}

type Answers = { epos: string; inventory: string; workforce: string; epos_score: number | null; inventory_score: number | null; workforce_score: number | null }

/** Insert (or update) the operator's Intelligence submission. Returns its id. */
async function upsertSubmission(guest: Guest, a: Answers, existingId: string | null): Promise<string | null> {
    const stack = {
        pos: stackCategory(a.epos, a.epos_score),
        inventory: stackCategory(a.inventory, a.inventory_score),
        workforce: stackCategory(a.workforce, a.workforce_score),
    }
    const product_nps: Record<string, number> = {}
    for (const [ans, sc] of [[a.epos, a.epos_score], [a.inventory, a.inventory_score], [a.workforce, a.workforce_score]] as const) {
        const name = productName(ans)
        if (name && sc !== null) product_nps[name] = sc
    }
    const vals = Object.values(product_nps)
    const parts = guest.name.split(/\s+/).filter(Boolean)
    const row = {
        first_name: parts[0] ?? null,
        last_name: parts.slice(1).join(" ") || null,
        email: guest.email || null,
        company: guest.company || null,
        brand_trading_name: guest.company || null,
        stack,
        product_nps,
        nps_avg: vals.length ? Math.round(vals.reduce((x, y) => x + y, 0) / vals.length) : null,
        consent: false,
    }
    if (existingId) {
        const res = await db(`submissions?id=eq.${existingId}`, {
            method: "PATCH",
            headers: { Prefer: "return=minimal" },
            body: JSON.stringify(row),
        })
        if (res.ok) return existingId
        console.error("[service-checkin] submission update failed", res.status, await res.text())
        return existingId
    }
    const res = await db("submissions", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(row),
    })
    if (!res.ok) {
        console.error("[service-checkin] submission insert failed", res.status, await res.text())
        return null
    }
    const [created] = (await res.json()) as { id: string }[]
    return created?.id ?? null
}

/** Optional: hand the scores to StackCollect (Lovable) so they count towards each product's score. */
async function sendToStackCollect(ev: EventInfo, guest: Guest, a: Answers, submissionId: string | null) {
    if (!INGEST_URL || !INGEST_SECRET) return
    const ratings = ([
        ["pos", a.epos, a.epos_score],
        ["inventory", a.inventory, a.inventory_score],
        ["workforce", a.workforce, a.workforce_score],
    ] as const)
        .map(([category, ans, sc]) => ({ category, product: productName(ans), score: sc }))
        .filter((r) => r.product && r.score !== null)
    try {
        const res = await fetch(INGEST_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-ingest-secret": INGEST_SECRET },
            body: JSON.stringify({
                source: "service-checkin",
                external_id: `service-checkin:${ev.id}:${guest.id}`,
                submission_id: submissionId,
                submitted_at: new Date().toISOString(),
                event: { id: ev.id, name: ev.name },
                contact: { name: guest.name, email: guest.email || null, company: guest.company || null, job_title: guest.job_title || null },
                answers: { pos: a.epos, inventory: a.inventory, workforce: a.workforce },
                ratings,
            }),
        })
        if (!res.ok) console.error("[service-checkin] stackcollect ingest", res.status, (await res.text()).slice(0, 300))
    } catch (e) {
        console.error("[service-checkin] stackcollect ingest threw", String(e))
    }
}

// ---- Handler ----------------------------------------------------------------

Deno.serve(async (req) => {
    const origin = req.headers.get("origin") ?? ""
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) })
    if (!allowedOrigin(origin)) return json({ error: "origin not allowed" }, 403, origin)

    if (!PIN || !LUMA_KEY) {
        return json({ error: "not_configured", missing: [!PIN && "CHECKIN_PIN", !LUMA_KEY && "LUMA_API_KEY_SERVICE"].filter(Boolean) }, 503, origin)
    }

    const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown"
    if (lockedOut(ip)) return json({ error: "too_many_attempts" }, 429, origin)
    const given = req.headers.get("x-checkin-pin") ?? ""
    if (!sameString(given, PIN)) {
        recordFailure(ip)
        return json({ error: "wrong_pin" }, 401, origin)
    }
    failures.delete(ip)

    const url = new URL(req.url)

    try {
        if (req.method === "GET") {
            const op = url.searchParams.get("op")
            if (op === "events") return json({ events: await cachedEvents() }, 200, origin)
            if (op === "guests") {
                const ev = await allowedEvent(url.searchParams.get("event") ?? "")
                if (!ev) return json({ error: "unknown_event" }, 404, origin)
                const fresh = url.searchParams.get("fresh") === "1"
                const [guests, done] = await Promise.all([fetchGuests(ev.id, fresh), doneIds(ev.id)])
                return json(
                    { event: ev, guests: guests.map((g) => ({ ...g, done: done.has(g.id) })) },
                    200,
                    origin
                )
            }
            return json({ error: "unknown op" }, 400, origin)
        }

        if (req.method === "POST") {
            const body = await req.json().catch(() => null)
            if (!body || typeof body !== "object") return json({ error: "bad body" }, 400, origin)
            const ev = await allowedEvent(str(body.event, 40))
            if (!ev) return json({ error: "unknown_event" }, 404, origin)
            const operator = body.operator !== false
            const epos = operator ? answer(body.epos) : ""
            const inventory = operator ? answer(body.inventory) : ""
            const workforce = operator ? answer(body.workforce) : ""
            if (operator && (!epos || !inventory || !workforce)) {
                return json({ error: "answer all three" }, 400, origin)
            }

            const guestId = str(body.guest, 60)
            let guest = (await fetchGuests(ev.id)).find((g) => g.id === guestId)
            if (!guest) guest = (await fetchGuests(ev.id, true)).find((g) => g.id === guestId)
            if (!guest) return json({ error: "unknown_guest" }, 404, origin)

            const answers: Answers = {
                epos, inventory, workforce,
                epos_score: operator && !NOT_A_PRODUCT.has(epos) ? score(body.epos_score) : null,
                inventory_score: operator && !NOT_A_PRODUCT.has(inventory) ? score(body.inventory_score) : null,
                workforce_score: operator && !NOT_A_PRODUCT.has(workforce) ? score(body.workforce_score) : null,
            }

            // Operators feed Intelligence. Reuse their submission if they've submitted before.
            let submissionId: string | null = null
            if (operator) {
                const prev = await db(
                    `service_tech_checks?select=submission_id&event_id=eq.${encodeURIComponent(ev.id)}&luma_guest_id=eq.${encodeURIComponent(guest.id)}`
                )
                const prevRows = prev.ok ? ((await prev.json()) as { submission_id: string | null }[]) : []
                submissionId = await upsertSubmission(guest, answers, prevRows[0]?.submission_id ?? null)
            }

            const row = {
                event_id: ev.id,
                event_name: ev.name,
                luma_guest_id: guest.id,
                guest_name: guest.name,
                guest_email: guest.email || null,
                company: guest.company || null,
                job_title: guest.job_title || null,
                guest_type: operator ? "operator" : "non_operator",
                ticket_name: guest.ticket_name || null,
                paid_ticket: guest.paid,
                epos: epos || null,
                inventory: inventory || null,
                workforce: workforce || null,
                epos_score: answers.epos_score,
                inventory_score: answers.inventory_score,
                workforce_score: answers.workforce_score,
                ...(submissionId ? { submission_id: submissionId } : {}),
                entered_draw: operator,
                updated_at: new Date().toISOString(),
            }
            const res = await db("service_tech_checks?on_conflict=event_id,luma_guest_id", {
                method: "POST",
                headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
                body: JSON.stringify(row),
            })
            if (!res.ok) {
                console.error("[service-checkin] insert failed", res.status, await res.text())
                return json({ error: "save_failed" }, 500, origin)
            }
            if (operator) await sendToStackCollect(ev, guest, answers, submissionId)
            return json(
                { ok: true, first_name: guest.name.split(" ")[0], checked_in: guest.checked_in, check_in_url: guest.check_in_url },
                200,
                origin
            )
        }

        return json({ error: "method not allowed" }, 405, origin)
    } catch (e) {
        console.error("[service-checkin]", String(e))
        return json({ error: "upstream", detail: String(e).slice(0, 200) }, 502, origin)
    }
})
