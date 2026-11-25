import type { Metadata } from "next"

import { GoEatReconcileToolPage } from "@/components/goeat-reconcile-tool"
import {
  JsonLd,
  RECONCILE_TOOL_PATH,
  SITE_URL,
  goEatMetadata,
} from "@/components/goeat-seo"

export const metadata: Metadata = goEatMetadata({
  path: RECONCILE_TOOL_PATH,
  title: "Công cụ kiểm tra đối soát suất ăn công nghiệp & phát hiện đếm trùng — GoEat",
  description:
    "Nhập số chốt báo bếp, quẹt thẻ chính, thẻ tạm quên thẻ và suất ngoại lệ để kiểm tra logic đối soát 3 bên (HCNS – Kế toán – Thầu bếp) và phát hiện nguy cơ đếm trùng ngay trên trình duyệt.",
})

const toolJsonLd = {
  "@context": "https://schema.org",
  "@type": "WebApplication",
  name: "Công cụ kiểm tra đối soát suất ăn công nghiệp GoEat",
  url: `${SITE_URL}${RECONCILE_TOOL_PATH}`,
  applicationCategory: "BusinessApplication",
  operatingSystem: "Web",
  inLanguage: "vi",
  isAccessibleForFree: true,
}

export default function ReconcileToolRoute() {
  return (
    <>
      <JsonLd data={toolJsonLd} />
      <GoEatReconcileToolPage />
    </>
  )
}
