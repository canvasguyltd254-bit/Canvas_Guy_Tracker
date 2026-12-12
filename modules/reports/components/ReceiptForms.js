"use client";
import { useMemo, useRef, useState } from "react";
import { C, Modal, Notice, Btn } from "@/shared/ui/ds";
import { apportionOldestFirst } from "@/shared/lib/payments/receipts";

const kes = n => (n || 0).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const input = { width: "100%", padding: "7px 9px", border: `1px solid ${C.line}`, borderRadius: C.radiusSm, fontFamily: "inherit", fontSize: 13, boxSizing: "border-box" };
const lab = { fontSize: 11, fontWeight: 700, color: C.muted, textTransform: "uppercase", marginBottom: 3, display: "block" };
const th = { textAlign: "left", fontSize: 11, fontWeight: 700, color: C.muted, textTransform: "uppercase", padding: "6px 8px", borderBottom: `1px solid ${C.line}`, whiteSpace: "nowrap" };
const td = { padding: "6px 8px", fontSize: 13, borderBottom: `1px solid ${C.line}`, verticalAlign: "middle" };
const num = { ...td, textAlign: "right", fontFamily: C.mono };

async function post(url, body) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json?.success) throw new Error(json?.error || "Could not confirm the save.");
  return json;
}

/** One receipt (e.g. cash picked up once) applied across several of the statement's open invoices. */
export function RecordReceiptModal({ statement, today, onClose, onDone }) {
  const open = useMemo(() => statement.invoices.filter(i => i.balance > 0), [statement]);
  const sortedOpen = useMemo(() => [...open].sort((a, b) => a.issued.localeCompare(b.issued) || a.invoice_number.localeCompare(b.invoice_number)), [open]);
  const [date, setDate] = useState(today);
  const [method, setMethod] = useState("cash");
  const [banked, setBanked] = useState("");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [amount, setAmount] = useState("");
  const [lines, setLines] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requestKey = useRef(null);
  const saving = useRef(false);

  const cents = v => Math.round((Number(v) || 0) * 100);
  const applied = Object.values(lines).reduce((t, v) => t + cents(v), 0);
  const total = cents(amount);
  const diff = total - applied;
  const lineList = sortedOpen.filter(i => cents(lines[i.orderId]) > 0).map(i => ({ order_id: i.orderId, amount: cents(lines[i.orderId]) / 100 }));
  const overApplied = open.some(i => cents(lines[i.orderId]) > Math.round(i.balance * 100));
  const ready = total > 0 && diff === 0 && lineList.length > 0 && reference.trim().length >= 2 && date && !overApplied;

  const apportion = () => {
    const r = apportionOldestFirst(open, Number(amount));
    setLines(Object.fromEntries(r.lines.map(l => [l.orderId, String(l.amount)])));
    setError(r.unapplied > 0 ? `KES ${kes(r.unapplied)} is more than these invoices owe. Reduce the amount, or record the rest against an order separately.` : "");
  };
  const submit = async () => {
    if (!ready || saving.current) return;
    saving.current = true;
    setBusy(true); setError("");
    try {
      // Keep the key even after a lost response or an edit to the same form.
      // A committed request with edited details is rejected, not re-recorded.
      requestKey.current ??= crypto.randomUUID();
      const json = await post("/api/receipts", { request_id: requestKey.current, received_on: date, method, banked_date: banked || null, reference, note, allocations: lineList, total: total / 100 });
      onDone(`Receipt of KES ${kes(total / 100)} ${json.data?.replayed ? "already recorded" : "recorded"} across ${lineList.length} invoice${lineList.length === 1 ? "" : "s"}.${json.gl_warning ? ` ${json.gl_warning}` : ""}`);
    } catch (e) {
      setError(`${e.message} If the save was interrupted, retry here without starting a new receipt.`);
    } finally { saving.current = false; setBusy(false); }
  };

  return (
    <Modal title="Record a receipt across invoices" onClose={onClose} wide
      footer={<><Btn onClick={onClose}>Cancel</Btn><Btn primary disabled={!ready || busy} onClick={submit}>{busy ? "Saving…" : "Record receipt"}</Btn></>}>
      <p style={{ fontSize: 12, color: C.muted, margin: "0 0 10px" }}>Use this when one amount was received once (e.g. cash picked up) and applied to several invoices. Each invoice gets its own payment line, and the statement shows the receipt and how it was split.</p>
      {error && <Notice color="red" style={{ marginBottom: 10 }}>{error}</Notice>}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10, marginBottom: 10 }}>
        <div><label style={lab}>Date received</label><input style={input} type="date" value={date} max={today} onChange={e => setDate(e.target.value)} /></div>
        <div><label style={lab}>Method</label>
          <select style={input} value={method} onChange={e => setMethod(e.target.value)}>{["cash", "mpesa", "bank", "cheque"].map(m => <option key={m} value={m}>{m === "mpesa" ? "M-PESA" : m[0].toUpperCase() + m.slice(1)}</option>)}</select></div>
        <div><label style={lab}>Banked on (optional)</label><input style={input} type="date" value={banked} min={date} onChange={e => setBanked(e.target.value)} /></div>
        <div><label style={lab}>Amount received (KES)</label><input style={input} inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} placeholder="500000" /></div>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "2fr 3fr", gap: 10, marginBottom: 12 }}>
        <div><label style={lab}>Reference</label><input style={input} value={reference} onChange={e => setReference(e.target.value)} placeholder="Cash pick up" /></div>
        <div><label style={lab}>Note (optional)</label><input style={input} value={note} onChange={e => setNote(e.target.value)} placeholder="e.g. picked up by driver, banked next day" /></div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
        <div style={{ fontSize: 13, fontWeight: 800 }}>Apply to invoices</div>
        <Btn small disabled={total <= 0} onClick={apportion}>Apportion oldest first</Btn>
        <span style={{ fontSize: 12, color: diff === 0 && total > 0 ? C.green : C.muted, marginLeft: "auto" }}>
          Applied KES {kes(applied / 100)} of {kes(total / 100)}{total > 0 && diff !== 0 ? ` · ${diff > 0 ? `${kes(diff / 100)} still to apply` : `${kes(-diff / 100)} too much`}` : ""}
        </span>
      </div>
      {open.length === 0 ? <div style={{ padding: 16, color: C.muted, textAlign: "center" }}>No open invoices on this statement.</div> : (
        <div style={{ overflow: "auto", maxHeight: "34vh", border: `1px solid ${C.line}`, borderRadius: C.radiusSm }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr><th style={th}>Invoice</th><th style={th}>Company</th><th style={th}>Issued</th><th style={{ ...th, textAlign: "right" }}>Balance</th><th style={{ ...th, textAlign: "right" }}>Apply (KES)</th></tr></thead>
            <tbody>{sortedOpen.map(i => {
              const over = cents(lines[i.orderId]) > Math.round(i.balance * 100);
              return (
                <tr key={i.orderId}>
                  <td style={td}>{i.invoice_number} · {i.order_num}</td><td style={td}>{i.company}</td><td style={td}>{i.issued}</td><td style={num}>{kes(i.balance)}</td>
                  <td style={{ ...td, textAlign: "right" }}><input style={{ ...input, width: 130, textAlign: "right", fontFamily: C.mono, borderColor: over ? C.red : C.line }} inputMode="decimal"
                    value={lines[i.orderId] ?? ""} onChange={e => setLines(l => ({ ...l, [i.orderId]: e.target.value }))} aria-label={`Apply to ${i.invoice_number}`} /></td>
                </tr>);
            })}</tbody>
          </table>
        </div>)}
      {overApplied && <div style={{ fontSize: 12, color: C.red, marginTop: 6 }}>A line is more than that invoice still owes. Reduce it, or record the excess separately.</div>}
    </Modal>
  );
}

