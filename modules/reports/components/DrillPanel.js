"use client";
import Link from "next/link";
import { C, Modal, Notice } from "@/shared/ui/ds";

const kes2 = n => (n == null ? "" : Number(n).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

const COLS = {
  company:        { label: "Company" },
  invoice_number: { label: "Invoice" },
  order_num:      { label: "Order" },
  issued:         { label: "Issued" },
  due:            { label: "Due" },
  terms:          { label: "Terms" },
  scope:          { label: "Scope" },
  billed:         { label: "Billed", money: true },
  settled:        { label: "Settled", money: true },
  balance:        { label: "Balance", money: true },
  date:           { label: "Date" },
  reference:      { label: "Reference" },
  method:         { label: "Method" },
  banked_date:    { label: "Banked" },
  status:         { label: "Status" },
  payment_due_date: { label: "Payment due" },
  due_date:       { label: "Delivery due" },
  supplier_name:  { label: "Supplier" },
  purchase_date:  { label: "Purchase date" },
  items_bought:   { label: "Purchase" },
  revenue:        { label: "Revenue ex-VAT", money: true },
  materials:      { label: "Materials", money: true },
  labour:         { label: "Labour", money: true },
  direct:         { label: "Direct expenses", money: true },
  category:       { label: "Category" },
  cost:           { label: "Cost", money: true },
  profit:         { label: "Profit", money: true },
};

/**
 * Shows the records behind one headline figure. The `drill` entry comes from the same server
 * object as the figure, so the list always adds up to what was clicked (every record, not a page).
 * Reusable by other reports: pass { id, title, basis, kind, amountLabel, columns, rows, total, count, groups }.
 */
export default function DrillPanel({ drill, figure, onClose }) {
  if (!drill) return null;
  const cols = drill.columns || [];
  const multi = (drill.groups || []).length > 1;
  const standaloneAmount = drill.showContribution || ['payments', 'notes', 'contributions'].includes(drill.kind);
  const formatTotal = drill.kind === 'count' ? n => String(n) : n => `KES ${kes2(n)}`;
  const th = { textAlign: "left", fontSize: 11, fontWeight: 700, color: C.muted, textTransform: "uppercase", letterSpacing: ".04em", padding: "8px 10px", borderBottom: `1px solid ${C.line}`, whiteSpace: "nowrap", position: "sticky", top: 0, background: C.card };
  const td = { padding: "8px 10px", fontSize: 13, borderBottom: `1px solid ${C.line}`, verticalAlign: "top" };
  const mismatch = figure != null && Math.abs(figure - drill.total) > 0.004;

  return (
    <Modal title={drill.title} onClose={onClose} wide>
      <p style={{ fontSize: 12, color: C.muted, margin: "0 0 10px" }}>{drill.basis}</p>
      {mismatch && <Notice color="red" style={{ marginBottom: 10 }}>These records add up to {formatTotal(drill.total)}, not the figure you clicked ({formatTotal(figure)}). Do not rely on this figure; please report it.</Notice>}
      <div style={{ display: "flex", gap: 18, flexWrap: "wrap", marginBottom: 12, alignItems: "baseline" }}>
        <div><span style={{ fontSize: 11, color: C.muted, fontWeight: 700, textTransform: "uppercase" }}>{drill.amountLabel} total </span>
          <strong style={{ fontFamily: C.mono, fontSize: 18 }}>{formatTotal(drill.total)}</strong></div>
        <div style={{ fontSize: 13, color: C.muted }}>{drill.count} record{drill.count === 1 ? "" : "s"}</div>
      </div>
      {multi && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
          {drill.groups.map(g => (
            <div key={g.key} style={{ border: `1px solid ${C.line}`, borderRadius: C.radiusSm, padding: "6px 10px", fontSize: 12 }}>
              <div style={{ fontWeight: 700 }}>{g.label}</div>
              <div style={{ fontFamily: C.mono }}>{formatTotal(g.total)} <span style={{ color: C.muted }}>· {g.count}</span></div>
            </div>
          ))}
        </div>
      )}
      {drill.count === 0 ? (
        <div style={{ padding: 24, textAlign: "center", color: C.muted }}>No records behind this figure.</div>
      ) : (
        <div style={{ overflow: "auto", maxHeight: "55vh", border: `1px solid ${C.line}`, borderRadius: C.radiusSm }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                {cols.map(c => <th key={c} style={{ ...th, textAlign: COLS[c]?.money ? "right" : "left" }}>{COLS[c]?.label || c}</th>)}
                {standaloneAmount && <th style={{ ...th, textAlign: "right" }}>{drill.amountLabel}</th>}
                <th style={th}>Note</th>
              </tr>
            </thead>
            <tbody>
              {drill.rows.map(r => (
                <tr key={r.key}>
                  {cols.map(c => {
                    const v = r[c];
                    const def = COLS[c] || {};
                    if (c === "invoice_number") {
                      return <td key={c} style={td}>{r.orderId ? <Link href={`/orders/${r.orderId}`} style={{ color: C.coral, fontWeight: 700 }}>{v || r.order_num || "Order"}</Link> : (v || "—")}</td>;
                    }
                    return <td key={c} style={{ ...td, textAlign: def.money ? "right" : "left", fontFamily: def.money ? C.mono : "inherit", whiteSpace: def.money ? "nowrap" : "normal" }}>{def.money ? kes2(v) : (v || "")}</td>;
                  })}
                  {standaloneAmount && <td style={{ ...td, textAlign: "right", fontFamily: C.mono }}>{drill.kind === "count" ? r.amount : kes2(r.amount)}</td>}
                  <td style={{ ...td, color: C.muted, fontSize: 12 }}>{r.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}
