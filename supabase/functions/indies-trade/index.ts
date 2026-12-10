/**
 * indies-trade
 *
 * Backs the trade sign-up form and the Indies map on weareservice.co.uk.
 *
 *   POST (JSON)           A venue sends its answers from the IndiesTradeForm
 *                         Framer component. Postcode is looked up on
 *                         postcodes.io for a map position, the row is saved
 *                         as 'pending', and the SERVICE Slack channel gets a
 *                         message with Approve and Reject buttons.
 *   GET ?id&action&sig    The Slack buttons. The signature proves the link
 *                         came from us, so nobody can approve their own
 *                         entry by guessing ids. Either button can be tapped
 *                         again later to change the decision.
 *   GET (no params)       Approved venues for the public map. Public fields
 *                         only: never the contact name or email.
 *
 * Secrets: SERVICE_SLACK_WEBHOOK_URL (shared with service-notify).
 * SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase; the
 * service role key also signs the approve links, so it never leaves here.
 *
 * Deploy with verify_jwt = false (the form and map call it without a JWT).
 * Table: migrations/012_indies_trade.sql
 */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? ""
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
const SLACK_WEBHOOK_URL = Deno.env.get("SERVICE_SLACK_WEBHOOK_URL") ?? ""
const SELF_URL = `${SUPABASE_URL}/functions/v1/indies-trade`

const ALLOWED_ORIGINS = ["https://weareservice.co.uk", "https://www.weareservice.co.uk"]
const ALLOWED_SUFFIXES = [".framer.website", ".framer.app", ".framercanvas.com"]

function isAllowedOrigin(origin: string): boolean {
    if (!origin) return true
    if (ALLOWED_ORIGINS.includes(origin)) return true
    try {
        const host = new URL(origin).hostname
        return ALLOWED_SUFFIXES.some((s) => host.endsWith(s))
    } catch {
        return false
    }
}

function cors(origin: string): Record<string, string> {
    return {
        "Access-Control-Allow-Origin": origin || "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "content-type",
        "Access-Control-Max-Age": "86400",
        Vary: "Origin",
    }
}

function json(body: unknown, status: number, origin: string, extra: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { ...cors(origin), "Content-Type": "application/json", ...extra },
    })
}

function text(body: string, status = 200): Response {
    return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } })
}

function str(v: unknown, max = 120): string {
    return typeof v === "string" ? v.trim().slice(0, max) : ""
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

async function sign(id: string, action: string): Promise<string> {
    const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(SERVICE_KEY),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    )
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`indies-trade:${id}:${action}`))
    return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("")
}

function sameString(a: string, b: string): boolean {
    if (a.length !== b.length) return false
    let diff = 0
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
    return diff === 0
}

/** Matches the region chips already on the Indies map. */
function mapRegion(region: string, country: string): string {
    if (country === "Scotland" || country === "Wales" || country === "Northern Ireland") return country
    if (region === "Yorkshire and The Humber" || region === "North East") return "Yorkshire & North East"
    if (region === "East Midlands" || region === "West Midlands") return "Midlands"
    return region || country || ""
}

async function lookupPostcode(postcode: string) {
    const res = await fetch(`https://api.postcodes.io/postcodes/${encodeURIComponent(postcode)}`)
    if (!res.ok) return null
    const body = await res.json().catch(() => null)
    const r = body?.result
    if (!r || typeof r.latitude !== "number") return null
    return {
        postcode: String(r.postcode),
        lat: r.latitude as number,
        lon: r.longitude as number,
        region: mapRegion(String(r.region ?? ""), String(r.country ?? "")),
    }
}

const DEDUPE_MS = 120_000
const recent = new Map<string, number>()
function isDuplicate(key: string): boolean {
    const now = Date.now()
    for (const [k, at] of recent) if (now - at > DEDUPE_MS) recent.delete(k)
    const last = recent.get(key)
    if (last !== undefined && now - last < DEDUPE_MS) return true
    recent.set(key, now)
    return false
}

const VENUE_TYPES = ["Restaurant", "Bistro", "Café & deli", "Pub", "Bar", "Takeaway", "Bakery", "Seafood", "Other"]

