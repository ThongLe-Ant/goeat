/**
 * POST /api/zma/auth/link-report — Báo HR khi mã nhân viên đã bị tài khoản Zalo khác liên kết.
 *
 * Body: `{ access_token, employee_code, tenant_id?, note?, ... }`.
 * - Xác thực `access_token` qua Zalo Graph.
 * - Luôn trả `200 { ok: true }` với yêu cầu hợp lệ — KHÔNG BAO GIỜ lộ mã nhân viên
 *   có tồn tại hay đã liên kết hay chưa.
 * - Nếu backend đơn vị trả `404` không có `code` (chưa nâng cấp) thì trả `502 TENANT_NOT_UPGRADED`;
 *   nếu backend trả `429` thì chuyển tiếp nguyên status, `retry_after_seconds` và header `Retry-After`.
 */
import { findAppTenant, requireZmaApp } from "@/lib/zma-gateway/apps"
import {
  checkGatewayRateLimit,
  clientIpOf,
  zmaJson,
  zmaOptionsResponse,
} from "@/lib/zma-gateway/http"
import {
  forwardBackendError,
  isTenantNotUpgraded,
  lookupOnTenant,
  rateLimitErrorResponse,
  readBackendJson,
  tenantNotUpgradedResponse,
} from "@/lib/zma-gateway/internal"
import {
  gatewayInternalSecret,
  type ZmaTenantConfig,
} from "@/lib/zma-gateway/tenants"
import {
  fetchZaloIdentity,
  GatewayAuthError,
} from "@/lib/zma-gateway/zalo-graph"

export const dynamic = "force-dynamic"
export const OPTIONS = zmaOptionsResponse

type ReportAttempt =
  | { kind: "ok" }
  | { kind: "not_upgraded"; tenant: ZmaTenantConfig }
  | {
      kind: "rate_limited"
      res: Response
      body: Record<string, unknown> | null
      tenant: ZmaTenantConfig
    }
  | { kind: "ignored" }
  | { kind: "error"; tenant: ZmaTenantConfig }

async function sendReportToTenant(
  tenant: ZmaTenantConfig,
  secret: string,
  payload: Record<string, unknown>
): Promise<ReportAttempt> {
  try {
    const res = await fetch(`${tenant.apiBase}/api/zma/internal/link-report`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-zma-gateway-secret": secret,
      },
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    })
    const parsed = await readBackendJson(res)
    if (res.ok) {
      return { kind: "ok" }
    }
    if (isTenantNotUpgraded(res, parsed)) {
      return { kind: "not_upgraded", tenant }
    }
    if (res.status === 429) {
      return { kind: "rate_limited", res, body: parsed, tenant }
    }
    if (res.status >= 500) {
      console.warn(
        `[zma-gateway] link-report ${tenant.id} returned HTTP ${res.status}`
      )
      return { kind: "error", tenant }
    }
    // Các lỗi 4xx có code (VD 404 EMPLOYEE_NOT_FOUND, 409...) được ẩn để không lộ sự tồn tại của mã NV.
    return { kind: "ignored" }
  } catch (err) {
    console.warn(`[zma-gateway] link-report ${tenant.id} failed:`, err)
    return { kind: "error", tenant }
  }
}

