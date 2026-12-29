import assert from "node:assert/strict"
import { after, before, beforeEach, describe, it } from "node:test"
import {
  OPTIONS as linkConfirmOptions,
  POST as linkConfirmPost,
} from "@/app/api/zma/auth/link-confirm/route"
import {
  OPTIONS as linkPreviewOptions,
  POST as linkPreviewPost,
} from "@/app/api/zma/auth/link-preview/route"
import {
  OPTIONS as linkReportOptions,
  POST as linkReportPost,
} from "@/app/api/zma/auth/link-report/route"

const TEST_SECRET = "test-gateway-secret-0123456789"
const ZALO_GRAPH_BASE = "https://zalo-graph.example.test"

const TEST_TENANTS = [
  {
    id: "spartronics",
    name: "Spartronics Việt Nam",
    shortName: "Spartronics",
    apiBase: "https://sp.example.test",
    orderingMode: "opt_out_default",
    canteen: false,
    groupOrdering: false,
  },
  {
    id: "zavn",
    name: "ZAVN",
    shortName: "ZAVN",
    apiBase: "https://zavn.example.test",
    orderingMode: "opt_in_select",
    canteen: false,
    groupOrdering: false,
  },
  {
    id: "hafu",
    name: "HAFU — Tân Lộc",
    shortName: "HAFU",
    apiBase: "https://hafu.example.test",
    orderingMode: "group_and_personal",
    canteen: false,
    groupOrdering: true,
  },
]

interface RecordedCall {
  url: string
  method: string
  headers: Record<string, string>
  body: unknown
}

type MockHandler = (
  url: string,
  call: RecordedCall
) => Response | Promise<Response>

let ipSeq = 1
function nextIp(): string {
  ipSeq += 1
  return `10.20.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`
}

