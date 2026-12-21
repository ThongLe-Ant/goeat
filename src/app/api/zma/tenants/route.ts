/**
 * GET /api/zma/tenants — danh sách các đơn vị GoEat đang hỗ trợ trên Zalo Mini App.
 */
import { zmaJson, zmaOptionsResponse } from "@/lib/zma-gateway/http"
import { getEnabledTenants, toPublicTenant } from "@/lib/zma-gateway/tenants"

export const dynamic = "force-dynamic"
export const OPTIONS = zmaOptionsResponse

export async function GET() {
  return zmaJson({
    data: getEnabledTenants().map(toPublicTenant),
  })
}
