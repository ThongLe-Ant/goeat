/**
 * POST /api/zma/auth/link-token — Kích hoạt & liên kết tài khoản Zalo 1 chạm qua Magic Deep Link / Phiếu QR.
 *
 * Body: `{ access_token, link_token }` (format `link_token`: `<tenant_id>.<random_secret>`).
 * - Đổi `access_token` lấy `zalo_user_id`.
 * - Định tuyến thẳng tới đúng nhà máy theo prefix `<tenant_id>` → `/api/zma/internal/consume-link-token`
 *   (tiêu thụ nguyên tử 1 lần dùng, lưu SHA-256 hash).
 * - Trả session + đầy đủ `linkedTenants`.
 */
import { findAppTenant, requireZmaApp } from "@/lib/zma-gateway/apps"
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
  type ZmaPublicTenant,
  type ZmaTenantConfig,
} from "@/lib/zma-gateway/tenants"
import {
  fetchZaloIdentity,
  GatewayAuthError,
} from "@/lib/zma-gateway/zalo-graph"

export const dynamic = "force-dynamic"
export const OPTIONS = zmaOptionsResponse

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
  const rl = checkGatewayRateLimit(`gw:link-token:${clientIpOf(req)}`, {
    windowMs: 60_000,
    max: 30,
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
    link_token?: string
  } | null

  const app = requireZmaApp(body?.app_id)
  if (app instanceof Response) return app

  const accessToken = body?.access_token?.trim()
  const linkToken = body?.link_token?.trim()
  if (!accessToken || !linkToken) {
    return zmaJson(
      {
        code: "LINK_TOKEN_INVALID",
        error: "Mã kích hoạt không hợp lệ hoặc bị thiếu.",
      },
      { status: 400 }
    )
  }

  const dotIdx = linkToken.indexOf(".")
  const tenantPrefix = dotIdx > 0 ? linkToken.slice(0, dotIdx) : ""
  const targetTenant = findAppTenant(app, tenantPrefix)
  if (!targetTenant) {
    // Quét mã của đơn vị khác trong app riêng: nói rõ phải mở app nào, không đụng tới mã.
    const owner = findTenantById(tenantPrefix)
    if (owner) {
      return zmaJson(
        {
          code: "LINK_TOKEN_WRONG_APP",
          tenant_id: owner.id,
          error: `Mã này dành cho ${owner.shortName}. Vui lòng mở ứng dụng GoEat ${owner.shortName} để kích hoạt.`,
        },
        { status: 409 }
      )
    }
    return zmaJson(
      {
        code: "LINK_TOKEN_INVALID",
        error: "Mã kích hoạt không hợp lệ hoặc đơn vị không tồn tại.",
      },
      { status: 400 }
    )
  }

  try {
    const identity = await fetchZaloIdentity(accessToken, app.appSecret)
    const userRl = checkGatewayRateLimit(`gw:link-token-u:${identity.id}`, {
      windowMs: 60_000,
      max: 10,
    })
    if (!userRl.allowed) {
      return zmaJson(
        {
          code: "TOO_MANY_ATTEMPTS",
          error: "Bạn thao tác quá nhanh, vui lòng thử lại sau ít phút.",
        },
        {
          status: 429,
          headers: { "Retry-After": String(userRl.retryAfterSeconds) },
        }
      )
    }

    const res = await fetch(
      `${targetTenant.apiBase}/api/zma/internal/consume-link-token`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-zma-gateway-secret": secret,
        },
        body: JSON.stringify({
          zalo_user_id: identity.id,
          link_token: linkToken,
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
          code: json.code || "LINK_TOKEN_INVALID",
          tenant_id: targetTenant.id,
          error:
            json.error ||
            json.message ||
            "Không kích hoạt được tài khoản. Liên hệ HR để cấp mã mới.",
        },
        { status: res.status }
      )
    }

    const pub = toPublicTenant(targetTenant)
    const otherTenants = app.tenants.filter((t) => t.id !== targetTenant.id)
    const otherChecks = await Promise.all(
      otherTenants.map(async (t) =>
        (await isLinkedOnTenant(t, secret, identity.id))
          ? toPublicTenant(t)
          : null
      )
    )
    const linkedTenants: ZmaPublicTenant[] = [
      pub,
      ...otherChecks.filter((t): t is ZmaPublicTenant => t !== null),
    ]

    return zmaJson({
      mode: "authenticated",
      tenant: pub,
      apiBase: targetTenant.apiBase,
      token: json.token,
      employee: json.employee,
      linkedTenants,
    })
  } catch (err) {
    if (err instanceof GatewayAuthError) {
      return zmaJson(
        { code: err.code, error: err.message },
        { status: err.status }
      )
    }
    console.error("[zma-gateway] /auth/link-token error:", err)
    return zmaJson(
      { error: "Không kết nối được máy chủ đơn vị. Vui lòng thử lại." },
      { status: 502 }
    )
  }
}
