"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  FileSpreadsheet,
  RotateCcw,
} from "lucide-react"

import { TRY_DEMO_HREF } from "./demo-url"
import { trackGoEatToolEvent } from "./goeat-analytics"
import {
  BROCHURE_HREF,
  CONTACT,
  Eyebrow,
  GoEatFooter,
  GoEatHeader,
  GuideRails,
  HEADING_STYLE,
  RailMarks,
  TryDemoBand,
} from "./goeat-shared"

type ContractMode = "ordered_plus_valid_ext" | "actual_served"

interface ReconcileInputs {
  orderedCutoff: number // A: Chốt báo bếp đúng hạn
  approvedOvertime: number // B: Tăng ca / bổ sung duyệt thêm
  servedMainCard: number // C1: Thực nhận thẻ nhân viên chính
  servedTempCard: number // C2: Thực nhận thẻ tạm quên thẻ (thuộc tập A+B)
  extGuest: number // D1: Khách mời / Audit
  extNewStaff: number // D2: Nhân viên mới chưa có hồ sơ thẻ
  extUnverified: number // D3: Phát tay / ký sổ chưa gắn mã lý do
  unitPrice: number // Đơn giá suất ăn (VNĐ)
  contractMode: ContractMode
}

const PRESETS: Array<{ id: string; label: string; desc: string; data: ReconcileInputs }> = [
  {
    id: "temp-card-100",
    label: "100 suất + 5 quên thẻ",
    desc: "Tình huống kinh điển hay bị trừ sai thành thiếu 5 suất hoặc đếm trùng lên 105",
    data: {
      orderedCutoff: 100,
      approvedOvertime: 0,
      servedMainCard: 95,
      servedTempCard: 5,
      extGuest: 0,
      extNewStaff: 0,
      extUnverified: 0,
      unitPrice: 30000,
      contractMode: "ordered_plus_valid_ext",
    },
  },
  {
    id: "factory-500",
    label: "Nhà máy 500 người (có tăng ca & khách)",
    desc: "Ca trưa tiêu chuẩn: có tăng ca duyệt thêm, quên thẻ, nhân viên mới và đoàn Audit",
    data: {
      orderedCutoff: 480,
      approvedOvertime: 25,
      servedMainCard: 468,
      servedTempCard: 12,
      extGuest: 6,
      extNewStaff: 4,
      extUnverified: 2,
      unitPrice: 30000,
      contractMode: "ordered_plus_valid_ext",
    },
  },
  {
    id: "anomaly-double",
    label: "Ca lệch bất thường (nguy cơ đếm trùng)",
    desc: "Số thực nhận vượt tổng đăng ký + phát ký sổ tay nhiều chưa gắn lý do",
    data: {
      orderedCutoff: 300,
      approvedOvertime: 10,
      servedMainCard: 295,
      servedTempCard: 20,
      extGuest: 5,
      extNewStaff: 0,
      extUnverified: 15,
      unitPrice: 28000,
      contractMode: "ordered_plus_valid_ext",
    },
  },
]

const FORMULA_VERSION = "GoEat-Reconcile-v1.0"

function fmtNum(n: number) {
  return new Intl.NumberFormat("vi-VN").format(Math.round(n))
}

function fmtVnd(n: number) {
  return `${fmtNum(n)}đ`
}

function NumberInput({
  label,
  hint,
  value,
  onChange,
  step = 1,
}: {
  label: string
  hint: string
  value: number
  onChange: (v: number) => void
  step?: number
}) {
  return (
    <label className="block">
      <span className="sysdark:text-[#F5F7FA] block text-sm font-medium text-[#111827]">
        {label}
      </span>
      <span className="sysdark:text-[#8B93A3] mt-0.5 block text-xs text-[#5B6475]">
        {hint}
      </span>
      <input
        type="number"
        min={0}
        step={step}
        value={Number.isFinite(value) ? value : 0}
        onChange={(e) => onChange(Math.max(0, Number(e.target.value) || 0))}
        className="tnum sysdark:border-[#262B33] sysdark:bg-[#0E1014] sysdark:text-[#F5F7FA] mt-1.5 block w-full rounded-lg border border-[#D6DCE6] bg-white px-3 py-2 font-mono text-sm font-semibold text-[#0B1220] focus:border-[#1D4ED8] focus:ring-2 focus:ring-[#1D4ED8]/20 focus:outline-none"
      />
    </label>
  )
}