/** Link payments that were recorded one by one into ONE receipt (same date, same method). */
export function GroupPaymentsModal({ statement, onClose, onDone }) {
  const candidates = useMemo(() => statement.payments.filter(p => !p.receiptPart), [statement]);
  const [picked, setPicked] = useState([]);
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const chosen = candidates.filter(p => picked.includes(p.id));
  const total = chosen.reduce((t, p) => t + Math.round(p.amount * 100), 0) / 100;
  const sameDate = new Set(chosen.map(p => p.date)).size <= 1;
  const sameMethod = new Set(chosen.map(p => p.method)).size <= 1;
  const toggle = p => { setPicked(v => v.includes(p.id) ? v.filter(x => x !== p.id) : [...v, p.id]); if (!reference) setReference(p.reference || ""); };
  const ready = chosen.length >= 2 && sameDate && sameMethod && reference.trim().length >= 2;
  const submit = async () => {
    setBusy(true); setError("");
    try { await post("/api/receipts/group", { payment_ids: picked, reference, note }); onDone(`${chosen.length} payments grouped as one receipt of KES ${kes(total)}.`); }
    catch (e) { setError(e.message); setBusy(false); }
  };
  return (
    <Modal title="Group payments as one receipt" onClose={onClose} wide
      footer={<><Btn onClick={onClose}>Cancel</Btn><Btn primary disabled={!ready || busy} onClick={submit}>{busy ? "Saving…" : "Group as one receipt"}</Btn></>}>
      <p style={{ fontSize: 12, color: C.muted, margin: "0 0 10px" }}>For payments that were entered separately but came from one pick-up or deposit. Amounts and invoices do not change; the statement will show one receipt with its apportionment. Payments must have the same date received and the same method.</p>
      {error && <Notice color="red" style={{ marginBottom: 10 }}>{error}</Notice>}
      {chosen.length >= 2 && !sameDate && <Notice color="red" style={{ marginBottom: 10 }}>These payments have different dates received.</Notice>}
      {chosen.length >= 2 && sameDate && !sameMethod && <Notice color="red" style={{ marginBottom: 10 }}>These payments have different methods.</Notice>}
      <div style={{ overflow: "auto", maxHeight: "40vh", border: `1px solid ${C.line}`, borderRadius: C.radiusSm, marginBottom: 10 }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead><tr><th style={th} /><th style={th}>Date</th><th style={th}>Invoice</th><th style={th}>Method</th><th style={th}>Reference</th><th style={{ ...th, textAlign: "right" }}>Amount</th></tr></thead>
          <tbody>{candidates.map(p => (
            <tr key={p.id}>
              <td style={td}><input type="checkbox" checked={picked.includes(p.id)} onChange={() => toggle(p)} aria-label={`Select ${p.invoice_number} ${p.date}`} /></td>
              <td style={td}>{p.date}</td><td style={td}>{p.invoice_number || p.order_num}</td><td style={td}>{p.method}</td><td style={td}>{p.reference}</td><td style={num}>{kes(p.amount)}</td>
            </tr>))}</tbody>
        </table>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "2fr 3fr", gap: 10, marginBottom: 6 }}>
        <div><label style={lab}>Reference</label><input style={input} value={reference} onChange={e => setReference(e.target.value)} placeholder="Cash pick up" /></div>
        <div><label style={lab}>Note (optional)</label><input style={input} value={note} onChange={e => setNote(e.target.value)} /></div>
      </div>
      <div style={{ fontSize: 13 }}>{chosen.length} selected · <strong style={{ fontFamily: C.mono }}>KES {kes(total)}</strong></div>
    </Modal>
  );
}
