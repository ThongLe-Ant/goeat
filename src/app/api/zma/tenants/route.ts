/**
 * GET /api/zma/tenants?app_id= — danh sách đơn vị mà Mini App đang gọi được phép vào.
 */
import { requireZmaApp } from "@/lib/zma-gateway/apps"
import { zmaJson, zmaOptionsResponse } from "@/lib/zma-gateway/http"
import { toPublicTenant } from "@/lib/zma-gateway/tenants"

export const dynamic = "force-dynamic"
export const OPTIONS = zmaOptionsResponse

export async function GET(req: Request) {
  const app = requireZmaApp(new URL(req.url).searchParams.get("app_id"))
  if (app instanceof Response) return app
  return zmaJson({
    data: app.tenants.map(toPublicTenant),
  })
}
