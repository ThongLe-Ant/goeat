/**
 * Tiện ích dùng chung cho luồng liên kết Zalo 2 bước (link-preview / link-confirm / link-report)
 * trên GoEat ZMA Gateway: dò đơn vị, kiểm tra đơn vị đã liên kết, và chuyển tiếp lỗi backend.
 */
import type { NextResponse } from "next/server"
import { zmaJson } from "@/lib/zma-gateway/http"
import {
  toPublicTenant,
  type ZmaPublicTenant,
  type ZmaTenantConfig,
} from "@/lib/zma-gateway/tenants"

export type TenantLookupResult =
  | { kind: "found"; tenant: ZmaTenantConfig }
  | { kind: "none" }
  | { kind: "unavailable"; tenant: ZmaTenantConfig }

export async function lookupOnTenant(
  tenant: ZmaTenantConfig,
  secret: string,
  payload: { zalo_user_id: string; employee_code: string }
): Promise<TenantLookupResult> {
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

export async function isLinkedOnTenant(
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

export async function collectLinkedTenants(
  primaryTenant: ZmaTenantConfig,
  allTenants: ZmaTenantConfig[],
  secret: string,
  zaloUserId: string
): Promise<ZmaPublicTenant[]> {
  const pub = toPublicTenant(primaryTenant)
  const otherTenants = allTenants.filter((t) => t.id !== primaryTenant.id)
  const otherLinkedChecks = await Promise.all(
    otherTenants.map(async (t) =>
      (await isLinkedOnTenant(t, secret, zaloUserId)) ? toPublicTenant(t) : null
    )
  )
  return [
    pub,
    ...otherLinkedChecks.filter((t): t is ZmaPublicTenant => t !== null),
  ]
}

export async function readBackendJson(
  res: Response
): Promise<Record<string, unknown> | null> {
  const raw = await res.text().catch(() => "")
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

export function extractBackendCode(
  body: Record<string, unknown> | null
): string | undefined {
  if (!body) return undefined
  return typeof body.code === "string" && body.code.trim()
    ? body.code.trim()
    : undefined
}

export function isTenantNotUpgraded(
  res: Response,
  body: Record<string, unknown> | null
): boolean {
  return res.status === 404 && !extractBackendCode(body)
}

export function tenantNotUpgradedResponse(
  tenant: ZmaTenantConfig
): NextResponse {
  return zmaJson(
    {
      code: "TENANT_NOT_UPGRADED",
      tenant_id: tenant.id,
      error: `Máy chủ đơn vị ${tenant.shortName} chưa hỗ trợ xác thực liên kết 2 bước. Vui lòng thử lại sau hoặc liên hệ quản trị viên.`,
    },
    { status: 502 }
  )
}

export function rateLimitErrorResponse(
  error: string,
  retryAfterSeconds: number
): NextResponse {
  const secs = Math.max(1, Math.ceil(retryAfterSeconds))
  return zmaJson(
    {
      code: "TOO_MANY_ATTEMPTS",
      error,
      retry_after_seconds: secs,
    },
    {
      status: 429,
      headers: {
        "Retry-After": String(secs),
        "Access-Control-Expose-Headers": "Retry-After",
      },
    }
  )
}

function extractRetryAfter(
  res: Response,
  body: Record<string, unknown> | null
): { retryAfterSeconds?: number; retryAfterHeader?: string } {
  let retryAfterSeconds: number | undefined
  const bodySecs = body?.retry_after_seconds
  if (typeof bodySecs === "number" && Number.isFinite(bodySecs) && bodySecs > 0) {
    retryAfterSeconds = Math.ceil(bodySecs)
  }

  let retryAfterHeader = res.headers.get("retry-after")?.trim() || undefined
  if (!retryAfterHeader && retryAfterSeconds !== undefined) {
    retryAfterHeader = String(retryAfterSeconds)
  }
  if (retryAfterSeconds === undefined && retryAfterHeader) {
    const parsedHeader = Number(retryAfterHeader)
    if (Number.isFinite(parsedHeader) && parsedHeader > 0) {
      retryAfterSeconds = Math.ceil(parsedHeader)
    }
  }

  return { retryAfterSeconds, retryAfterHeader }
}

/**
 * Chuyển tiếp nguyên trạng status, code, error, retry_after_seconds và header Retry-After
 * từ backend đơn vị. Nếu backend trả 404 không có code (chưa triển khai route 2 bước)
 * thì trả 502 TENANT_NOT_UPGRADED thay vì lặng lẽ rơi về đường cũ.
 */
export function forwardBackendError(
  res: Response,
  body: Record<string, unknown> | null,
  tenant: ZmaTenantConfig,
  fallbackError: string
): NextResponse {
  if (isTenantNotUpgraded(res, body)) {
    return tenantNotUpgradedResponse(tenant)
  }

  const code = extractBackendCode(body)
  const errorMessage =
    (typeof body?.error === "string" && body.error.trim()) ||
    (typeof body?.message === "string" && body.message.trim()) ||
    fallbackError

  const { retryAfterSeconds, retryAfterHeader } = extractRetryAfter(res, body)
  const headers: Record<string, string> = {}
  if (retryAfterHeader) {
    headers["Retry-After"] = retryAfterHeader
    headers["Access-Control-Expose-Headers"] = "Retry-After"
  }

  return zmaJson(
    {
      ...(code ? { code } : {}),
      tenant_id: tenant.id,
      error: errorMessage,
      ...(retryAfterSeconds !== undefined
        ? { retry_after_seconds: retryAfterSeconds }
        : {}),
    },
    {
      status: res.status,
      headers,
    }
  )
}
