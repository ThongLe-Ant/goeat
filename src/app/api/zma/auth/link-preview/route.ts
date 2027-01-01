/**
 * POST /api/zma/auth/link-preview — Bước 1 liên kết tài khoản Zalo 2 bước.
 *
 * Body: `{ access_token, employee_code, tenant_id?, phone_last4? }`.
 * - Xác thực `access_token` qua Zalo Graph và áp dụng giới hạn tần suất / khoá chống dò
 *   (bruteforce 4 số cuối SĐT & dò mã NV) y như `/api/zma/auth/link`.
 * - Chọn đơn vị: có `tenant_id` gọi thẳng; không có thì dò song song qua `internal/lookup-employee`
 *   (khớp >= 2 trả `409 TENANT_AMBIGUOUS`, không khớp trả `404 EMPLOYEE_NOT_FOUND`).
 * - Gọi `POST {apiBase}/api/zma/internal/link-preview`, trả nguyên kết quả preview
 *   và bổ sung `tenant` (dạng public tenant) + `apiBase`. KHÔNG BAO GIỜ ghi liên kết ở bước này.
 */
import { findAppTenant, requireZmaApp } from "@/lib/zma-gateway/apps"
import {
  checkDistinctCodeQuota,
  checkGatewayRateLimit,
  checkZaloLinkLockout,
  clientIpOf,
  recordZaloPhoneFailure,
  zmaJson,
  zmaOptionsResponse,
} from "@/lib/zma-gateway/http"
import {
  extractBackendCode,
  forwardBackendError,
  isTenantNotUpgraded,
  lookupOnTenant,
  rateLimitErrorResponse,
  readBackendJson,
  tenantNotUpgradedResponse,
} from "@/lib/zma-gateway/internal"
import {
  gatewayInternalSecret,
  toPublicTenant,
  type ZmaTenantConfig,
} from "@/lib/zma-gateway/tenants"
import {
  fetchZaloIdentity,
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
    return rateLimitErrorResponse(
      "Bạn thao tác quá nhanh, vui lòng thử lại sau ít phút.",
      rl.retryAfterSeconds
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
    employee_code?: string
    tenant_id?: string
    phone_last4?: string
  } | null

  const app = requireZmaApp(body?.app_id)
  if (app instanceof Response) return app

  const accessToken = body?.access_token?.trim()
  const employeeCode = body?.employee_code?.trim()
  const rawTenantId = body?.tenant_id?.trim()
  const phoneLast4 = body?.phone_last4?.replace(/\D/g, "") || undefined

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
      return rateLimitErrorResponse(
        "Bạn nhập sai quá nhiều lần. Vui lòng thử lại sau 15 phút hoặc liên hệ HR để hỗ trợ.",
        lock.retryAfterSeconds
      )
    }

    const probeQuota = checkDistinctCodeQuota(identity.id, employeeCode)
    if (!probeQuota.allowed) {
      return rateLimitErrorResponse(
        "Bạn đã thử quá nhiều mã nhân viên trong ngày. Vui lòng liên hệ HR để cấp mã kích hoạt.",
        probeQuota.retryAfterSeconds
      )
    }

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
      `${targetTenant.apiBase}/api/zma/internal/link-preview`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-zma-gateway-secret": secret,
        },
        body: JSON.stringify({
          zalo_user_id: identity.id,
          ...(identity.name ? { zalo_name: identity.name } : {}),
          employee_code: employeeCode,
          ...(phoneLast4 ? { phone_last4: phoneLast4 } : {}),
        }),
        cache: "no-store",
        signal: AbortSignal.timeout(8_000),
      }
    )

    const parsed = await readBackendJson(res)

    if (!res.ok) {
      if (isTenantNotUpgraded(res, parsed)) {
        return tenantNotUpgradedResponse(targetTenant)
      }
      if (extractBackendCode(parsed) === "PHONE_MISMATCH") {
        const fail = recordZaloPhoneFailure(identity.id)
        if (fail.locked) {
          return rateLimitErrorResponse(
            "Bạn nhập sai quá 5 lần. Tài khoản tạm khóa xác thực 15 phút — vui lòng liên hệ HR để kiểm tra.",
            fail.retryAfterSeconds
          )
        }
      }
      return forwardBackendError(
        res,
        parsed,
        targetTenant,
        "Không kiểm tra được hồ sơ nhân viên."
      )
    }

    if (
      !parsed ||
      typeof parsed.confirm_ticket !== "string" ||
      !parsed.confirm_ticket.trim()
    ) {
      return zmaJson(
        {
          code: "BACKEND_INVALID_RESPONSE",
          tenant_id: targetTenant.id,
          error: "Máy chủ đơn vị trả về dữ liệu xác nhận không hợp lệ.",
        },
        { status: 502 }
      )
    }

    const pub = toPublicTenant(targetTenant)
    return zmaJson({
      ...parsed,
      tenant: pub,
      apiBase: targetTenant.apiBase,
    })
  } catch (err) {
    if (err instanceof GatewayAuthError) {
      return zmaJson(
        { code: err.code, error: err.message },
        { status: err.status }
      )
    }
    console.error("[zma-gateway] /auth/link-preview error:", err)
    return zmaJson(
      { error: "Không kết nối được máy chủ đơn vị. Vui lòng thử lại." },
      { status: 502 }
    )
  }
}
