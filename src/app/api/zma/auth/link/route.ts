/**
 * POST /api/zma/auth/link — Liên kết tài khoản Zalo với mã nhân viên tại đơn vị đã chọn.
 *
 * Body: `{ access_token, phone_token, tenant_id, employee_code }`.
 * Gateway đổi token Zalo 1 lần rồi gửi `(zalo_user_id, phone, employee_code)` tới
 * backend của đơn vị `tenant_id` qua kênh nội bộ `/api/zma/internal/link-employee`.
 */
import {
  checkGatewayRateLimit,
  clientIpOf,
  zmaJson,
  zmaOptionsResponse,
} from "@/lib/zma-gateway/http"
import {
  findTenantById,
  gatewayInternalSecret,
  toPublicTenant,
} from "@/lib/zma-gateway/tenants"
import {
  fetchZaloIdentity,
  fetchZaloPhone,
  GatewayAuthError,
} from "@/lib/zma-gateway/zalo-graph"

export const dynamic = "force-dynamic"
export const OPTIONS = zmaOptionsResponse

export async function POST(req: Request) {
  const rl = checkGatewayRateLimit(`gw:link:${clientIpOf(req)}`, {
    windowMs: 60_000,
    max: 20,
  })
  if (!rl.allowed) {
    return zmaJson(
      { error: "Bạn thao tác quá nhanh, vui lòng thử lại sau ít phút." },
      {
        status: 429,
        headers: { "Retry-After": String(rl.retryAfterSeconds) },
      }
    )
  }

  const secret = gatewayInternalSecret()
  if (!secret) {
    return zmaJson(
      {
        code: "GATEWAY_MISCONFIGURED",
        error: "Máy chủ Gateway chưa cấu hình ZMA_GATEWAY_SECRET.",
      },
      { status: 500 }
    )
  }

  const body = (await req.json().catch(() => null)) as {
    access_token?: string
    phone_token?: string
    phone_last4?: string
    tenant_id?: string
    employee_code?: string
  } | null

  const accessToken = body?.access_token?.trim()
  const phoneToken = body?.phone_token?.trim()
  const phoneLast4 = body?.phone_last4?.replace(/\D/g, "") || undefined
  const employeeCode = body?.employee_code?.trim()
  const tenant = findTenantById(body?.tenant_id)

  if (!accessToken || !employeeCode || !tenant) {
    return zmaJson(
      { error: "Vui lòng chọn đơn vị và nhập đầy đủ mã nhân viên." },
      { status: 400 }
    )
  }

  try {
    const identity = await fetchZaloIdentity(accessToken)
    const phone = phoneToken
      ? await fetchZaloPhone(accessToken, phoneToken)
      : undefined

    const res = await fetch(
      `${tenant.apiBase}/api/zma/internal/link-employee`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-zma-gateway-secret": secret,
        },
        body: JSON.stringify({
          zalo_user_id: identity.id,
          employee_code: employeeCode,
          ...(phone ? { phone } : {}),
          ...(phoneLast4 ? { phone_last4: phoneLast4 } : {}),
        }),
        cache: "no-store",
        signal: AbortSignal.timeout(8_000),
      }
    )
    const json = (await res.json().catch(() => ({}))) as {
      token?: string
      employee?: Record<string, unknown>
      code?: string
      error?: string
      message?: string
    }

    if (!res.ok) {
      return zmaJson(
        {
          code: json.code,
          error:
            json.error ||
            json.message ||
            "Không liên kết được hồ sơ nhân viên.",
        },
        { status: res.status }
      )
    }

    const pub = toPublicTenant(tenant)
    return zmaJson({
      mode: "authenticated",
      tenant: pub,
      apiBase: tenant.apiBase,
      token: json.token,
      employee: json.employee,
      matches: [
        {
          tenant: pub,
          apiBase: tenant.apiBase,
          token: json.token,
          employee: json.employee,
        },
      ],
    })
  } catch (err) {
    if (err instanceof GatewayAuthError) {
      return zmaJson(
        { code: err.code, error: err.message },
        { status: err.status }
      )
    }
    console.error("[zma-gateway] /auth/link error:", err)
    return zmaJson(
      { error: "Không kết nối được máy chủ đơn vị. Vui lòng thử lại." },
      { status: 502 }
    )
  }
}
