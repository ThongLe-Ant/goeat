/**
 * Xác thực danh tính & số điện thoại Zalo tập trung tại Gateway.
 *
 * Vì `phone_token` của Zalo chỉ dùng được 1 lần duy nhất và hết hạn trong 2 phút,
 * Gateway đổi token ĐÚNG 1 LẦN qua VN relay (ZALO_GRAPH_BASE_URL) rồi dùng
 * `(zalo_user_id, phone)` đã xác thực để tra cứu song song các nhà máy.
 */

import { createHmac } from "node:crypto"

const DEFAULT_GRAPH_BASE = "https://graph.zalo.me/v2.0"

export class GatewayAuthError extends Error {
  code:
    | "ZALO_TOKEN_INVALID"
    | "ZALO_PHONE_UNAVAILABLE"
    | "GATEWAY_MISCONFIGURED"
  status: number
  constructor(
    code: GatewayAuthError["code"],
    message: string,
    status = 401
  ) {
    super(message)
    this.code = code
    this.status = status
  }
}

export interface ZaloIdentity {
  id: string
  name: string | null
  avatar: string | null
}

function graphBaseUrl(): string {
  const custom = process.env.ZALO_GRAPH_BASE_URL?.trim()
  return custom ? custom.replace(/\/+$/, "") : DEFAULT_GRAPH_BASE
}

export function normalizeVnPhone(raw: string | null | undefined): string | null {
  if (!raw) return null
  const digits = raw.replace(/\D/g, "")
  if (digits.length < 9) return null
  if (digits.startsWith("84") && digits.length >= 11) {
    return "0" + digits.slice(2)
  }
  return digits
}

async function graphGet<T>(
  path: string,
  headers: Record<string, string>
): Promise<T> {
  const proxySecret = process.env.ZALO_GRAPH_PROXY_SECRET?.trim()
  const reqHeaders = proxySecret
    ? { ...headers, "x-zalo-proxy-secret": proxySecret }
    : headers

  const res = await fetch(`${graphBaseUrl()}${path}`, {
    headers: reqHeaders,
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  })
  const json = (await res.json().catch(() => ({}))) as T & {
    error?: number
    message?: string
  }
  if (!res.ok || (typeof json.error === "number" && json.error !== 0)) {
    throw new GatewayAuthError(
      "ZALO_TOKEN_INVALID",
      `Zalo từ chối: ${json.message ?? `HTTP ${res.status}`}`,
      401
    )
  }
  return json
}

export async function fetchZaloIdentity(
  accessToken: string
): Promise<ZaloIdentity> {
  const secret = process.env.ZALO_APP_SECRET?.trim()
  const headers: Record<string, string> = { access_token: accessToken }
  if (secret) {
    headers.appsecret_proof = createHmac("sha256", secret)
      .update(accessToken)
      .digest("hex")
  }
  const data = await graphGet<{
    id?: string
    name?: string
    picture?: { data?: { url?: string } }
  }>("/me?fields=id,name,picture", headers)
  if (!data.id) {
    throw new GatewayAuthError("ZALO_TOKEN_INVALID", "Zalo không trả id", 401)
  }
  return {
    id: String(data.id),
    name: data.name ?? null,
    avatar: data.picture?.data?.url ?? null,
  }
}

export async function fetchZaloPhone(
  accessToken: string,
  phoneToken: string
): Promise<string> {
  const secret = process.env.ZALO_APP_SECRET?.trim()
  if (!secret) {
    throw new GatewayAuthError(
      "GATEWAY_MISCONFIGURED",
      "Máy chủ Gateway chưa cấu hình ZALO_APP_SECRET",
      500
    )
  }
  const data = await graphGet<{ data?: { number?: string } }>("/me/info", {
    access_token: accessToken,
    code: phoneToken,
    secret_key: secret,
  })
  const phone = normalizeVnPhone(data.data?.number)
  if (!phone) {
    throw new GatewayAuthError(
      "ZALO_PHONE_UNAVAILABLE",
      "Không lấy được số điện thoại Zalo — hãy cho phép chia sẻ số điện thoại.",
      401
    )
  }
  return phone
}
