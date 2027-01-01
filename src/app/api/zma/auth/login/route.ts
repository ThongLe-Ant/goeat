/**
 * POST /api/zma/auth/login — Cổng đăng nhập & định tuyến đơn vị theo SĐT Zalo.
 *
 * Luồng:
 *  1. Đổi `access_token` + `phone_token` ĐÚNG 1 LẦN qua Zalo Graph (VN relay).
 *  2. Tra cứu song song các nhà máy (Spartronics, ZAVN, HAFU...) qua kênh nội bộ
 *     `/api/zma/internal/resolve-session` (kèm `x-zma-gateway-secret`).
 *  3. Khớp 1 đơn vị → trả thẳng `{ mode: "authenticated", tenant, apiBase, token, employee }`.
 *     Khớp >1 đơn vị → trả `{ mode: "choose_tenant", matches }` để người dùng chọn.
 *     Không khớp → trả `404 { code: "NEED_LINK", tenants }`.
 */
import { findAppTenant, requireZmaApp } from "@/lib/zma-gateway/apps"
import {
  checkGatewayRateLimit,
  clientIpOf,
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

interface ResolveBackendResponse {
  status: "ok" | "not_found" | "ambiguous" | "already_linked"
  token?: string
  employee?: Record<string, unknown>
  message?: string
}

interface TenantMatch {
  tenant: ZmaPublicTenant
  apiBase: string
  token: string
  employee: Record<string, unknown>
}

async function resolveOnTenant(
  tenant: ZmaTenantConfig,
  secret: string,
  payload: { zalo_user_id: string; phone?: string }
): Promise<
  | { kind: "ok"; match: TenantMatch }
  | { kind: "ambiguous"; tenantId: string; message: string }
  | { kind: "already_linked"; tenantId: string; message: string }
  | { kind: "unavailable"; tenantId: string }
  | { kind: "none" }
> {
  try {
    const res = await fetch(
      `${tenant.apiBase}/api/zma/internal/resolve-session`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-zma-gateway-secret": secret,
        },
        body: JSON.stringify(payload),
        cache: "no-store",
        signal: AbortSignal.timeout(6_000),
      }
    )
    if (res.status === 404) {
      // Backend chưa triển khai /api/zma/internal/* (VD trong giai đoạn cuốn chiếu) → bỏ qua êm.
      return { kind: "none" }
    }
    if (!res.ok) {
      console.warn(
        `[zma-gateway] resolve ${tenant.id} returned HTTP ${res.status}`
      )
      return { kind: "unavailable", tenantId: tenant.id }
    }
    const json = (await res
      .json()
      .catch(() => null)) as ResolveBackendResponse | null
    if (!json) return { kind: "unavailable", tenantId: tenant.id }

    if (json.status === "ok" && json.token && json.employee) {
      return {
        kind: "ok",
        match: {
          tenant: toPublicTenant(tenant),
          apiBase: tenant.apiBase,
          token: json.token,
          employee: json.employee,
        },
      }
    }
    if (json.status === "ambiguous") {
      return {
        kind: "ambiguous",
        tenantId: tenant.id,
        message:
          json.message ||
          "Số điện thoại trùng nhiều hồ sơ nhân viên. Vui lòng nhập mã nhân viên để xác nhận.",
      }
    }
    if (json.status === "already_linked") {
      return {
        kind: "already_linked",
        tenantId: tenant.id,
        message:
          json.message ||
          "Hồ sơ này đã liên kết với một tài khoản Zalo khác. Liên hệ HR để gỡ.",
      }
    }
    return { kind: "none" }
  } catch (err) {
    console.warn(`[zma-gateway] resolve ${tenant.id} failed:`, err)
    return { kind: "unavailable", tenantId: tenant.id }
  }
}

