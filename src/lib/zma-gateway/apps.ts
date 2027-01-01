/**
 * Danh bạ Zalo Mini App của GoEat Gateway.
 *
 * - App chung (`ZALO_APP_ID` / `ZALO_APP_SECRET` / `ZALO_MINIAPP_API_KEY`): phục vụ mọi đơn vị.
 *   Bản app cũ không gửi `app_id` được hiểu là app chung.
 * - App riêng từng đơn vị (`ZMA_APP_<DON_VI>_ID` / `_SECRET` / `_API_KEY`, VD `ZMA_APP_ZAVN_ID`):
 *   CHỈ vào được đúng đơn vị đó.
 *
 * `app_id` do client gửi lên không được tin trực tiếp: nó chỉ chọn secret để ký
 * `appsecret_proof`, nên access_token của app khác sẽ bị Zalo từ chối. Vì vậy app riêng
 * bắt buộc phải có secret.
 */
import type { NextResponse } from "next/server"
import { zmaJson } from "@/lib/zma-gateway/http"
import {
  getEnabledTenants,
  type ZmaTenantConfig,
} from "@/lib/zma-gateway/tenants"

export interface ZmaApp {
  appId: string
  /** null = app chung, vào được mọi đơn vị. */
  lockedTenantId: string | null
  appSecret: string
  webhookKey: string
  tenants: ZmaTenantConfig[]
}

function env(name: string): string {
  return (process.env[name] || "").trim()
}

function unitEnv(tenantId: string, suffix: "ID" | "SECRET" | "API_KEY") {
  const key = tenantId.toUpperCase().replace(/[^A-Z0-9]/g, "_")
  return env(`ZMA_APP_${key}_${suffix}`)
}

/** Tìm app theo id; bỏ trống = app chung. Trả null nếu id lạ hoặc bị khai cho 2 đơn vị. */
export function findZmaApp(rawAppId: unknown): ZmaApp | null {
  const sharedId = env("ZALO_APP_ID")
  const requested = typeof rawAppId === "string" ? rawAppId.trim() : ""
  const appId = requested || sharedId
  const allTenants = getEnabledTenants()

  if (appId) {
    const owners = allTenants.filter((t) => unitEnv(t.id, "ID") === appId)
    if (owners.length > 1) {
      console.error(
        `[zma-gateway] app ${appId} bị khai cho nhiều đơn vị: ${owners.map((t) => t.id).join(", ")}`
      )
      return null
    }
    if (owners.length === 1) {
      const [owner] = owners
      const isShared = appId === sharedId
      return {
        appId,
        lockedTenantId: owner.id,
        appSecret:
          unitEnv(owner.id, "SECRET") ||
          (isShared ? env("ZALO_APP_SECRET") : ""),
        webhookKey:
          unitEnv(owner.id, "API_KEY") ||
          (isShared ? env("ZALO_MINIAPP_API_KEY") : ""),
        tenants: owners,
      }
    }
  }

  if (requested && requested !== sharedId) return null
  return {
    appId,
    lockedTenantId: null,
    appSecret: env("ZALO_APP_SECRET"),
    webhookKey: env("ZALO_MINIAPP_API_KEY"),
    tenants: allTenants,
  }
}

/** Dùng trong route: trả app hợp lệ, hoặc sẵn response lỗi để route trả về ngay. */
export function requireZmaApp(rawAppId: unknown): ZmaApp | NextResponse {
  const app = findZmaApp(rawAppId)
  if (!app) {
    return zmaJson(
      {
        code: "APP_NOT_ALLOWED",
        error: "Ứng dụng này chưa được phép đăng nhập GoEat.",
      },
      { status: 403 }
    )
  }
  if (app.lockedTenantId && !app.appSecret) {
    console.error(
      `[zma-gateway] Thiếu secret cho app riêng của đơn vị ${app.lockedTenantId}`
    )
    return zmaJson(
      {
        code: "GATEWAY_MISCONFIGURED",
        error: "Máy chủ Gateway chưa cấu hình xong ứng dụng của đơn vị này.",
      },
      { status: 500 }
    )
  }
  return app
}

export function findAppTenant(
  app: ZmaApp,
  id: string | null | undefined
): ZmaTenantConfig | null {
  const needle = id?.trim().toLowerCase()
  if (!needle) return null
  return app.tenants.find((t) => t.id.toLowerCase() === needle) ?? null
}
