"use client"

import { useEffect, useState } from "react"
import { ArrowRight, Check, Copy, KeyRound, Loader2 } from "lucide-react"

import { DEMO_ACCOUNTS_API, DEMO_LOGIN_URL, DEMO_SIGN_IN_URL } from "./demo-url"
import { trackGoEatDemoLead } from "./goeat-analytics"
import { CONTACT } from "./goeat-shared"

/* ============================================================================
 * Form "Nhận tài khoản demo": khách nhập email → bản demo cấp một tài khoản
 * riêng có hạn (mỗi email một tài khoản, hết hạn nhập lại là được cấp lại).
 * API ở tanloc-spartronics: /api/public/demo-accounts.
 * ========================================================================== */

interface IssuedAccount {
  username: string
  password: string
  expiresAt: string
  kind: "new" | "renewed" | "existing"
}

/** Giữ tài khoản vừa cấp khi khách tải lại trang (chỉ trong tab này). */
const STORAGE_KEY = "goeat-demo-account"

const INPUT =
  "mt-1.5 block w-full rounded-lg border border-[#D6DCE6] sysdark:border-[#262B33] bg-white sysdark:bg-[#0E1014] px-3.5 py-2.5 text-[15px] text-[#0B1220] sysdark:text-[#F5F7FA] placeholder:text-[#9AA3B2] sysdark:placeholder:text-[#5B6372] focus:border-[#1D4ED8] sysdark:focus:border-[#3B82F6] focus:outline-none focus:ring-2 focus:ring-[#1D4ED8]/20"

const LABEL = "block text-sm font-medium text-[#1F2937] sysdark:text-[#E6E9EF]"

function formatExpiry(iso: string): string {
  return new Intl.DateTimeFormat("vi-VN", {
    hour: "2-digit",
    minute: "2-digit",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "Asia/Ho_Chi_Minh",
  }).format(new Date(iso))
}

function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div>
      <dt className="sysdark:text-[#8B93A1] text-xs font-medium text-[#5B6577]">
        {label}
      </dt>
      <dd className="sysdark:border-[#262B33] sysdark:bg-[#0E1014] mt-1 flex items-center justify-between gap-2 rounded-lg border border-[#D6DCE6] bg-[#F7F9FC] py-1.5 pr-1.5 pl-3.5">
        <span className="sysdark:text-[#F5F7FA] font-mono text-base font-semibold tracking-wide break-all text-[#0B1220]">
          {value}
        </span>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(value).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            })
          }}
          className="sysdark:text-[#6EA8FF] sysdark:hover:bg-[#16203A] inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-semibold text-[#1D4ED8] hover:bg-[#EAF1FF]"
        >
          {copied ? (
            <Check className="h-3.5 w-3.5" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
          {copied ? "Đã chép" : "Chép"}
        </button>
      </dd>
    </div>
  )
}