export async function POST(req: Request) {
  const rl = checkGatewayRateLimit(`gw:login:${clientIpOf(req)}`, {
    windowMs: 60_000,
    max: 60,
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
    tenant_id?: string
  } | null

  const app = requireZmaApp(body?.app_id)
  if (app instanceof Response) return app

  const accessToken = body?.access_token?.trim()
  const phoneToken = body?.phone_token?.trim()
  if (!accessToken) {
    return zmaJson({ error: "Thiếu access_token." }, { status: 400 })
  }

  try {
    const identity = await fetchZaloIdentity(accessToken, app.appSecret)
    const phone = phoneToken
      ? await fetchZaloPhone(accessToken, phoneToken, app.appSecret)
      : undefined

    const allTenants = app.tenants
    const preferred = body?.tenant_id
      ? findAppTenant(app, body.tenant_id)
      : null

    // Luôn dò song song tất cả các đơn vị để giữ đầy đủ danh sách đơn vị đã liên kết
    // cho nhân sự/admin đa chi nhánh (tránh lỗi bị kẹt ở 1 đơn vị khi đã lưu tenant_id).
    const settled = await Promise.all(
      allTenants.map((t) =>
        resolveOnTenant(t, secret, {
          zalo_user_id: identity.id,
          ...(phone ? { phone } : {}),
        })
      )
    )

    const matches = settled
      .filter((r): r is { kind: "ok"; match: TenantMatch } => r.kind === "ok")
      .map((r) => r.match)

    const linkedTenants = matches.map((m) => m.tenant)

    if (preferred) {
      const preferredMatch = matches.find((m) => m.tenant.id === preferred.id)
      if (preferredMatch) {
        return zmaJson({
          mode: "authenticated",
          tenant: preferredMatch.tenant,
          apiBase: preferredMatch.apiBase,
          token: preferredMatch.token,
          employee: preferredMatch.employee,
          linkedTenants,
        })
      }
    }

    if (matches.length === 1) {
      const only = matches[0]
      return zmaJson({
        mode: "authenticated",
        tenant: only.tenant,
        apiBase: only.apiBase,
        token: only.token,
        employee: only.employee,
        linkedTenants,
      })
    }

    if (matches.length > 1) {
      return zmaJson({
        mode: "choose_tenant",
        matches,
        linkedTenants,
      })
    }

    const ambiguous = settled.find(
      (r): r is { kind: "ambiguous"; tenantId: string; message: string } =>
        r.kind === "ambiguous"
    )
    if (ambiguous) {
      return zmaJson(
        {
          code: "PHONE_AMBIGUOUS",
          tenant_id: ambiguous.tenantId,
          error: ambiguous.message,
          tenants: allTenants.map(toPublicTenant),
        },
        { status: 409 }
      )
    }

    const alreadyLinked = settled.find(
      (r): r is { kind: "already_linked"; tenantId: string; message: string } =>
        r.kind === "already_linked"
    )
    if (alreadyLinked) {
      return zmaJson(
        {
          code: "ALREADY_LINKED",
          tenant_id: alreadyLinked.tenantId,
          error: alreadyLinked.message,
        },
        { status: 409 }
      )
    }

    const unavailable = settled.filter((r) => r.kind === "unavailable")
    if (unavailable.length > 0) {
      return zmaJson(
        {
          code: "BACKEND_UNAVAILABLE",
          error:
            "Hệ thống máy chủ nhà máy đang tạm bận hoặc bảo trì. Vui lòng thử lại sau ít phút.",
        },
        { status: 503 }
      )
    }

    return zmaJson(
      {
        code: "NEED_LINK",
        error: "Chọn đơn vị nhà máy và nhập mã nhân viên để xác thực hồ sơ.",
        tenants: allTenants.map(toPublicTenant),
        zalo_profile: {
          name: identity.name,
          avatar: identity.avatar,
        },
      },
      { status: 404 }
    )
  } catch (err) {
    if (err instanceof GatewayAuthError) {
      return zmaJson(
        { code: err.code, error: err.message },
        { status: err.status }
      )
    }
    console.error("[zma-gateway] /auth/login error:", err)
    return zmaJson(
      { error: "Không kết nối được máy chủ xác thực. Vui lòng thử lại." },
      { status: 502 }
    )
  }
}