export function GoEatReconcileToolPage() {
  const [inputs, setInputs] = useState<ReconcileInputs>(PRESETS[1].data)
  const [copied, setCopied] = useState(false)

  const update = <K extends keyof ReconcileInputs>(
    key: K,
    val: ReconcileInputs[K],
  ) => {
    setInputs((prev) => ({ ...prev, [key]: val }))
  }

  const calc = useMemo(() => {
    const T = inputs.orderedCutoff + inputs.approvedOvertime // Tổng tập quyền ăn đã báo bếp
    const C = inputs.servedMainCard + inputs.servedTempCard // Tổng thực nhận thuộc tập (A+B)
    const overflowRegistered = Math.max(0, C - T) // >0 nghĩa là đếm trùng hoặc gán nhầm thẻ tạm
    const noShow = Math.max(0, T - C) // Đăng ký hợp lệ nhưng chưa có lượt nhận
    const noShowRate = T > 0 ? (noShow / T) * 100 : 0

    const extVerified = inputs.extGuest + inputs.extNewStaff
    const extTotal = extVerified + inputs.extUnverified
    const totalTraysServed = C + extTotal

    // Công thức sai thường gặp trên Excel rời:
    // 1) Tính không nhận = A - C1 (quên trừ C2 thẻ tạm và bỏ qua B)
    const naiveNoShow = Math.max(0, inputs.orderedCutoff - inputs.servedMainCard)
    // 2) Đếm trùng khi tính thanh toán = (A + B) + C2 + D (cộng thêm C2 dù đã nằm trong A+B)
    const naiveDoubleBillMeals = T + inputs.servedTempCard + extTotal

    // Số suất đề xuất nghiệm thu theo cơ chế hợp đồng
    const payableVerified =
      inputs.contractMode === "ordered_plus_valid_ext"
        ? T + extVerified
        : Math.min(C, T) + extVerified

    const unverifiedAmount = inputs.extUnverified * inputs.unitPrice
    const verifiedAmount = payableVerified * inputs.unitPrice
    const doubleCountRiskAmount =
      (naiveDoubleBillMeals - (T + extTotal)) * inputs.unitPrice

    const alerts: Array<{
      level: "error" | "warn" | "ok"
      title: string
      detail: string
    }> = []

    if (overflowRegistered > 0) {
      alerts.push({
        level: "error",
        title: `Phát hiện lệch tập quyền ăn (+${fmtNum(overflowRegistered)} lượt nhận vượt số đã đặt)`,
        detail: `Tổng thực nhận thuộc danh sách (C1 + C2 = ${fmtNum(C)}) lớn hơn Tổng chốt báo bếp (A + B = ${fmtNum(T)}). Nguyên nhân phổ biến: thẻ tạm (C2) đã phát cho người chưa có trong danh sách chốt nhưng lại nhập chung vào cột thẻ tạm, hoặc có lượt quẹt trùng chưa chặn.`,
      })
    }

    if (inputs.extUnverified > 0) {
      alerts.push({
        level: "warn",
        title: `Có ${fmtNum(inputs.extUnverified)} suất phát tay thiếu mã lý do (${fmtVnd(unverifiedAmount)})`,
        detail:
          "Các suất ký sổ tay không gắn mã lý do (khách / nhân viên mới / đổi ca) và người duyệt là nguyên nhân số 1 gây tranh cãi khi Kế toán thẩm định cuối tháng.",
      })
    }

    if (inputs.servedTempCard > 0) {
      alerts.push({
        level: "warn",
        title: `Cẩn thận bẫy đếm trùng ${fmtNum(inputs.servedTempCard)} lượt thẻ tạm quên thẻ (${fmtVnd(doubleCountRiskAmount)})`,
        detail: `Nếu bảng Excel trừ cơ học (A − C1) sẽ báo nhầm ${fmtNum(naiveNoShow)} suất không nhận (thực tế là ${fmtNum(noShow)}); và nếu cộng thêm cột thẻ tạm vào suất phát sinh sẽ bị tính thừa ${fmtNum(inputs.servedTempCard)} suất.`,
      })
    }

    if (noShowRate > 5 && T > 0) {
      alerts.push({
        level: "warn",
        title: `Tỷ lệ đăng ký bỏ bữa đạt ${noShowRate.toFixed(1)}% (${fmtNum(noShow)} suất / ca)`,
        detail:
          "Nếu hợp đồng thanh toán theo số chốt báo bếp, phần suất bỏ bữa sau giờ chốt vẫn phát sinh chi phí. Cần xuất danh sách định danh theo tổ/chuyền để nhắc nhở giảm tỷ lệ bỏ bữa trước giờ khoá sổ.",
      })
    }

    if (alerts.length === 0) {
      alerts.push({
        level: "ok",
        title: "Cấu trúc số liệu ca ăn khớp logic đối soát 3 bên",
        detail:
          "Tập quyền ăn đã đặt, lượt thực nhận định danh và ngoại lệ có lý do khớp nhau hoàn toàn, không phát hiện dấu hiệu đếm trùng hay suất thiếu căn cứ.",
      })
    }

    return {
      T,
      C,
      overflowRegistered,
      noShow,
      noShowRate,
      extVerified,
      extTotal,
      totalTraysServed,
      naiveNoShow,
      payableVerified,
      verifiedAmount,
      unverifiedAmount,
      alerts,
    }
  }, [inputs])

  function handleCopySummary() {
    const modeLabel =
      inputs.contractMode === "ordered_plus_valid_ext"
        ? "Thanh toán theo số chốt báo bếp + ngoại lệ đã duyệt"
        : "Thanh toán theo thực nhận định danh + ngoại lệ đã duyệt"

    const text = [
      `BẢNG RÀ SOÁT LOGIC ĐỐI SOÁT SUẤT ĂN (${FORMULA_VERSION})`,
      `Cơ chế giả định: ${modeLabel} · Đơn giá: ${fmtVnd(inputs.unitPrice)}/suất`,
      `1. Chốt báo bếp (A): ${fmtNum(inputs.orderedCutoff)} · Tăng ca duyệt thêm (B): ${fmtNum(inputs.approvedOvertime)} => Tập quyền ăn (T = A+B): ${fmtNum(calc.T)}`,
      `2. Thực nhận thẻ chính (C1): ${fmtNum(inputs.servedMainCard)} · Thẻ tạm quên thẻ (C2): ${fmtNum(inputs.servedTempCard)} => Đã nhận thuộc tập (C): ${fmtNum(calc.C)}`,
      `3. Đăng ký không nhận hợp lệ (N = T - C): ${fmtNum(calc.noShow)} (${calc.noShowRate.toFixed(1)}%)`,
      `4. Ngoại lệ ngoài danh sách (D): Khách ${fmtNum(inputs.extGuest)} + NV mới ${fmtNum(inputs.extNewStaff)} + Thiếu lý do ${fmtNum(inputs.extUnverified)} => Tổng D: ${fmtNum(calc.extTotal)}`,
      `5. Tổng khay thực phát (C + D): ${fmtNum(calc.totalTraysServed)}`,
      `=> Đủ căn cứ nghiệm thu ngay: ${fmtNum(calc.payableVerified)} suất (${fmtVnd(calc.verifiedAmount)})` +
        (inputs.extUnverified > 0
          ? ` | Cần xác minh thêm: ${fmtNum(inputs.extUnverified)} suất (${fmtVnd(calc.unverifiedAmount)})`
          : ""),
      `Nguồn: https://goeat.vn/cong-cu/kiem-tra-doi-soat (tính trực tiếp trên trình duyệt)`,
    ].join("\n")

    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true)
      trackGoEatToolEvent("reconcile_checker", "copy_summary")
      setTimeout(() => setCopied(false), 2000)
    })
  }

  return (
    <div className="sysdark:bg-[#08090B] sysdark:text-[#F5F7FA] min-h-dvh bg-white text-[#0B1220] antialiased selection:bg-[#1D4ED8] selection:text-white">
      <GoEatHeader active="Cẩm nang" />

      <div>
        <div aria-hidden="true" className="h-[76px]" />
        <div className="relative overflow-x-clip">
          <GuideRails />

          {/* Header */}
          <section className="sysdark:border-[#1F232A] relative border-b border-[#E3E7EE] pt-10 pb-8 lg:pt-14 lg:pb-10">
            <RailMarks />
            <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
              <div className="max-w-3xl">
                <Eyebrow index="01">Công cụ miễn phí cho HCNS &amp; Kế toán</Eyebrow>
                <h1
                  className="sysdark:text-[#F5F7FA] mt-2.5 font-semibold tracking-[-0.02em] [text-wrap:balance] text-[#0B1220]"
                  style={HEADING_STYLE}
                >
                  Kiểm tra logic đối soát suất ăn cuối ca &amp; phát hiện đếm trùng
                </h1>
                <p className="sysdark:text-[#A3AAB8] mt-3 text-sm leading-relaxed text-[#4B5565] sm:text-base">
                  Nhập số tổng của 1 ca ăn bất kỳ (không cần gửi danh sách nhân
                  sự thật). Công cụ đối chiếu ngay tập quyền ăn đã đặt, thẻ tạm
                  quên thẻ và ngoại lệ ngoài danh sách để chỉ ra chỗ lệch hoặc
                  nguy cơ đếm trùng trước khi ký biên bản với nhà thầu bếp.
                </p>
                <p className="sysdark:text-[#8B93A3] mt-2 font-mono text-xs text-[#5B6475]">
                  Xử lý 100% trên trình duyệt · Không lưu hay gửi số liệu của
                  nhà máy ra ngoài · Phiên bản công thức {FORMULA_VERSION}
                </p>
              </div>

              {/* Presets */}
              <div className="mt-6 flex flex-wrap items-center gap-2">
                <span className="sysdark:text-[#8B93A3] mr-1 font-mono text-xs font-semibold text-[#5B6475] uppercase">
                  Tình huống mẫu:
                </span>
                {PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      setInputs(p.data)
                      trackGoEatToolEvent("reconcile_checker", `preset_${p.id}`)
                    }}
                    className="sysdark:border-[#262B33] sysdark:bg-[#111317] sysdark:text-[#E6E9EF] sysdark:hover:border-[#3B82F6] rounded-md border border-[#D6DCE6] bg-[#F7F9FC] px-3 py-1.5 text-xs font-semibold text-[#1F2937] transition-colors hover:border-[#1D4ED8] hover:text-[#1D4ED8]"
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          </section>

          {/* Main 2-column workspace */}
          <section className="sysdark:border-[#1F232A] relative border-b border-[#E3E7EE] py-10 lg:py-12">
            <RailMarks />
            <div className="mx-auto grid max-w-6xl grid-cols-1 gap-8 px-4 sm:px-6 lg:grid-cols-12 lg:px-8">
              {/* Left: Inputs (5/12) */}
              <div className="space-y-6 lg:col-span-5">
                <div className="sysdark:border-[#1F232A] sysdark:bg-[#0E1014] rounded-xl border border-[#DCE4F0] bg-[#F9FBFE] p-5">
                  <div className="flex items-center justify-between">
                    <h2 className="sysdark:text-[#F5F7FA] font-mono text-xs font-semibold tracking-[0.06em] text-[#1D4ED8] uppercase">
                      1. Nguồn đăng ký &amp; thực nhận thuộc danh sách
                    </h2>
                    <button
                      type="button"
                      onClick={() => setInputs(PRESETS[0].data)}
                      className="sysdark:text-[#8B93A3] inline-flex items-center gap-1 text-xs text-[#5B6475] hover:text-[#1D4ED8]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      Đặt lại
                    </button>
                  </div>

                  <div className="mt-4 grid gap-4 sm:grid-cols-2">
                    <NumberInput
                      label="A. Chốt báo bếp đúng hạn"
                      hint="Số đăng ký khoá tại giờ chốt"
                      value={inputs.orderedCutoff}
                      onChange={(v) => update("orderedCutoff", v)}
                    />
                    <NumberInput
                      label="B. Tăng ca duyệt thêm"
                      hint="Phát sinh sau chốt được duyệt"
                      value={inputs.approvedOvertime}
                      onChange={(v) => update("approvedOvertime", v)}
                    />
                    <NumberInput
                      label="C1. Quẹt thẻ nhân viên chính"
                      hint="Người thuộc tập (A + B)"
                      value={inputs.servedMainCard}
                      onChange={(v) => update("servedMainCard", v)}
                    />
                    <NumberInput
                      label="C2. Nhận bằng thẻ tạm"
                      hint="Quên thẻ nhưng đã có trong (A + B)"
                      value={inputs.servedTempCard}
                      onChange={(v) => update("servedTempCard", v)}
                    />
                  </div>
                </div>

                <div className="sysdark:border-[#1F232A] sysdark:bg-[#0E1014] rounded-xl border border-[#DCE4F0] bg-[#F9FBFE] p-5">
                  <h2 className="sysdark:text-[#F5F7FA] font-mono text-xs font-semibold tracking-[0.06em] text-[#1D4ED8] uppercase">
                    2. Ngoại lệ ngoài danh sách chốt (D) &amp; Đơn giá
                  </h2>
                  <div className="mt-4 grid gap-4 sm:grid-cols-2">
                    <NumberInput
                      label="D1. Khách mời / Audit"
                      hint="Hạch toán chi phí tiếp khách"
                      value={inputs.extGuest}
                      onChange={(v) => update("extGuest", v)}
                    />
                    <NumberInput
                      label="D2. Nhân viên mới"
                      hint="Chưa kịp đồng bộ hồ sơ thẻ"
                      value={inputs.extNewStaff}
                      onChange={(v) => update("extNewStaff", v)}
                    />
                    <NumberInput
                      label="D3. Ký tay thiếu lý do"
                      hint="Chưa rõ mã lý do / người duyệt"
                      value={inputs.extUnverified}
                      onChange={(v) => update("extUnverified", v)}
                    />
                    <NumberInput
                      label="Đơn giá suất ăn (VNĐ)"
                      hint="Dùng tính giá trị đối soát"
                      value={inputs.unitPrice}
                      step={1000}
                      onChange={(v) => update("unitPrice", v)}
                    />
                  </div>

                  <div className="mt-4">
                    <span className="sysdark:text-[#F5F7FA] block text-sm font-medium text-[#111827]">
                      Cơ chế hợp đồng với nhà thầu bếp
                    </span>
                    <div className="mt-2 grid gap-2">
                      <label className="sysdark:border-[#262B33] sysdark:bg-[#111317] flex cursor-pointer items-start gap-2.5 rounded-lg border border-[#D6DCE6] bg-white p-3 text-xs">
                        <input
                          type="radio"
                          name="contractMode"
                          checked={
                            inputs.contractMode === "ordered_plus_valid_ext"
                          }
                          onChange={() =>
                            update("contractMode", "ordered_plus_valid_ext")
                          }
                          className="mt-0.5"
                        />
                        <span>
                          <strong className="sysdark:text-[#F5F7FA] block text-[#0B1220]">
                            Theo số đã chốt báo bếp + ngoại lệ hợp lệ
                          </strong>
                          <span className="sysdark:text-[#8B93A3] text-[#5B6475]">
                            Phổ biến nhất tại KCN: nhà máy chịu suất bỏ bữa sau
                            giờ chốt.
                          </span>
                        </span>
                      </label>
                      <label className="sysdark:border-[#262B33] sysdark:bg-[#111317] flex cursor-pointer items-start gap-2.5 rounded-lg border border-[#D6DCE6] bg-white p-3 text-xs">
                        <input
                          type="radio"
                          name="contractMode"
                          checked={inputs.contractMode === "actual_served"}
                          onChange={() =>
                            update("contractMode", "actual_served")
                          }
                          className="mt-0.5"
                        />
                        <span>
                          <strong className="sysdark:text-[#F5F7FA] block text-[#0B1220]">
                            Theo số thực nhận định danh + ngoại lệ hợp lệ
                          </strong>
                          <span className="sysdark:text-[#8B93A3] text-[#5B6475]">
                            Áp dụng cho hợp đồng thanh toán theo lượt ăn thực
                            tế.
                          </span>
                        </span>
                      </label>
                    </div>
                  </div>
                </div>
              </div>

              {/* Right: Results & Audit Alerts (7/12) */}
              <div className="space-y-6 lg:col-span-7">
                {/* KPI Cards */}
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div className="sysdark:border-[#1F232A] sysdark:bg-[#111317] rounded-xl border border-[#DCE4F0] bg-white p-4">
                    <p className="sysdark:text-[#8B93A3] font-mono text-[11px] text-[#5B6475] uppercase">
                      Tập đã đặt (A+B)
                    </p>
                    <p className="tnum sysdark:text-[#F5F7FA] mt-1 font-mono text-2xl font-bold text-[#0B1220]">
                      {fmtNum(calc.T)}
                    </p>
                  </div>
                  <div className="sysdark:border-[#1F232A] sysdark:bg-[#111317] rounded-xl border border-[#DCE4F0] bg-white p-4">
                    <p className="sysdark:text-[#8B93A3] font-mono text-[11px] text-[#5B6475] uppercase">
                      Đã nhận (C1+C2)
                    </p>
                    <p className="tnum sysdark:text-[#6EA8FF] mt-1 font-mono text-2xl font-bold text-[#1D4ED8]">
                      {fmtNum(calc.C)}
                    </p>
                  </div>
                  <div className="sysdark:border-[#1F232A] sysdark:bg-[#111317] rounded-xl border border-[#DCE4F0] bg-white p-4">
                    <p className="sysdark:text-[#8B93A3] font-mono text-[11px] text-[#5B6475] uppercase">
                      Không nhận (N)
                    </p>
                    <p className="tnum sysdark:text-[#F5F7FA] mt-1 font-mono text-2xl font-bold text-[#0B1220]">
                      {fmtNum(calc.noShow)}
                    </p>
                    <p className="tnum sysdark:text-[#8B93A3] font-mono text-[11px] text-[#5B6475]">
                      {calc.noShowRate.toFixed(1)}% tập đặt
                    </p>
                  </div>
                  <div className="sysdark:border-[#1F232A] sysdark:bg-[#111317] rounded-xl border border-[#DCE4F0] bg-white p-4">
                    <p className="sysdark:text-[#8B93A3] font-mono text-[11px] text-[#5B6475] uppercase">
                      Tổng khay phát
                    </p>
                    <p className="tnum sysdark:text-[#F5F7FA] mt-1 font-mono text-2xl font-bold text-[#0B1220]">
                      {fmtNum(calc.totalTraysServed)}
                    </p>
                    <p className="tnum sysdark:text-[#8B93A3] font-mono text-[11px] text-[#5B6475]">
                      Gồm {fmtNum(calc.extTotal)} ngoại lệ
                    </p>
                  </div>
                </div>

                {/* Audit alerts */}
                <div className="space-y-3">
                  {calc.alerts.map((a) => (
                    <div
                      key={a.title}
                      className={`flex items-start gap-3 rounded-xl border p-4 text-sm ${
                        a.level === "error"
                          ? "sysdark:border-[#7F1D1D] sysdark:bg-[#2A1215] border-[#FECACA] bg-[#FEF2F2]"
                          : a.level === "warn"
                            ? "sysdark:border-[#78350F] sysdark:bg-[#241A09] border-[#FDE68A] bg-[#FFFBEB]"
                            : "sysdark:border-[#14532D] sysdark:bg-[#0D2114] border-[#BBF7D0] bg-[#F0FDF4]"
                      }`}
                    >
                      {a.level === "ok" ? (
                        <CheckCircle2 className="mt-0.5 h-4.5 w-4.5 shrink-0 text-[#16A34A]" />
                      ) : (
                        <AlertTriangle
                          className={`mt-0.5 h-4.5 w-4.5 shrink-0 ${
                            a.level === "error"
                              ? "text-[#DC2626]"
                              : "text-[#D97706]"
                          }`}
                        />
                      )}
                      <div>
                        <p className="sysdark:text-[#F5F7FA] font-semibold text-[#0B1220]">
                          {a.title}
                        </p>
                        <p className="sysdark:text-[#C9CED8] mt-1 text-xs leading-relaxed text-[#374151]">
                          {a.detail}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Detailed reconciliation breakdown table */}
                <div className="sysdark:border-[#1F232A] overflow-hidden rounded-xl border border-[#DCE4F0]">
                  <div className="sysdark:border-[#1F232A] sysdark:bg-[#111317] flex flex-wrap items-center justify-between gap-2 border-b border-[#E3E7EE] bg-[#F7F9FC] px-4 py-3">
                    <span className="font-mono text-xs font-semibold text-[#1D4ED8] uppercase">
                      Bảng kết quả đối chiếu 3 bên (HCNS · Kế toán · Bếp)
                    </span>
                    <button
                      type="button"
                      onClick={handleCopySummary}
                      className="sysdark:border-[#262B33] sysdark:bg-[#16191E] sysdark:text-[#E6E9EF] inline-flex items-center gap-1.5 rounded-md border border-[#D6DCE6] bg-white px-2.5 py-1 text-xs font-semibold text-[#1F2937] hover:border-[#1D4ED8] hover:text-[#1D4ED8]"
                    >
                      {copied ? (
                        <Check className="h-3.5 w-3.5 text-[#16A34A]" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      {copied ? "Đã chép biên bản tóm tắt" : "Sao chép tóm tắt"}
                    </button>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <tbody className="sysdark:divide-[#1F232A] divide-y divide-[#E3E7EE]">
                        <tr>
                          <td className="px-4 py-3 font-medium">
                            Suất đủ căn cứ nghiệm thu ngay
                            <span className="sysdark:text-[#8B93A3] block text-xs font-normal text-[#5B6475]">
                              {inputs.contractMode === "ordered_plus_valid_ext"
                                ? "Tập đã báo bếp (A + B) + Khách mời & NV mới có lý do (D1 + D2)"
                                : "Thực nhận định danh thuộc tập (min(C, T)) + Khách mời & NV mới (D1 + D2)"}
                            </span>
                          </td>
                          <td className="tnum px-4 py-3 text-right font-mono font-bold">
                            {fmtNum(calc.payableVerified)} suất
                          </td>
                          <td className="tnum sysdark:text-[#6EA8FF] px-4 py-3 text-right font-mono font-bold text-[#1D4ED8]">
                            {fmtVnd(calc.verifiedAmount)}
                          </td>
                        </tr>
                        <tr>
                          <td className="px-4 py-3 font-medium">
                            Suất ký tay thiếu căn cứ (tạm treo chờ xác minh)
                            <span className="sysdark:text-[#8B93A3] block text-xs font-normal text-[#5B6475]">
                              Cột D3 chưa gắn mã lý do &amp; người duyệt
                            </span>
                          </td>
                          <td className="tnum px-4 py-3 text-right font-mono font-semibold text-[#D97706]">
                            {fmtNum(inputs.extUnverified)} suất
                          </td>
                          <td className="tnum px-4 py-3 text-right font-mono font-semibold text-[#D97706]">
                            {fmtVnd(calc.unverifiedAmount)}
                          </td>
                        </tr>
                        <tr className="sysdark:bg-[#0E1014] bg-[#F7F9FC]">
                          <td className="px-4 py-3 font-medium">
                            Chi phí suất khách mời cần tách sang Cost Center tiếp
                            khách
                          </td>
                          <td className="tnum px-4 py-3 text-right font-mono font-semibold">
                            {fmtNum(inputs.extGuest)} suất
                          </td>
                          <td className="tnum px-4 py-3 text-right font-mono font-semibold">
                            {fmtVnd(inputs.extGuest * inputs.unitPrice)}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Natural consultation CTA */}
                <div className="sysdark:border-[#1E3A8A] sysdark:bg-[#0F172A] flex flex-col gap-4 rounded-xl border border-[#BFDBFE] bg-[#EFF6FF] p-5 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <p className="sysdark:text-[#F5F7FA] text-sm font-semibold text-[#0B1220]">
                      Muốn tự động hoá toàn bộ bảng đối soát này bằng thẻ nhân
                      viên đang có?
                    </p>
                    <p className="sysdark:text-[#A3AAB8] mt-1 text-xs leading-relaxed text-[#374151]">
                      Đặt buổi rà nhanh 15 phút (1 ca ăn thực tế) để kiểm tra
                      chuẩn thẻ và cách tách biên bản HCNS – Kế toán – Thầu bếp.
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-2">
                    <a
                      href={CONTACT.zalo}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() =>
                        trackGoEatToolEvent("reconcile_checker", "cta_zalo")
                      }
                      className="inline-flex items-center gap-1.5 rounded-full bg-[#1D4ED8] px-4 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-[#1E40AF]"
                    >
                      Hẹn rà 15 phút qua Zalo
                      <ArrowRight className="h-3.5 w-3.5" />
                    </a>
                    <Link
                      href={TRY_DEMO_HREF}
                      className="sysdark:border-[#262B33] sysdark:bg-[#111317] sysdark:text-[#E6E9EF] inline-flex items-center gap-1.5 rounded-full border border-[#CBD5E1] bg-white px-4 py-2.5 text-xs font-semibold text-[#1F2937] hover:border-[#1D4ED8] hover:text-[#1D4ED8]"
                    >
                      Nhận demo 7 ngày
                    </Link>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-4 text-xs">
                  <Link
                    href="/cam-nang/mau-doi-soat-suat-an-nha-may-giua-hcns-va-nha-thau-bep"
                    className="sysdark:text-[#6EA8FF] inline-flex items-center gap-1.5 font-medium text-[#1D4ED8] hover:underline"
                  >
                    <FileSpreadsheet className="h-3.5 w-3.5" />
                    Đọc chi tiết hướng dẫn đối soát 3 bên cuối tháng
                  </Link>
                  <Link
                    href={BROCHURE_HREF}
                    className="sysdark:text-[#A3AAB8] text-[#4B5565] hover:underline"
                  >
                    Tải Hồ sơ giải pháp (In A4 / PDF)
                  </Link>
                </div>
              </div>
            </div>
          </section>

          <TryDemoBand />
        </div>
      </div>

      <GoEatFooter />
    </div>
  )
}
