/**
 * POST /api/zma/auth/link — Liên kết tài khoản Zalo với mã nhân viên / mã thẻ.
 *
 * Body: `{ access_token, employee_code, tenant_id?, phone_token?, phone_last4? }`.
 * - Nếu có `tenant_id`: gửi thẳng tới `/api/zma/internal/link-employee` của đơn vị đó.
 * - Nếu KHÔNG có `tenant_id` (tự động dò nhà máy):
 *   1. Hỏi song song `/api/zma/internal/lookup-employee` (chỉ đọc, không trả PII) trên các đơn vị.
 *   2. Khớp đúng 1 đơn vị → tự động liên kết ở đơn vị đó.
 *   3. Khớp >= 2 đơn vị → trả `409 TENANT_AMBIGUOUS` kèm danh sách các đơn vị trùng mã để user chọn.
 *   4. Không khớp đơn vị nào → trả `404 EMPLOYEE_NOT_FOUND`.
 * - Sau khi liên kết xong, trả thêm `linkedTenants` (tất cả đơn vị mà `zalo_user_id` đã liên kết)
 *   để admin/nhân sự đa chi nhánh chuyển nhánh 1 chạm ngay lập tức.
 */
import { findAppTenant, requireZmaApp } from "@/lib/zma-gateway/apps"
import {
  checkDistinctCodeQuota,
  checkGatewayRateLimit,
  checkZaloLinkLockout,
  clearZaloLinkGuard,
  clientIpOf,
  recordZaloPhoneFailure,
  zmaJson,
  zmaOptionsResponse,
} from "@/lib/zma-gateway/http"
import {
  gatewayInternalSecret,
  toPublicTenant,
  type ZmaPublicTenant,
  type ZmaTenantConfig,
} from "@/lib/zma-gateway/tenants"
import {
  fetchZaloIdentity,
  fetchZaloPhone,
  GatewayAuthError,
} from "@/lib/zma-gateway/zalo-graph"

export const dynamic = "force-dynamic"
export const OPTIONS = zmaOptionsResponse

async function lookupOnTenant(
  tenant: ZmaTenantConfig,
  secret: string,
  payload: { zalo_user_id: string; employee_code: string }
): Promise<
  | { kind: "found"; tenant: ZmaTenantConfig }
  | { kind: "none" }
  | { kind: "unavailable"; tenant: ZmaTenantConfig }
> {
  try {
    const res = await fetch(
      `${tenant.apiBase}/api/zma/internal/lookup-employee`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-zma-gateway-secret": secret,
        },
        body: JSON.stringify(payload),
        cache: "no-store",
        signal: AbortSignal.timeout(5_000),
      }
    )
    if (res.status === 404) {
      return { kind: "none" }
    }
    if (!res.ok) {
      console.warn(
        `[zma-gateway] lookup ${tenant.id} returned HTTP ${res.status}`
      )
      return { kind: "unavailable", tenant }
    }
    const json = (await res.json().catch(() => null)) as {
      found?: boolean
    } | null
    if (!json) return { kind: "unavailable", tenant }
    return json.found ? { kind: "found", tenant } : { kind: "none" }
  } catch (err) {
    console.warn(`[zma-gateway] lookup ${tenant.id} failed:`, err)
    return { kind: "unavailable", tenant }
  }
}

