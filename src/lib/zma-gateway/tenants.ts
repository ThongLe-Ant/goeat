/**
 * Danh bạ đơn vị (Tenant Registry) của GoEat ZMA Gateway.
 *
 * Dùng để định tuyến 1 Zalo Mini App "GoEat" duy nhất tới đúng máy chủ nhà máy
 * (Spartronics, ZAVN, HAFU, và các đơn vị mở rộng sau này) theo số điện thoại Zalo.
 */
export type ZmaOrderingMode =
  | "opt_out_default"
  | "opt_in_select"
  | "group_and_personal"

export interface ZmaTenantConfig {
  id: string
  name: string
  shortName: string
  apiBase: string
  orderingMode: ZmaOrderingMode
  canteen: boolean
  groupOrdering: boolean
}

export interface ZmaPublicTenant {
  id: string
  name: string
  shortName: string
  apiBase: string
  orderingMode: ZmaOrderingMode
  canteen: boolean
  groupOrdering: boolean
}

function stripSlash(url: string): string {
  return url.trim().replace(/\/+$/, "")
}

function defaultTenants(): ZmaTenantConfig[] {
  return [
    {
      id: "spartronics",
      name: "Spartronics Việt Nam",
      shortName: "Spartronics",
      apiBase: stripSlash(
        process.env.ZMA_TENANT_SPARTRONICS_URL || "https://spartronics.goeat.vn"
      ),
      orderingMode: "opt_out_default",
      canteen: false,
      groupOrdering: false,
    },
    {
      id: "zavn",
      name: "ZAVN",
      shortName: "ZAVN",
      apiBase: stripSlash(
        process.env.ZMA_TENANT_ZAVN_URL || "https://zavn.goeat.vn"
      ),
      orderingMode: "opt_in_select",
      canteen: false,
      groupOrdering: false,
    },
    {
      id: "hafu",
      name: "HAFU — Tân Lộc",
      shortName: "HAFU",
      apiBase: stripSlash(
        process.env.ZMA_TENANT_HAFU_URL || "https://tanloc.goeat.vn"
      ),
      orderingMode: "group_and_personal",
      canteen: false,
      groupOrdering: true,
    },
  ]
}

/**
 * Danh sách đơn vị đang kích hoạt.
 * - Có thể ghi đè toàn bộ qua `ZMA_TENANTS_JSON` (mảng JSON `ZmaTenantConfig[]`).
 * - Hoặc lọc danh sách mặc định qua `ZMA_ENABLED_TENANTS` (VD: `spartronics,zavn,hafu`).
 */
export function getEnabledTenants(): ZmaTenantConfig[] {
  const rawJson = process.env.ZMA_TENANTS_JSON?.trim()
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as ZmaTenantConfig[]
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed
          .filter((t) => t && t.id && t.apiBase)
          .map((t) => ({ ...t, apiBase: stripSlash(t.apiBase) }))
      }
    } catch (err) {
      console.error("[zma-gateway] ZMA_TENANTS_JSON không hợp lệ:", err)
    }
  }

  const all = defaultTenants()
  const enabledCsv = process.env.ZMA_ENABLED_TENANTS?.trim()
  if (!enabledCsv) return all
  const allowed = new Set(
    enabledCsv
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  )
  return all.filter((t) => allowed.has(t.id.toLowerCase()))
}

export function findTenantById(id: string | null | undefined): ZmaTenantConfig | null {
  if (!id) return null
  const needle = id.trim().toLowerCase()
  return getEnabledTenants().find((t) => t.id.toLowerCase() === needle) ?? null
}

export function toPublicTenant(t: ZmaTenantConfig): ZmaPublicTenant {
  return {
    id: t.id,
    name: t.name,
    shortName: t.shortName,
    apiBase: t.apiBase,
    orderingMode: t.orderingMode,
    canteen: t.canteen,
    groupOrdering: t.groupOrdering,
  }
}

export function gatewayInternalSecret(): string {
  return (process.env.ZMA_GATEWAY_SECRET || "").trim()
}
