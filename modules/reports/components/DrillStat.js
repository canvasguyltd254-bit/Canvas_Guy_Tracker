"use client";
import { useState } from "react";
import { StatCard } from "@/shared/ui/ds";
import DrillPanel from "./DrillPanel";

// The displayed report rows are the source, so the drill preserves every active filter.
export default function DrillStat({ rows, amount, figure, basis, columns, count = false, average = false, contributionLabel, ...card }) {
  const [open, setOpen] = useState(false);
  const records = open ? rows.map((r, i) => ({
    ...r, key: r.key ?? r.id ?? i, orderId: r.orderId,
    amount: count ? Number(amount?.(r) ?? 1) : Number(amount(r)),
  })) : [];
  const sum = records.reduce((n, r) => n + (count ? r.amount : Math.round(r.amount * 100)), 0);
  const total = count ? sum : average ? (records.length ? Math.round(sum / records.length) / 100 : 0) : sum / 100;
  return <>
    <button type="button" onClick={() => setOpen(true)} aria-label={`Show records behind ${card.label}`}
      style={{ display: "block", textAlign: "inherit", color: "inherit", font: "inherit", padding: 0, border: 0, background: "none", cursor: "pointer" }}>
      <StatCard {...card} label={`${card.label} ↗`} />
    </button>
    {open && <DrillPanel figure={figure} onClose={() => setOpen(false)} drill={{
      title: card.label, basis, kind: count ? "count" : "contributions", amountLabel: contributionLabel || (average ? "Average" : count ? "Count" : "Amount"),
      columns, rows: records, total, count: records.length, showContribution: count && !!amount,
    }} />}
  </>;
}