async function isLinkedOnTenant(
  tenant: ZmaTenantConfig,
  secret: string,
  zaloUserId: string
): Promise<boolean> {
  try {
    const res = await fetch(
      `${tenant.apiBase}/api/zma/internal/resolve-session`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-zma-gateway-secret": secret,
        },
        body: JSON.stringify({ zalo_user_id: zaloUserId }),
        cache: "no-store",
        signal: AbortSignal.timeout(3_500),
      }
    )
    if (!res.ok) return false
    const json = (await res.json().catch(() => null)) as {
      status?: string
    } | null
    return json?.status === "ok"
  } catch {
    return false
  }
}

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
    app_id?: string
    access_token?: string
    phone_token?: string
    phone_last4?: string
    tenant_id?: string
    employee_code?: string
  } | null

  const app = requireZmaApp(body?.app_id)
  if (app instanceof Response) return app

  const accessToken = body?.access_token?.trim()
  const phoneToken = body?.phone_token?.trim()
  const phoneLast4 = body?.phone_last4?.replace(/\D/g, "") || undefined
  const employeeCode = body?.employee_code?.trim()
  const rawTenantId = body?.tenant_id?.trim()

  if (!accessToken || !employeeCode) {
    return zmaJson(
      { error: "Vui lòng nhập đầy đủ mã nhân viên hoặc quét thẻ nhân viên." },
      { status: 400 }
    )
  }

  const allTenants = app.tenants
  let targetTenant: ZmaTenantConfig | null = null
  if (rawTenantId) {
    targetTenant = findAppTenant(app, rawTenantId)
    if (!targetTenant) {
      return zmaJson({ error: "Đơn vị nhà máy không hợp lệ." }, { status: 400 })
    }
  }

  try {
    const identity = await fetchZaloIdentity(accessToken, app.appSecret)

    // Chống brute-force 4 số cuối SĐT & đoán mã NV theo từng zalo_user_id.
    const lock = checkZaloLinkLockout(identity.id)
    if (lock.locked) {
      return zmaJson(
        {
          code: "TOO_MANY_ATTEMPTS",
          error:
            "Bạn nhập sai quá nhiều lần. Vui lòng thử lại sau 15 phút hoặc liên hệ HR để hỗ trợ.",
        },
        {
          status: 429,
          headers: { "Retry-After": String(lock.retryAfterSeconds) },
        }
      )
    }
    const probeQuota = checkDistinctCodeQuota(identity.id, employeeCode)
    if (!probeQuota.allowed) {
      return zmaJson(
        {
          code: "TOO_MANY_ATTEMPTS",
          error:
            "Bạn đã thử quá nhiều mã nhân viên trong ngày. Vui lòng liên hệ HR để cấp mã kích hoạt.",
        },
        {
          status: 429,
          headers: { "Retry-After": String(probeQuota.retryAfterSeconds) },
        }
      )
    }

    const phone = phoneToken
      ? await fetchZaloPhone(accessToken, phoneToken, app.appSecret)
      : undefined

    // Khi không truyền tenant_id: tự động dò song song các nhà máy (chỉ đọc, không lộ PII).
    if (!targetTenant) {
      const lookups = await Promise.all(
        allTenants.map((t) =>
          lookupOnTenant(t, secret, {
            zalo_user_id: identity.id,
            employee_code: employeeCode,
          })
        )
      )
      const found = lookups
        .filter(
          (r): r is { kind: "found"; tenant: ZmaTenantConfig } =>
            r.kind === "found"
        )
        .map((r) => r.tenant)

      if (found.length === 0) {
        const unavailable = lookups.filter((r) => r.kind === "unavailable")
        if (unavailable.length > 0) {
          return zmaJson(
            {
              code: "BACKEND_UNAVAILABLE",
              error:
                "Hệ thống máy chủ nhà máy đang tạm bận. Vui lòng thử lại sau ít phút.",
            },
            { status: 503 }
          )
        }
        return zmaJson(
          {
            code: "EMPLOYEE_NOT_FOUND",
            error: "Không tìm thấy mã nhân viên hoặc mã thẻ này.",
          },
          { status: 404 }
        )
      }

      if (found.length > 1) {
        return zmaJson(
          {
            code: "TENANT_AMBIGUOUS",
            error:
              "Mã này tồn tại ở nhiều đơn vị. Vui lòng chọn đúng đơn vị làm việc của bạn.",
            tenants: found.map(toPublicTenant),
          },
          { status: 409 }
        )
      }

      targetTenant = found[0]
    }

    const res = await fetch(
      `${targetTenant.apiBase}/api/zma/internal/link-employee`,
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
      if (json.code === "PHONE_MISMATCH") {
        const fail = recordZaloPhoneFailure(identity.id)
        if (fail.locked) {
          return zmaJson(
            {
              code: "TOO_MANY_ATTEMPTS",
              error:
                "Bạn nhập sai quá 5 lần. Tài khoản tạm khóa xác thực 15 phút — vui lòng liên hệ HR để kiểm tra.",
            },
            {
              status: 429,
              headers: { "Retry-After": String(fail.retryAfterSeconds) },
            }
          )
        }
      }
      return zmaJson(
        {
          code: json.code,
          tenant_id: targetTenant.id,
          error:
            json.error ||
            json.message ||
            "Không liên kết được hồ sơ nhân viên.",
        },
        { status: res.status }
      )
    }

    clearZaloLinkGuard(identity.id)

    const pub = toPublicTenant(targetTenant)
    const otherTenants = allTenants.filter((t) => t.id !== targetTenant!.id)
    const otherLinkedChecks = await Promise.all(
      otherTenants.map(async (t) =>
        (await isLinkedOnTenant(t, secret, identity.id))
          ? toPublicTenant(t)
          : null
      )
    )
    const linkedTenants: ZmaPublicTenant[] = [
      pub,
      ...otherLinkedChecks.filter((t): t is ZmaPublicTenant => t !== null),
    ]

    return zmaJson({
      mode: "authenticated",
      tenant: pub,
      apiBase: targetTenant.apiBase,
      token: json.token,
      employee: json.employee,
      linkedTenants,
      matches: [
        {
          tenant: pub,
          apiBase: targetTenant.apiBase,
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