export function GoEatDemoSignup() {
  const [account, setAccount] = useState<IssuedAccount | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(STORAGE_KEY)
      if (!saved) return
      const parsed = JSON.parse(saved) as IssuedAccount
      if (new Date(parsed.expiresAt) > new Date()) setAccount(parsed)
    } catch {
      // Trình duyệt chặn bộ nhớ: khách chỉ phải nhập lại email.
    }
  }, [])

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    setPending(true)
    setError(null)
    try {
      const res = await fetch(DEMO_ACCOUNTS_API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: form.get("email"),
          name: form.get("name") || null,
          company: form.get("company") || null,
          phone: form.get("phone") || null,
        }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.username) {
        setError(
          data?.message ||
            "Chưa cấp được tài khoản demo, vui lòng thử lại sau ít phút.",
        )
        return
      }
      const issued: IssuedAccount = {
        username: data.username,
        password: data.password,
        expiresAt: data.expiresAt,
        kind: data.kind,
      }
      setAccount(issued)
      trackGoEatDemoLead(issued.kind)
      try {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(issued))
      } catch {
        // Không lưu được thì thôi, tài khoản vẫn hiện trên màn hình.
      }
    } catch {
      setError(
        "Không kết nối được tới bản demo. Vui lòng kiểm tra mạng rồi thử lại.",
      )
    } finally {
      setPending(false)
    }
  }

  if (account) {
    return (
      <div className="sysdark:border-[#262B33] sysdark:bg-[#12151B] rounded-2xl border border-[#D6DCE6] bg-white p-6 shadow-sm sm:p-8">
        <div className="flex items-center gap-2.5">
          <span className="sysdark:bg-[#16203A] sysdark:text-[#6EA8FF] inline-flex h-9 w-9 items-center justify-center rounded-full bg-[#EAF1FF] text-[#1D4ED8]">
            <KeyRound className="h-4.5 w-4.5" />
          </span>
          <h2 className="sysdark:text-[#F5F7FA] text-lg font-semibold text-[#0B1220]">
            {account.kind === "existing"
              ? "Tài khoản demo của bạn (đã đổi mật khẩu mới)"
              : account.kind === "renewed"
                ? "Đã cấp lại tài khoản demo"
                : "Tài khoản demo của bạn"}
          </h2>
        </div>

        <dl className="mt-6 grid gap-4 sm:grid-cols-2">
          <CopyField label="Tên đăng nhập" value={account.username} />
          <CopyField label="Mật khẩu" value={account.password} />
        </dl>
        <p className="tnum sysdark:text-[#A3ABB8] mt-4 text-sm text-[#4B5563]">
          Dùng được tới <strong>{formatExpiry(account.expiresAt)}</strong>. Hãy
          lưu lại tên đăng nhập và mật khẩu: trang này chỉ hiện chúng một lần.
        </p>

        <form
          action={DEMO_LOGIN_URL}
          method="post"
          target="_blank"
          className="mt-6 flex flex-wrap items-center gap-3"
        >
          <input type="hidden" name="username" value={account.username} />
          <input type="hidden" name="password" value={account.password} />
          <button
            type="submit"
            className="sysdark:bg-[#2563EB] sysdark:hover:bg-[#3B82F6] inline-flex min-h-[44px] items-center justify-center gap-2 rounded-full bg-[#1D4ED8] px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#1E40AF]"
          >
            Vào demo ngay
            <ArrowRight className="h-4 w-4" />
          </button>
          <a
            href={DEMO_SIGN_IN_URL}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="sysdark:text-[#6EA8FF] inline-flex min-h-[44px] items-center px-2 text-sm font-semibold text-[#1D4ED8] hover:underline"
          >
            Hoặc tự đăng nhập tại demo.goeat.vn
          </a>
        </form>

        <div className="sysdark:border-[#1F232A] sysdark:bg-[#0E1014] mt-6 rounded-xl border border-[#DCE4F0] bg-[#F7F9FC] p-4">
          <p className="sysdark:text-[#F5F7FA] text-sm font-semibold text-[#0B1220]">
            Muốn rà nhanh 1 ca ăn thực tế của nhà máy (15 phút)?
          </p>
          <p className="sysdark:text-[#A3ABB8] mt-1 text-xs leading-relaxed text-[#4B5565]">
            Ngoài tự khám phá dữ liệu mẫu, đội kỹ thuật có thể đi cùng HCNS / Kế
            toán kiểm tra chuẩn thẻ nhân viên đang dùng, luồng quên thẻ và cách
            chốt biên bản đối soát với nhà thầu bếp.
          </p>
          <a
            href={CONTACT.zalo}
            target="_blank"
            rel="noopener noreferrer"
            className="sysdark:text-[#6EA8FF] mt-2.5 inline-flex items-center gap-1.5 text-xs font-semibold text-[#1D4ED8] hover:underline"
          >
            Hẹn khảo sát 1 ca ăn qua Zalo ({CONTACT.phoneLabel})
            <ArrowRight className="h-3.5 w-3.5" />
          </a>
        </div>

        <button
          type="button"
          onClick={() => {
            setAccount(null)
            try {
              sessionStorage.removeItem(STORAGE_KEY)
            } catch {
              // bỏ qua
            }
          }}
          className="sysdark:text-[#8B93A1] mt-5 text-xs text-[#5B6577] underline-offset-2 hover:underline"
        >
          Dùng email khác
        </button>
      </div>
    )
  }

  return (
    <form
      onSubmit={onSubmit}
      className="sysdark:border-[#262B33] sysdark:bg-[#12151B] rounded-2xl border border-[#D6DCE6] bg-white p-6 shadow-sm sm:p-8"
    >
      <h2 className="sysdark:text-[#F5F7FA] text-lg font-semibold text-[#0B1220]">
        Nhận tài khoản demo
      </h2>
      <p className="sysdark:text-[#A3ABB8] mt-1.5 text-sm text-[#4B5563]">
        Mỗi email được một tài khoản riêng. Hết hạn thì nhập lại email để được
        cấp lại.
      </p>

      <div className="mt-6 space-y-4">
        <label className={LABEL}>
          Email <span className="text-[#DC2626]">*</span>
          <input
            name="email"
            type="email"
            required
            autoComplete="email"
            placeholder="ban@congty.vn"
            className={INPUT}
          />
        </label>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className={LABEL}>
            Họ tên
            <input
              name="name"
              autoComplete="name"
              maxLength={120}
              className={INPUT}
            />
          </label>
          <label className={LABEL}>
            Số điện thoại
            <input
              name="phone"
              type="tel"
              autoComplete="tel"
              maxLength={30}
              className={INPUT}
            />
          </label>
        </div>
        <label className={LABEL}>
          Đơn vị (công ty, căn-tin, cơ quan…)
          <input
            name="company"
            autoComplete="organization"
            maxLength={200}
            className={INPUT}
          />
        </label>
      </div>

      {error ? (
        <p
          role="alert"
          className="sysdark:bg-[#2A1215] sysdark:text-[#FCA5A5] mt-4 rounded-lg bg-[#FEF2F2] px-3.5 py-2.5 text-sm text-[#B91C1C]"
        >
          {error}
        </p>
      ) : null}

      <button
        type="submit"
        disabled={pending}
        className="sysdark:bg-[#2563EB] sysdark:hover:bg-[#3B82F6] mt-6 inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-full bg-[#1D4ED8] px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#1E40AF] disabled:opacity-70"
      >
        {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
        {pending ? "Đang cấp tài khoản…" : "Nhận tài khoản demo"}
      </button>
      <p className="sysdark:text-[#8B93A1] mt-3 text-xs text-[#5B6577]">
        Thông tin chỉ dùng để cấp tài khoản và liên hệ tư vấn khi bạn cần.
      </p>
    </form>
  )
}
