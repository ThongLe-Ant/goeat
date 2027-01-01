import assert from "node:assert/strict"
import { createHash, createHmac } from "node:crypto"
import { after, before, beforeEach, describe, it } from "node:test"
import { POST as linkPost } from "@/app/api/zma/auth/link/route"
import { POST as linkConfirmPost } from "@/app/api/zma/auth/link-confirm/route"
import { POST as linkPhonePost } from "@/app/api/zma/auth/link-phone/route"
import { POST as linkPreviewPost } from "@/app/api/zma/auth/link-preview/route"
import { POST as linkReportPost } from "@/app/api/zma/auth/link-report/route"
import { POST as linkTokenPost } from "@/app/api/zma/auth/link-token/route"
import { POST as loginPost } from "@/app/api/zma/auth/login/route"
import { GET as tenantsGet } from "@/app/api/zma/tenants/route"
import { POST as webhookPost } from "@/app/api/zma/webhook/route"

const GRAPH = "https://zalo-graph.example.test"
const UNITS = ["spartronics", "zavn", "hafu"]
const ENV: Record<string, string> = {
  ZMA_GATEWAY_SECRET: "test-gateway-secret-0123456789",
  ZMA_TENANTS_JSON: JSON.stringify(
    UNITS.map((id) => ({
      id,
      name: id.toUpperCase(),
      shortName: id.toUpperCase(),
      apiBase: `https://${id}.example.test`,
      orderingMode: "opt_in_select",
      canteen: false,
      groupOrdering: false,
    }))
  ),
  ZALO_GRAPH_BASE_URL: GRAPH,
  ZALO_APP_ID: "1000",
  ZALO_APP_SECRET: "shared-secret",
  ZALO_MINIAPP_API_KEY: "shared-key",
  ZMA_APP_ZAVN_ID: "2000",
  ZMA_APP_ZAVN_SECRET: "zavn-secret",
  ZMA_APP_ZAVN_API_KEY: "zavn-key",
  // HAFU: có id nhưng quên secret.
  ZMA_APP_HAFU_ID: "3000",
}
const TOUCHED = [
  ...Object.keys(ENV),
  "ZMA_APP_HAFU_SECRET",
  "ZMA_APP_HAFU_API_KEY",
  "ZMA_APP_SPARTRONICS_ID",
  "ZMA_APP_SPARTRONICS_SECRET",
  "ZMA_APP_SPARTRONICS_API_KEY",
  "ZMA_ENABLED_TENANTS",
]
const savedEnv = Object.fromEntries(TOUCHED.map((k) => [k, process.env[k]]))
const originalFetch = globalThis.fetch

interface Call {
  url: string
  headers: Headers
  body: Record<string, unknown> | null
}
let calls: Call[] = []
let ipSeq = 0
let userSeq = 0

const unitCalls = () => calls.filter((c) => !c.url.startsWith(GRAPH))
const unitHosts = () =>
  [...new Set(unitCalls().map((c) => new URL(c.url).host.split(".")[0]))].sort()