async function handleSubmit(req: Request, origin: string): Promise<Response> {
    if (!isAllowedOrigin(origin)) return json({ error: "origin not allowed" }, 403, origin)

    let body: Record<string, unknown>
    try {
        body = await req.json()
    } catch {
        return json({ error: "bad payload" }, 400, origin)
    }

    // Honeypot: answer normally so a bot learns nothing.
    if (str(body.hp)) return json({ ok: true }, 200, origin)

    const venue = str(body.venue, 80)
    const town = str(body.town, 60)
    const postcodeIn = str(body.postcode, 10)
    const name = str(body.name, 80)
    const email = str(body.email, 120).toLowerCase()
    const typeIn = str(body.type, 30)
    const venueType = VENUE_TYPES.includes(typeIn) ? typeIn : "Other"

    if (!venue || !town || !postcodeIn || !name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return json({ error: "venue, town, postcode, name and a valid email are required" }, 400, origin)
    }

    const place = await lookupPostcode(postcodeIn)
    if (!place) return json({ error: "postcode not found", field: "postcode" }, 422, origin)

    if (isDuplicate(`${email}|${venue.toLowerCase()}`)) return json({ ok: true, duplicate: true }, 200, origin)

    const row = {
        venue,
        town,
        venue_type: venueType,
        postcode: place.postcode,
        region: place.region,
        lat: place.lat,
        lon: place.lon,
        open_mon_tue: body.openMonTue === true,
        open_late: body.openLate === true,
        trade_offer: str(body.offer, 80) || null,
        loves: str(body.loves, 120) || null,
        contact_name: name,
        contact_email: email,
    }

    const ins = await db("indies_trade?select=id", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(row),
    })
    if (!ins.ok) {
        console.error("[indies-trade] insert failed", ins.status, await ins.text())
        return json({ error: "could not save" }, 500, origin)
    }
    const [{ id }] = await ins.json()

    if (SLACK_WEBHOOK_URL) {
        const link = async (action: string) =>
            `${SELF_URL}?id=${id}&action=${action}&sig=${await sign(id, action)}`
        const lines = [
            `*Venue*: ${venue} (${venueType})`,
            `*Where*: ${town}, ${place.postcode} · ${place.region}`,
            `*Open Mon or Tue*: ${row.open_mon_tue ? "Yes" : "No"}`,
            `*Open after 10pm*: ${row.open_late ? "Yes" : "No"}`,
            `*Trade welcome*: ${row.trade_offer ?? "None"}`,
            `*Indie they love*: ${row.loves ?? "Not given"}`,
            `*From*: ${name} <mailto:${email}|${email}>`,
        ]
        const slack = await fetch(SLACK_WEBHOOK_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                text: `:house_with_garden: New indie for the map: ${venue}, ${town}`,
                blocks: [
                    { type: "header", text: { type: "plain_text", text: ":house_with_garden: New indie for the map", emoji: true } },
                    { type: "section", text: { type: "mrkdwn", text: lines.join("\n") } },
                    {
                        type: "actions",
                        elements: [
                            { type: "button", style: "primary", text: { type: "plain_text", text: "Approve: put it on the map" }, url: await link("approve") },
                            { type: "button", style: "danger", text: { type: "plain_text", text: "Reject" }, url: await link("reject") },
                        ],
                    },
                    { type: "context", elements: [{ type: "mrkdwn", text: "Nothing shows on weareservice.co.uk/the-indies until it's approved. You can tap either button again later to change it." }] },
                ],
            }),
        })
        if (!slack.ok) console.error("[indies-trade] slack post failed", slack.status, await slack.text())
    } else {
        console.error("[indies-trade] SERVICE_SLACK_WEBHOOK_URL is not set")
    }

    return json({ ok: true }, 200, origin)
}

async function handleDecision(url: URL): Promise<Response> {
    const id = url.searchParams.get("id") ?? ""
    const action = url.searchParams.get("action") ?? ""
    const sig = url.searchParams.get("sig") ?? ""
    if (!/^[0-9a-f-]{36}$/.test(id) || (action !== "approve" && action !== "reject")) {
        return text("This link isn't valid.", 400)
    }
    if (!sameString(sig, await sign(id, action))) return text("This link isn't valid.", 403)

    const status = action === "approve" ? "approved" : "rejected"
    const res = await db(`indies_trade?id=eq.${id}&select=venue,town`, {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({ status, decided_at: new Date().toISOString() }),
    })
    const rows = res.ok ? await res.json() : []
    if (!rows.length) return text("We couldn't find that venue. It may have been removed.", 404)
    const { venue, town } = rows[0]
    return text(
        status === "approved"
            ? `Done. ${venue}, ${town} is now on the Indies map.\n\nIt can take up to 5 minutes to appear. To take it off, tap Reject on the Slack message.`
            : `Done. ${venue}, ${town} won't show on the Indies map.\n\nChanged your mind? Tap Approve on the Slack message.`
    )
}

async function handleList(origin: string): Promise<Response> {
    const res = await db(
        "indies_trade?status=eq.approved&select=venue,town,venue_type,region,lat,lon,open_mon_tue,open_late,trade_offer&order=decided_at.desc&limit=500"
    )
    if (!res.ok) {
        console.error("[indies-trade] list failed", res.status, await res.text())
        return json({ indies: [] }, 200, origin)
    }
    return json({ indies: await res.json() }, 200, origin, { "Cache-Control": "public, max-age=300" })
}

Deno.serve(async (req: Request) => {
    const origin = req.headers.get("origin") ?? ""
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) })
    if (!SUPABASE_URL || !SERVICE_KEY) return json({ error: "not configured" }, 500, origin)

    const url = new URL(req.url)
    if (req.method === "GET") return url.searchParams.has("action") ? handleDecision(url) : handleList(origin)
    if (req.method === "POST") return handleSubmit(req, origin)
    return json({ error: "method not allowed" }, 405, origin)
})