function makeJsonReq(
  path: string,
  body: unknown,
  ip: string = nextIp()
): Request {
  return new Request(`https://gateway.example.test${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-forwarded-for": ip,
    },
    body: JSON.stringify(body),
  })
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  })
}

function headersToRecord(init?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {}
  const h = new Headers(init)
  h.forEach((v, k) => {
    out[k.toLowerCase()] = v
  })
  return out
}

const originalFetch = globalThis.fetch
const originalEnv = {
  ZMA_GATEWAY_SECRET: process.env.ZMA_GATEWAY_SECRET,
  ZMA_TENANTS_JSON: process.env.ZMA_TENANTS_JSON,
  ZALO_GRAPH_BASE_URL: process.env.ZALO_GRAPH_BASE_URL,
  ZALO_APP_SECRET: process.env.ZALO_APP_SECRET,
}

let calls: RecordedCall[] = []
let activeHandler: MockHandler = () => {
  throw new Error("No mock fetch handler registered")
}

function setFetchMock(handler: MockHandler) {
  activeHandler = handler
}

function zaloOk(id: string, name: string | null = "Nguyễn Văn A"): Response {
  return jsonResponse({
    id,
    ...(name ? { name } : {}),
    picture: { data: { url: "https://avatar.example.test/u.png" } },
  })
}

before(() => {
  process.env.ZMA_GATEWAY_SECRET = TEST_SECRET
  process.env.ZMA_TENANTS_JSON = JSON.stringify(TEST_TENANTS)
  process.env.ZALO_GRAPH_BASE_URL = ZALO_GRAPH_BASE
  delete process.env.ZALO_APP_SECRET

  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
    const method = (init?.method ?? "GET").toUpperCase()
    const headers = headersToRecord(init?.headers)
    let parsedBody: unknown = undefined
    if (typeof init?.body === "string" && init.body) {
      try {
        parsedBody = JSON.parse(init.body)
      } catch {
        parsedBody = init.body
      }
    }
    const call: RecordedCall = { url, method, headers, body: parsedBody }
    calls.push(call)
    return activeHandler(url, call)
  }) as typeof fetch
})

after(() => {
  globalThis.fetch = originalFetch
  for (const [k, v] of Object.entries(originalEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

beforeEach(() => {
  calls = []
  process.env.ZMA_GATEWAY_SECRET = TEST_SECRET
  process.env.ZMA_TENANTS_JSON = JSON.stringify(TEST_TENANTS)
})

describe("POST /api/zma/auth/link-preview", () => {
  it("succeeds with explicit tenant_id, forwards zalo_name & phone_last4, adds tenant, never writes link", async () => {
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_prev_1", "Trần Thị Bích")
      }
      if (url === "https://sp.example.test/api/zma/internal/link-preview") {
        return jsonResponse({
          confirm_ticket: "ticket_abc_123",
          expires_in: 180,
          employee: {
            masked_name: "Tr** Th* B***",
            employee_code: "SP04901",
            department: "Line 1",
          },
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await linkPreviewPost(
      makeJsonReq("/api/zma/auth/link-preview", {
        access_token: "tok_1",
        employee_code: "SP04901",
        tenant_id: "spartronics",
        phone_last4: "56-78",
      })
    )

    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.confirm_ticket, "ticket_abc_123")
    assert.equal(data.expires_in, 180)
    assert.deepEqual(data.employee, {
      masked_name: "Tr** Th* B***",
      employee_code: "SP04901",
      department: "Line 1",
    })
    assert.equal(data.tenant.id, "spartronics")
    assert.equal(data.tenant.apiBase, "https://sp.example.test")
    assert.equal(data.apiBase, "https://sp.example.test")

    const backendCalls = calls.filter((c) => !c.url.startsWith(ZALO_GRAPH_BASE))
    assert.equal(backendCalls.length, 1)
    assert.equal(
      backendCalls[0].url,
      "https://sp.example.test/api/zma/internal/link-preview"
    )
    assert.equal(backendCalls[0].headers["x-zma-gateway-secret"], TEST_SECRET)
    assert.deepEqual(backendCalls[0].body, {
      zalo_user_id: "zalo_prev_1",
      zalo_name: "Trần Thị Bích",
      employee_code: "SP04901",
      phone_last4: "5678",
    })
  })

  it("auto-discovers single matching tenant via internal/lookup-employee when tenant_id is omitted", async () => {
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_discover_1", "Lê Văn C")
      }
      if (url === "https://sp.example.test/api/zma/internal/lookup-employee") {
        return jsonResponse({ found: false })
      }
      if (url === "https://zavn.example.test/api/zma/internal/lookup-employee") {
        return jsonResponse({ found: true })
      }
      if (url === "https://hafu.example.test/api/zma/internal/lookup-employee") {
        return jsonResponse({ found: false })
      }
      if (url === "https://zavn.example.test/api/zma/internal/link-preview") {
        return jsonResponse({
          confirm_ticket: "ticket_zavn_1",
          expires_in: 180,
          employee: {
            masked_name: "L* V** C",
            employee_code: "ZV001",
            department: "QA",
          },
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await linkPreviewPost(
      makeJsonReq("/api/zma/auth/link-preview", {
        access_token: "tok_discover",
        employee_code: "ZV001",
      })
    )

    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.confirm_ticket, "ticket_zavn_1")
    assert.equal(data.tenant.id, "zavn")
    assert.equal(data.tenant.shortName, "ZAVN")
    assert.equal(data.apiBase, "https://zavn.example.test")
  })

  it("returns 409 TENANT_AMBIGUOUS with matching tenants when >= 2 tenants match", async () => {
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_ambig_1")
      }
      if (url === "https://sp.example.test/api/zma/internal/lookup-employee") {
        return jsonResponse({ found: true })
      }
      if (url === "https://zavn.example.test/api/zma/internal/lookup-employee") {
        return jsonResponse({ found: true })
      }
      if (url === "https://hafu.example.test/api/zma/internal/lookup-employee") {
        return jsonResponse({ found: false })
      }
      throw new Error(`Should not call link-preview when ambiguous: ${url}`)
    })

    const res = await linkPreviewPost(
      makeJsonReq("/api/zma/auth/link-preview", {
        access_token: "tok_ambig",
        employee_code: "DUP001",
      })
    )

    assert.equal(res.status, 409)
    const data = await res.json()
    assert.equal(data.code, "TENANT_AMBIGUOUS")
    assert.equal(data.tenants.length, 2)
    assert.deepEqual(
      data.tenants.map((t: { id: string }) => t.id),
      ["spartronics", "zavn"]
    )
  })

  it("returns 404 EMPLOYEE_NOT_FOUND when no tenant matches during auto-discovery", async () => {
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_notfound_1")
      }
      if (url.endsWith("/api/zma/internal/lookup-employee")) {
        return jsonResponse({ found: false })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await linkPreviewPost(
      makeJsonReq("/api/zma/auth/link-preview", {
        access_token: "tok_nf",
        employee_code: "NOPE999",
      })
    )

    assert.equal(res.status, 404)
    const data = await res.json()
    assert.equal(data.code, "EMPLOYEE_NOT_FOUND")
  })

  it("returns 503 BACKEND_UNAVAILABLE when no tenant matches and at least one lookup fails", async () => {
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_unavail_1")
      }
      if (url === "https://sp.example.test/api/zma/internal/lookup-employee") {
        return jsonResponse({ error: "Down" }, 503)
      }
      if (url.endsWith("/api/zma/internal/lookup-employee")) {
        return jsonResponse({ found: false })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await linkPreviewPost(
      makeJsonReq("/api/zma/auth/link-preview", {
        access_token: "tok_unavail",
        employee_code: "SP999",
      })
    )

    assert.equal(res.status, 503)
    const data = await res.json()
    assert.equal(data.code, "BACKEND_UNAVAILABLE")
  })

  it("forwards 422 NEED_PHONE_VERIFY, 422 HR_ACTIVATION_REQUIRED, 409 ALREADY_LINKED with tenant_id", async () => {
    const cases = [
      { status: 422, code: "NEED_PHONE_VERIFY", error: "Nhập 4 số cuối SĐT" },
      {
        status: 422,
        code: "HR_ACTIVATION_REQUIRED",
        error: "Hồ sơ chưa có SĐT HR",
      },
      { status: 409, code: "ALREADY_LINKED", error: "Đã liên kết Zalo khác" },
    ]

    for (const c of cases) {
      setFetchMock((url) => {
        if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
          return zaloOk(`zalo_err_${c.code}`)
        }
        if (url === "https://sp.example.test/api/zma/internal/link-preview") {
          return jsonResponse({ code: c.code, error: c.error }, c.status)
        }
        throw new Error(`Unexpected fetch: ${url}`)
      })

      const res = await linkPreviewPost(
        makeJsonReq("/api/zma/auth/link-preview", {
          access_token: "tok_err",
          employee_code: "SP04901",
          tenant_id: "spartronics",
        })
      )
      assert.equal(res.status, c.status)
      const data = await res.json()
      assert.equal(data.code, c.code)
      assert.equal(data.error, c.error)
      assert.equal(data.tenant_id, "spartronics")
    }
  })

  it("forwards 429 TOO_MANY_ATTEMPTS with retry_after_seconds and Retry-After header", async () => {
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_429_1")
      }
      if (url === "https://sp.example.test/api/zma/internal/link-preview") {
        return jsonResponse(
          {
            code: "TOO_MANY_ATTEMPTS",
            error: "Thử quá nhiều lần",
            retry_after_seconds: 180,
          },
          429,
          { "Retry-After": "180" }
        )
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await linkPreviewPost(
      makeJsonReq("/api/zma/auth/link-preview", {
        access_token: "tok_429",
        employee_code: "SP04905",
        tenant_id: "spartronics",
      })
    )

    assert.equal(res.status, 429)
    assert.equal(res.headers.get("retry-after"), "180")
    const data = await res.json()
    assert.equal(data.code, "TOO_MANY_ATTEMPTS")
    assert.equal(data.error, "Thử quá nhiều lần")
    assert.equal(data.retry_after_seconds, 180)
    assert.equal(data.tenant_id, "spartronics")
  })

  it("synchronizes Retry-After header and retry_after_seconds when backend provides only one", async () => {
    // Only Retry-After header
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_429_hdr_only")
      }
      if (url === "https://sp.example.test/api/zma/internal/link-preview") {
        return jsonResponse(
          { code: "TOO_MANY_ATTEMPTS", error: "Chậm lại" },
          429,
          { "Retry-After": "45" }
        )
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const resHdr = await linkPreviewPost(
      makeJsonReq("/api/zma/auth/link-preview", {
        access_token: "tok_429_h",
        employee_code: "SP04905",
        tenant_id: "spartronics",
      })
    )
    assert.equal(resHdr.status, 429)
    assert.equal(resHdr.headers.get("retry-after"), "45")
    assert.equal((await resHdr.json()).retry_after_seconds, 45)

    // Only retry_after_seconds body field
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_429_body_only")
      }
      if (url === "https://sp.example.test/api/zma/internal/link-preview") {
        return jsonResponse(
          {
            code: "TOO_MANY_ATTEMPTS",
            error: "Chậm lại",
            retry_after_seconds: 75,
          },
          429
        )
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const resBody = await linkPreviewPost(
      makeJsonReq("/api/zma/auth/link-preview", {
        access_token: "tok_429_b",
        employee_code: "SP04905",
        tenant_id: "spartronics",
      })
    )
    assert.equal(resBody.status, 429)
    assert.equal(resBody.headers.get("retry-after"), "75")
    assert.equal((await resBody.json()).retry_after_seconds, 75)
  })

  it("returns 502 TENANT_NOT_UPGRADED (no silent fallback) when backend returns 404 without code", async () => {
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_unupgraded_1")
      }
      if (url === "https://hafu.example.test/api/zma/internal/link-preview") {
        return new Response("<!DOCTYPE html><html><body>404</body></html>", {
          status: 404,
          headers: { "Content-Type": "text/html" },
        })
      }
      throw new Error(`Must NOT fallback to legacy route: ${url}`)
    })

    const res = await linkPreviewPost(
      makeJsonReq("/api/zma/auth/link-preview", {
        access_token: "tok_old",
        employee_code: "HF001",
        tenant_id: "hafu",
      })
    )

    assert.equal(res.status, 502)
    const data = await res.json()
    assert.equal(data.code, "TENANT_NOT_UPGRADED")
    assert.equal(data.tenant_id, "hafu")
    assert.equal(
      calls.some((c) => c.url.includes("/link-employee")),
      false
    )
  })

  it("enforces Gateway PHONE_MISMATCH lockout after 5 failures and blocks subsequent attempts", async () => {
    const uid = "zalo_bruteforce_1"
    let backendHits = 0
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk(uid)
      }
      if (url === "https://sp.example.test/api/zma/internal/link-preview") {
        backendHits += 1
        return jsonResponse(
          { code: "PHONE_MISMATCH", error: "4 số cuối SĐT không khớp" },
          403
        )
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    for (let i = 1; i <= 4; i += 1) {
      const res = await linkPreviewPost(
        makeJsonReq("/api/zma/auth/link-preview", {
          access_token: "tok_bf",
          employee_code: "SP04901",
          tenant_id: "spartronics",
          phone_last4: "0000",
        })
      )
      assert.equal(res.status, 403, `attempt ${i} should be 403`)
    }

    const res5 = await linkPreviewPost(
      makeJsonReq("/api/zma/auth/link-preview", {
        access_token: "tok_bf",
        employee_code: "SP04901",
        tenant_id: "spartronics",
        phone_last4: "0000",
      })
    )
    assert.equal(res5.status, 429)
    assert.ok(Number(res5.headers.get("retry-after")) > 0)
    const data5 = await res5.json()
    assert.equal(data5.code, "TOO_MANY_ATTEMPTS")
    assert.ok(data5.retry_after_seconds > 0)
    assert.equal(backendHits, 5)

    // 6th attempt must be blocked at Gateway before hitting backend
    const res6 = await linkPreviewPost(
      makeJsonReq("/api/zma/auth/link-preview", {
        access_token: "tok_bf",
        employee_code: "SP04901",
        tenant_id: "spartronics",
        phone_last4: "5678",
      })
    )
    assert.equal(res6.status, 429)
    assert.equal(backendHits, 5)
  })

  it("enforces Gateway distinct employee_code probe quota (>5 distinct codes/24h)", async () => {
    const uid = "zalo_probe_1"
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk(uid)
      }
      if (url === "https://sp.example.test/api/zma/internal/link-preview") {
        return jsonResponse(
          { code: "EMPLOYEE_NOT_FOUND", error: "Không tìm thấy" },
          404
        )
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    for (let i = 1; i <= 5; i += 1) {
      const res = await linkPreviewPost(
        makeJsonReq("/api/zma/auth/link-preview", {
          access_token: "tok_probe",
          employee_code: `PROBE00${i}`,
          tenant_id: "spartronics",
        })
      )
      assert.equal(res.status, 404)
    }

    // Re-trying an already-tried code is allowed
    const retrySame = await linkPreviewPost(
      makeJsonReq("/api/zma/auth/link-preview", {
        access_token: "tok_probe",
        employee_code: "probe001",
        tenant_id: "spartronics",
      })
    )
    assert.equal(retrySame.status, 404)

    // 6th distinct code is blocked with 429 + Retry-After
    const res6 = await linkPreviewPost(
      makeJsonReq("/api/zma/auth/link-preview", {
        access_token: "tok_probe",
        employee_code: "PROBE006",
        tenant_id: "spartronics",
      })
    )
    assert.equal(res6.status, 429)
    assert.ok(Number(res6.headers.get("retry-after")) > 0)
    const data6 = await res6.json()
    assert.equal(data6.code, "TOO_MANY_ATTEMPTS")
    assert.ok(data6.retry_after_seconds > 0)
  })
})

describe("POST /api/zma/auth/link-confirm", () => {
  it("succeeds and returns auth/link-compatible payload including linkedTenants", async () => {
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_confirm_1", "Nguyễn Văn Quang")
      }
      if (url === "https://sp.example.test/api/zma/internal/link-confirm") {
        return jsonResponse({
          token: "jwt_sp_token",
          employee: {
            id: 101,
            employee_code: "SP04821",
            full_name: "Nguyễn Văn Quang",
            department: "Sản xuất",
          },
        })
      }
      if (url === "https://zavn.example.test/api/zma/internal/resolve-session") {
        return jsonResponse({ status: "ok", token: "other", employee: {} })
      }
      if (url === "https://hafu.example.test/api/zma/internal/resolve-session") {
        return jsonResponse({ status: "not_found" })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await linkConfirmPost(
      makeJsonReq("/api/zma/auth/link-confirm", {
        access_token: "tok_confirm",
        confirm_ticket: "ticket_valid_1",
        tenant_id: "spartronics",
      })
    )

    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.mode, "authenticated")
    assert.equal(data.tenant.id, "spartronics")
    assert.equal(data.apiBase, "https://sp.example.test")
    assert.equal(data.token, "jwt_sp_token")
    assert.equal(data.employee.employee_code, "SP04821")
    assert.deepEqual(
      data.linkedTenants.map((t: { id: string }) => t.id),
      ["spartronics", "zavn"]
    )
    assert.equal(data.matches.length, 1)
    assert.equal(data.matches[0].token, "jwt_sp_token")

    const confirmCall = calls.find((c) =>
      c.url.endsWith("/api/zma/internal/link-confirm")
    )
    assert.ok(confirmCall)
    assert.equal(confirmCall.headers["x-zma-gateway-secret"], TEST_SECRET)
    assert.deepEqual(confirmCall.body, {
      zalo_user_id: "zalo_confirm_1",
      zalo_name: "Nguyễn Văn Quang",
      confirm_ticket: "ticket_valid_1",
    })
  })

  it("forwards 410 TICKET_EXPIRED, 403 TICKET_INVALID, 409 ALREADY_LINKED, and 429 + Retry-After", async () => {
    const cases = [
      { status: 410, code: "TICKET_EXPIRED", error: "Phiên xác nhận hết hạn" },
      { status: 403, code: "TICKET_INVALID", error: "Ticket không hợp lệ" },
      { status: 409, code: "ALREADY_LINKED", error: "Đã liên kết tài khoản khác" },
      {
        status: 429,
        code: "TOO_MANY_ATTEMPTS",
        error: "Quá giới hạn",
        retryAfter: 90,
      },
    ]

    for (const c of cases) {
      setFetchMock((url) => {
        if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
          return zaloOk(`zalo_cf_err_${c.code}`)
        }
        if (url === "https://sp.example.test/api/zma/internal/link-confirm") {
          return jsonResponse(
            {
              code: c.code,
              error: c.error,
              ...(c.retryAfter ? { retry_after_seconds: c.retryAfter } : {}),
            },
            c.status,
            c.retryAfter ? { "Retry-After": String(c.retryAfter) } : {}
          )
        }
        throw new Error(`Unexpected fetch: ${url}`)
      })

      const res = await linkConfirmPost(
        makeJsonReq("/api/zma/auth/link-confirm", {
          access_token: "tok_cf_err",
          confirm_ticket: "ticket_x",
          tenant_id: "spartronics",
        })
      )
      assert.equal(res.status, c.status)
      const data = await res.json()
      assert.equal(data.code, c.code)
      assert.equal(data.error, c.error)
      assert.equal(data.tenant_id, "spartronics")
      if (c.retryAfter) {
        assert.equal(res.headers.get("retry-after"), String(c.retryAfter))
        assert.equal(data.retry_after_seconds, c.retryAfter)
      }
    }
  })

  it("returns 502 TENANT_NOT_UPGRADED when backend link-confirm returns 404 without code", async () => {
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_cf_old")
      }
      if (url === "https://zavn.example.test/api/zma/internal/link-confirm") {
        return jsonResponse({ error: "Not Found" }, 404)
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await linkConfirmPost(
      makeJsonReq("/api/zma/auth/link-confirm", {
        access_token: "tok_old_cf",
        confirm_ticket: "ticket_123",
        tenant_id: "zavn",
      })
    )

    assert.equal(res.status, 502)
    const data = await res.json()
    assert.equal(data.code, "TENANT_NOT_UPGRADED")
    assert.equal(data.tenant_id, "zavn")
  })

  it("rejects missing tenant_id with 400 TENANT_REQUIRED in multi-tenant mode without leaking ticket", async () => {
    setFetchMock((url) => {
      throw new Error(`Should not call any backend or Zalo when missing tenant_id: ${url}`)
    })

    const res = await linkConfirmPost(
      makeJsonReq("/api/zma/auth/link-confirm", {
        access_token: "tok_missing_tenant",
        confirm_ticket: "opaque_ticket_without_prefix",
      })
    )

    assert.equal(res.status, 400)
    const data = await res.json()
    assert.equal(data.code, "TENANT_REQUIRED")
    assert.equal(calls.length, 0)
  })

  it("clears prior PHONE_MISMATCH failure counter after successful link-confirm", async () => {
    const uid = "zalo_clear_guard_1"
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk(uid)
      }
      if (url === "https://sp.example.test/api/zma/internal/link-preview") {
        return jsonResponse(
          { code: "PHONE_MISMATCH", error: "Sai 4 số cuối" },
          403
        )
      }
      if (url === "https://sp.example.test/api/zma/internal/link-confirm") {
        return jsonResponse({
          token: "jwt_ok",
          employee: { id: 1, employee_code: "SP01", full_name: "Test" },
        })
      }
      if (url.endsWith("/api/zma/internal/resolve-session")) {
        return jsonResponse({ status: "not_found" })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    // 4 mismatches (one away from lockout)
    for (let i = 0; i < 4; i += 1) {
      const r = await linkPreviewPost(
        makeJsonReq("/api/zma/auth/link-preview", {
          access_token: "tok_cg",
          employee_code: "SP01",
          tenant_id: "spartronics",
          phone_last4: "0000",
        })
      )
      assert.equal(r.status, 403)
    }

    // Confirm succeeds and clears guard
    const ok = await linkConfirmPost(
      makeJsonReq("/api/zma/auth/link-confirm", {
        access_token: "tok_cg",
        confirm_ticket: "ticket_cg",
        tenant_id: "spartronics",
      })
    )
    assert.equal(ok.status, 200)

    // Another mismatch should be 403 (not 429 lockout)
    const afterConfirm = await linkPreviewPost(
      makeJsonReq("/api/zma/auth/link-preview", {
        access_token: "tok_cg",
        employee_code: "SP01",
        tenant_id: "spartronics",
        phone_last4: "0000",
      })
    )
    assert.equal(afterConfirm.status, 403)
  })
})

describe("POST /api/zma/auth/link-report", () => {
  it("forwards report with note & zalo_name when tenant_id is provided and returns { ok: true }", async () => {
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_rep_1", "Lê Tuấn")
      }
      if (url === "https://sp.example.test/api/zma/internal/link-report") {
        return jsonResponse({ ok: true })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await linkReportPost(
      makeJsonReq("/api/zma/auth/link-report", {
        access_token: "tok_rep",
        employee_code: "SP04902",
        tenant_id: "spartronics",
        note: "  Tôi đổi số Zalo mới  ",
      })
    )

    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })

    const backendCall = calls.find((c) =>
      c.url.endsWith("/api/zma/internal/link-report")
    )
    assert.ok(backendCall)
    assert.equal(backendCall.headers["x-zma-gateway-secret"], TEST_SECRET)
    assert.deepEqual(backendCall.body, {
      zalo_user_id: "zalo_rep_1",
      zalo_name: "Lê Tuấn",
      employee_code: "SP04902",
      note: "Tôi đổi số Zalo mới",
    })
  })

  it("does not leak existence: returns 200 { ok: true } when backend returns 404 EMPLOYEE_NOT_FOUND", async () => {
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_rep_2")
      }
      if (url === "https://sp.example.test/api/zma/internal/link-report") {
        return jsonResponse(
          { code: "EMPLOYEE_NOT_FOUND", error: "Không tồn tại" },
          404
        )
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await linkReportPost(
      makeJsonReq("/api/zma/auth/link-report", {
        access_token: "tok_rep_nf",
        employee_code: "NONEXISTENT",
        tenant_id: "spartronics",
      })
    )

    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
  })

  it("auto-discovers tenant when tenant_id omitted, and still returns { ok: true } when code is not found anywhere", async () => {
    // Case 1: found on zavn
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_rep_auto_1", "Phạm Ngọc")
      }
      if (url === "https://zavn.example.test/api/zma/internal/lookup-employee") {
        return jsonResponse({ found: true })
      }
      if (url.endsWith("/api/zma/internal/lookup-employee")) {
        return jsonResponse({ found: false })
      }
      if (url === "https://zavn.example.test/api/zma/internal/link-report") {
        return jsonResponse({ ok: true })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const resFound = await linkReportPost(
      makeJsonReq("/api/zma/auth/link-report", {
        access_token: "tok_rep_auto_1",
        employee_code: "ZV900",
        note: "Nhầm tài khoản",
      })
    )
    assert.equal(resFound.status, 200)
    assert.deepEqual(await resFound.json(), { ok: true })
    assert.equal(
      calls.some(
        (c) => c.url === "https://zavn.example.test/api/zma/internal/link-report"
      ),
      true
    )

    // Case 2: not found on any tenant -> still { ok: true }
    calls = []
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_rep_auto_2")
      }
      if (url.endsWith("/api/zma/internal/lookup-employee")) {
        return jsonResponse({ found: false })
      }
      throw new Error(`Should not call link-report when not found: ${url}`)
    })

    const resMissing = await linkReportPost(
      makeJsonReq("/api/zma/auth/link-report", {
        access_token: "tok_rep_auto_2",
        employee_code: "GHOST999",
      })
    )
    assert.equal(resMissing.status, 200)
    assert.deepEqual(await resMissing.json(), { ok: true })
  })

  it("forwards 429 + Retry-After and maps unupgraded 404 without code to 502 TENANT_NOT_UPGRADED", async () => {
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_rep_429")
      }
      if (url === "https://sp.example.test/api/zma/internal/link-report") {
        return jsonResponse(
          {
            code: "TOO_MANY_ATTEMPTS",
            error: "Gửi báo cáo quá nhanh",
            retry_after_seconds: 120,
          },
          429,
          { "Retry-After": "120" }
        )
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res429 = await linkReportPost(
      makeJsonReq("/api/zma/auth/link-report", {
        access_token: "tok_rep_429",
        employee_code: "SP04902",
        tenant_id: "spartronics",
      })
    )
    assert.equal(res429.status, 429)
    assert.equal(res429.headers.get("retry-after"), "120")
    const body429 = await res429.json()
    assert.equal(body429.code, "TOO_MANY_ATTEMPTS")
    assert.equal(body429.retry_after_seconds, 120)

    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return zaloOk("zalo_rep_old")
      }
      if (url === "https://hafu.example.test/api/zma/internal/link-report") {
        return new Response("Not Found", { status: 404 })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const resOld = await linkReportPost(
      makeJsonReq("/api/zma/auth/link-report", {
        access_token: "tok_rep_old",
        employee_code: "HF001",
        tenant_id: "hafu",
      })
    )
    assert.equal(resOld.status, 502)
    const bodyOld = await resOld.json()
    assert.equal(bodyOld.code, "TENANT_NOT_UPGRADED")
    assert.equal(bodyOld.tenant_id, "hafu")
  })
})

describe("Auth errors & CORS OPTIONS", () => {
  it("returns 401 ZALO_TOKEN_INVALID when Zalo rejects access_token", async () => {
    setFetchMock((url) => {
      if (url.startsWith(`${ZALO_GRAPH_BASE}/me`)) {
        return jsonResponse({ error: -216, message: "Invalid access token" }, 200)
      }
      throw new Error(`Should not call backend when Zalo rejects token: ${url}`)
    })

    for (const [fn, path, body] of [
      [
        linkPreviewPost,
        "/api/zma/auth/link-preview",
        { access_token: "bad", employee_code: "SP01", tenant_id: "spartronics" },
      ],
      [
        linkConfirmPost,
        "/api/zma/auth/link-confirm",
        {
          access_token: "bad",
          confirm_ticket: "t1",
          tenant_id: "spartronics",
        },
      ],
      [
        linkReportPost,
        "/api/zma/auth/link-report",
        { access_token: "bad", employee_code: "SP01", tenant_id: "spartronics" },
      ],
    ] as const) {
      const res = await fn(makeJsonReq(path, body))
      assert.equal(res.status, 401)
      const data = await res.json()
      assert.equal(data.code, "ZALO_TOKEN_INVALID")
    }
  })

  it("handles CORS preflight OPTIONS on all 3 routes", () => {
    for (const opt of [
      linkPreviewOptions,
      linkConfirmOptions,
      linkReportOptions,
    ]) {
      const res = opt()
      assert.equal(res.status, 204)
      assert.equal(res.headers.get("access-control-allow-origin"), "*")
    }
  })
})