function post(path: string, body: unknown, headers = {}): Request {
  ipSeq += 1
  return new Request(`https://gateway.example.test${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-forwarded-for": `10.30.0.${ipSeq}`,
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

function resetEnv() {
  for (const k of TOUCHED) delete process.env[k]
  Object.assign(process.env, ENV)
}

before(() => {
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = input instanceof Request ? input.url : String(input)
    calls.push({
      url,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    })
    if (url.startsWith(GRAPH)) {
      return Response.json({ id: `zalo-${userSeq}`, name: "Người thử" })
    }
    if (url.endsWith("/revoke-zalo")) return Response.json({ ok: true })
    return Response.json(
      { code: "EMPLOYEE_NOT_FOUND", error: "Không thấy" },
      { status: 404 }
    )
  }) as typeof fetch
})

beforeEach(() => {
  calls = []
  userSeq += 1
  resetEnv()
})

after(() => {
  globalThis.fetch = originalFetch
  for (const k of TOUCHED) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
})

const AUTH_ROUTES: [string, (r: Request) => Promise<Response>, object][] = [
  ["login", loginPost, {}],
  ["link", linkPost, { employee_code: "1001" }],
  ["link-phone", linkPhonePost, { phone_token: "p" }],
  ["link-preview", linkPreviewPost, { employee_code: "1001" }],
  ["link-confirm", linkConfirmPost, { confirm_ticket: "zavn.abc" }],
  ["link-report", linkReportPost, { employee_code: "1001" }],
  ["link-token", linkTokenPost, { link_token: "zavn.abc" }],
]

describe("Mỗi đơn vị một Mini App", () => {
  for (const [name, handler, extra] of AUTH_ROUTES) {
    const path = `/api/zma/auth/${name}`

    it(`${name}: app lạ bị từ chối, không gọi đi đâu`, async () => {
      const res = await handler(
        post(path, { app_id: "9999", access_token: "t", ...extra })
      )
      assert.equal(res.status, 403)
      assert.equal((await res.json()).code, "APP_NOT_ALLOWED")
      assert.equal(calls.length, 0)
    })

    it(`${name}: app riêng thiếu secret thì dừng, không hỏi Zalo`, async () => {
      const res = await handler(
        post(path, { app_id: "3000", access_token: "t", ...extra })
      )
      assert.equal(res.status, 500)
      assert.equal((await res.json()).code, "GATEWAY_MISCONFIGURED")
      assert.equal(calls.length, 0)
    })

    it(`${name}: app ZAVN ký bằng secret ZAVN và chỉ chạm ZAVN`, async () => {
      await handler(post(path, { app_id: "2000", access_token: "t", ...extra }))
      const graph = calls.find((c) => c.url.startsWith(GRAPH))
      assert.ok(graph)
      const proof = createHmac("sha256", "zavn-secret")
        .update("t")
        .digest("hex")
      assert.equal(graph.headers.get("appsecret_proof"), proof)
      for (const host of unitHosts()) assert.equal(host, "zavn")
      for (const c of unitCalls()) assert.equal(c.body?.app_id, undefined)
    })
  }

  it("app chung (bản cũ không gửi app_id) vẫn hỏi đủ mọi đơn vị", async () => {
    await loginPost(post("/api/zma/auth/login", { access_token: "t" }))
    assert.deepEqual(unitHosts(), ["hafu", "spartronics", "zavn"])
    const proof = createHmac("sha256", "shared-secret")
      .update("t")
      .digest("hex")
    assert.equal(calls[0].headers.get("appsecret_proof"), proof)
  })

  it("app ZAVN không xin vào được đơn vị khác bằng tenant_id", async () => {
    const res = await linkPreviewPost(
      post("/api/zma/auth/link-preview", {
        app_id: "2000",
        access_token: "t",
        employee_code: "1001",
        tenant_id: "spartronics",
      })
    )
    assert.ok(res.status >= 400)
    assert.equal(unitCalls().length, 0)
  })

  it("quét mã đơn vị khác: chỉ rõ app cần mở và không tiêu mã", async () => {
    const res = await linkTokenPost(
      post("/api/zma/auth/link-token", {
        app_id: "2000",
        access_token: "t",
        link_token: "hafu.abc",
      })
    )
    const body = await res.json()
    assert.equal(res.status, 409)
    assert.equal(body.code, "LINK_TOKEN_WRONG_APP")
    assert.equal(body.tenant_id, "hafu")
    assert.equal(calls.length, 0)
  })

  it("khoá app hiện tại về Spartronics dùng lại secret sẵn có", async () => {
    process.env.ZMA_APP_SPARTRONICS_ID = "1000"
    await loginPost(post("/api/zma/auth/login", { access_token: "t" }))
    assert.deepEqual(unitHosts(), ["spartronics"])
  })

  it("một id khai cho hai đơn vị thì từ chối", async () => {
    process.env.ZMA_APP_HAFU_ID = "2000"
    const res = await loginPost(
      post("/api/zma/auth/login", { app_id: "2000", access_token: "t" })
    )
    assert.equal(res.status, 403)
  })

  it("danh sách đơn vị theo app", async () => {
    const ids = async (q: string) => {
      const res = await tenantsGet(
        new Request(`https://gateway.example.test/api/zma/tenants${q}`)
      )
      return (await res.json()).data.map((t: { id: string }) => t.id)
    }
    assert.deepEqual(await ids(""), UNITS)
    assert.deepEqual(await ids("?app_id=1000"), UNITS)
    assert.deepEqual(await ids("?app_id=2000"), ["zavn"])
  })
})

describe("Webhook thu hồi quyền theo app", () => {
  const event = (appId: string | undefined, key: string) => {
    const payload = {
      ...(appId ? { appId } : {}),
      event: "user.revoke.consent",
      timestamp: 1,
      userId: "u1",
    }
    const content = Object.keys(payload)
      .sort()
      .map((k) => String(payload[k as keyof typeof payload]))
      .join("")
    const sig = createHash("sha256").update(`${content}${key}`).digest("hex")
    return post("/api/zma/webhook", payload, { "x-zevent-signature": sig })
  }

  it("app ZAVN chỉ gỡ ở ZAVN", async () => {
    const res = await webhookPost(event("2000", "zavn-key"))
    assert.equal(res.status, 200)
    assert.deepEqual(unitHosts(), ["zavn"])
  })

  it("app chung gỡ ở mọi đơn vị", async () => {
    const res = await webhookPost(event("1000", "shared-key"))
    assert.equal(res.status, 200)
    assert.deepEqual(unitHosts(), ["hafu", "spartronics", "zavn"])
  })

  it("khoá của app này không ký được cho app kia, app lạ bị từ chối", async () => {
    for (const [id, key] of [
      ["1000", "zavn-key"],
      ["2000", "shared-key"],
      ["9999", "shared-key"],
      [undefined, "zavn-key"],
    ] as const) {
      const res = await webhookPost(event(id, key))
      assert.equal(res.status, 401)
    }
    assert.equal(calls.length, 0)
  })
})