export async function POST(req: Request) {
  const rl = checkGatewayRateLimit(`gw:link-report:${clientIpOf(req)}`, {
    windowMs: 60_000,
    max: 15,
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

  const rawBody = (await req.json().catch(() => null)) as Record<
    string,
    unknown
  > | null
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return zmaJson(
      { error: "Vui lòng nhập đầy đủ mã nhân viên để gửi báo cáo." },
      { status: 400 }
    )
  }

  const app = requireZmaApp(rawBody.app_id)
  if (app instanceof Response) return app

  const accessToken =
    typeof rawBody.access_token === "string" ? rawBody.access_token.trim() : ""
  const employeeCode =
    typeof rawBody.employee_code === "string"
      ? rawBody.employee_code.trim()
      : ""
  const rawTenantId =
    typeof rawBody.tenant_id === "string" ? rawBody.tenant_id.trim() : ""

  if (!accessToken || !employeeCode) {
    return zmaJson(
      { error: "Vui lòng nhập đầy đủ mã nhân viên để gửi báo cáo." },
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

  // Chuyển tiếp các trường bổ sung hợp lệ (VD `note` từ Mini App), loại trừ các trường nội bộ/xác thực.
  const extraFields: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(rawBody)) {
    if (
      k === "access_token" ||
      k === "app_id" ||
      k === "employee_code" ||
      k === "tenant_id" ||
      k === "zalo_user_id" ||
      k === "zalo_name"
    ) {
      continue
    }
    if (k === "note" && typeof v === "string") {
      const trimmed = v.trim()
      if (trimmed) extraFields.note = trimmed
      continue
    }
    if (v !== undefined) {
      extraFields[k] = v
    }
  }

  try {
    const identity = await fetchZaloIdentity(accessToken, app.appSecret)

    const userRl = checkGatewayRateLimit(`gw:link-report-u:${identity.id}`, {
      windowMs: 60_000,
      max: 10,
    })
    if (!userRl.allowed) {
      return rateLimitErrorResponse(
        "Bạn thao tác quá nhanh, vui lòng thử lại sau ít phút.",
        userRl.retryAfterSeconds
      )
    }

    const backendPayload: Record<string, unknown> = {
      ...extraFields,
      zalo_user_id: identity.id,
      ...(identity.name ? { zalo_name: identity.name } : {}),
      employee_code: employeeCode,
    }

    if (targetTenant) {
      const attempt = await sendReportToTenant(
        targetTenant,
        secret,
        backendPayload
      )
      if (attempt.kind === "not_upgraded") {
        return tenantNotUpgradedResponse(targetTenant)
      }
      if (attempt.kind === "rate_limited") {
        return forwardBackendError(
          attempt.res,
          attempt.body,
          targetTenant,
          "Bạn thao tác quá nhanh, vui lòng thử lại sau ít phút."
        )
      }
      if (attempt.kind === "error") {
        return zmaJson(
          { error: "Không kết nối được máy chủ đơn vị. Vui lòng thử lại." },
          { status: 502 }
        )
      }
      return zmaJson({ ok: true })
    }

    // Không có tenant_id: dò các đơn vị có mã này, gửi báo cáo ngầm và luôn trả { ok: true }
    // khi không tìm thấy để không lộ mã nhân viên có tồn tại hay không.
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
      return zmaJson({ ok: true })
    }

    const attempts = await Promise.all(
      found.map((t) => sendReportToTenant(t, secret, backendPayload))
    )
    if (attempts.some((a) => a.kind === "ok")) {
      return zmaJson({ ok: true })
    }
    const rateLimited = attempts.find(
      (
        a
      ): a is {
        kind: "rate_limited"
        res: Response
        body: Record<string, unknown> | null
        tenant: ZmaTenantConfig
      } => a.kind === "rate_limited"
    )
    if (rateLimited) {
      return forwardBackendError(
        rateLimited.res,
        rateLimited.body,
        rateLimited.tenant,
        "Bạn thao tác quá nhanh, vui lòng thử lại sau ít phút."
      )
    }
    if (attempts.every((a) => a.kind === "not_upgraded")) {
      return tenantNotUpgradedResponse(found[0])
    }
    return zmaJson({ ok: true })
  } catch (err) {
    if (err instanceof GatewayAuthError) {
      return zmaJson(
        { code: err.code, error: err.message },
        { status: err.status }
      )
    }
    console.error("[zma-gateway] /auth/link-report error:", err)
    return zmaJson(
      { error: "Không kết nối được máy chủ đơn vị. Vui lòng thử lại." },
      { status: 502 }
    )
  }
}
