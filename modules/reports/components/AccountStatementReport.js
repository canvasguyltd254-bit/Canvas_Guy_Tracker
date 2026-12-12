"use client";
import { useEffect, useMemo, useState, useCallback } from "react";
import Link from "next/link";
import { createClient } from "@/shared/supabase/client";
import { C, StatCard, Notice, Btn, Loading } from "@/shared/ui/ds";
import { fetchAllRows } from "@/shared/lib/reports/fetchAll";
import { searchCustomers, customerOptionLabel } from "@/shared/lib/customerReport";
import { Segmented, ExportButtons } from "./ReportBar";
import DrillPanel from "./DrillPanel";
import { RecordReceiptModal, GroupPaymentsModal } from "./ReceiptForms";

const kes = n => `KES ${(n || 0).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const MAX = 25;

const linkBtn = { background: "none", border: "none", padding: 0, color: "inherit", textDecoration: "underline", cursor: "pointer", fontFamily: "inherit", fontSize: "inherit" };

/** Figure that opens the records behind it. */
function Figure({ children, onClick, label }) {
  return (
    <button type="button" onClick={onClick} aria-label={`Show records behind ${label}`}
      style={{ ...linkBtn, color: C.ink, fontFamily: C.mono, textDecorationStyle: "dotted", textUnderlineOffset: 3 }}>{children}</button>
  );
}

function ClickableStat({ label, value, sub, alert, drillId, open }) {
  return (
    <button type="button" onClick={() => open(drillId, label)} aria-label={`${label}: show records`}
      style={{ all: "unset", cursor: "pointer", display: "block" }}>
      <StatCard label={`${label} ↗`} value={value} sub={sub} alert={alert} mono />
    </button>
  );
}

export default function AccountStatementReport({ today, initialIds = [] }) {
  const [customers, setCustomers] = useState([]);
  const [selected, setSelected] = useState(() => initialIds.slice(0, MAX));
  const [query, setQuery] = useState("");
  const [asAt, setAsAt] = useState(today);
  const [scope, setScope] = useState("outstanding");
  const [groups, setGroups] = useState([]);
  const [groupsError, setGroupsError] = useState("");
  const [state, setState] = useState({ loading: false, error: "", data: null });
  const [drillId, setDrillId] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [nonce, setNonce] = useState(0);
  const [receiptModal, setReceiptModal] = useState(null);   // "record" | "group"

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const sb = createClient();
        const rows = await fetchAllRows(
          (a, b) => sb.from("customers").select("id,name,phone,email,contact_person").order("name").order("id").range(a, b),
          { label: "customers" },
        );
        if (live) setCustomers(rows);
      } catch { if (live) setMsg("Could not load the company list. Retry by reloading the page."); }
    })();
    return () => { live = false; };
  }, []);

  const loadGroups = useCallback(async () => {
    try {
      const res = await fetch("/api/reports/statement-groups");
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not load saved groups.");
      setGroups(json.groups || []); setGroupsError("");
    } catch (e) { setGroupsError(e.message); }
  }, []);
  useEffect(() => { loadGroups(); }, [loadGroups]);

  const byId = useMemo(() => new Map(customers.map(c => [c.id, c])), [customers]);
  const matches = useMemo(() => searchCustomers(customers.filter(c => !selected.includes(c.id)), query, 8), [customers, selected, query]);

  const qs = useMemo(() => new URLSearchParams({ customerIds: selected.join(","), asAt, scope }).toString(), [selected, asAt, scope]);

  // Preview: reloads whenever the selection, cutoff or scope changes.
  useEffect(() => {
    if (!selected.length) { setState({ loading: false, error: "", data: null }); return undefined; }
    const ctl = new AbortController();
    setState(s => ({ ...s, loading: true, error: "" }));
    setDrillId(null);
    (async () => {
      try {
        const res = await fetch(`/api/reports/account-statement?${qs}`, { signal: ctl.signal });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json.error || "Could not build the statement.");
        setState({ loading: false, error: "", data: json.data });
      } catch (e) {
        if (e.name !== "AbortError") setState({ loading: false, error: e.message, data: null });
      }
    })();
    return () => ctl.abort();
  }, [qs, selected.length, nonce]);

  const add = id => { if (selected.length < MAX) setSelected(s => [...s, id]); setQuery(""); };
  const remove = id => setSelected(s => s.filter(x => x !== id));

  const saveGroup = async () => {
    const name = window.prompt("Name this group (e.g. the client name):");
    if (!name) return;
    const res = await fetch("/api/reports/statement-groups", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, customerIds: selected }) });
    const json = await res.json().catch(() => ({}));
    setMsg(res.ok ? `Saved group "${name.trim()}".` : (json.error || "Could not save the group."));
    if (res.ok) loadGroups();
  };
  const deleteGroup = async g => {
    if (!window.confirm(`Delete the saved group "${g.name}"? The companies are not affected.`)) return;
    const res = await fetch(`/api/reports/statement-groups/${g.id}`, { method: "DELETE" });
    setMsg(res.ok ? `Deleted group "${g.name}".` : "Could not delete the group.");
    if (res.ok) loadGroups();
  };

  const download = async kind => {
    setBusy(true); setMsg("");
    try {
      const params = new URLSearchParams(qs);
      params.set("version", state.data.version);
      const res = await fetch(`/api/reports/account-statement/${kind}?${params}`);
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        if (["STATEMENT_CHANGED", "STATEMENT_PROVISIONAL"].includes(j.code)) setNonce(n => n + 1);
        throw new Error(j.error || "Export failed. Nothing was produced.");
      }
      const blob = await res.blob();
      const cd = res.headers.get("Content-Disposition") || "";
      const name = /filename="?([^";]+)"?/.exec(cd)?.[1] || `Account_Statement_${asAt}.${kind}`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a"); a.href = url; a.download = name; a.click(); URL.revokeObjectURL(url);
    } catch (e) { setMsg(e.message); }
    setBusy(false);
  };

  const st = state.data;
  const open = (id, label) => setDrillId({ id, label });
  const drill = st && drillId ? st.drill[drillId.id] : null;
  const figureOf = id => {
    if (!st) return null;
    if (Object.hasOwn(st.totals, id)) return st.totals[id];
    if (id.startsWith("ageing:")) return st.ageing.find(a => a.drill === id)?.amount ?? null;
    const m = /^company:([^:]+):(\w+)$/.exec(id);
    if (m) return st.companies.find(c => c.id === m[1])?.[m[2]] ?? null;
    return null;
  };

  const th = { textAlign: "left", fontSize: 11, fontWeight: 700, color: C.muted, textTransform: "uppercase", padding: "8px 10px", borderBottom: `1px solid ${C.line}`, whiteSpace: "nowrap" };
  const td = { padding: "8px 10px", fontSize: 13, borderBottom: `1px solid ${C.line}` };
  const num = { ...td, textAlign: "right", fontFamily: C.mono, whiteSpace: "nowrap" };

  return (
    <div>
      {/* Companies */}
      <div style={{ background: C.card, border: `1px solid ${C.line}`, borderRadius: C.radius, padding: 14, marginBottom: 14 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: C.muted, textTransform: "uppercase", marginBottom: 8 }}>Companies on this statement ({selected.length}/{MAX})</div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
          {selected.map(id => (
            <span key={id} style={{ display: "inline-flex", alignItems: "center", gap: 6, background: C.coralBg, border: `1px solid ${C.coralBd}`, borderRadius: 20, padding: "4px 10px", fontSize: 13, fontWeight: 600 }}>
              {byId.get(id)?.name || "Company"}
              <button type="button" aria-label={`Remove ${byId.get(id)?.name || "company"}`} onClick={() => remove(id)} style={{ ...linkBtn, textDecoration: "none", fontWeight: 800 }}>×</button>
            </span>
          ))}
          {!selected.length && <span style={{ fontSize: 13, color: C.muted }}>Search and add one or more companies.</span>}
        </div>
        <input type="search" aria-label="Search companies" placeholder="Search by name, contact, phone or email…" value={query} onChange={e => setQuery(e.target.value)}
          style={{ width: "100%", minHeight: 38, border: `1px solid ${C.line}`, borderRadius: C.radiusSm, padding: "6px 12px", fontSize: 13, fontFamily: "inherit", boxSizing: "border-box" }} />
        {query && (
          <div role="listbox" style={{ border: `1px solid ${C.line}`, borderRadius: C.radiusSm, marginTop: 4, maxHeight: 260, overflow: "auto" }}>
            {matches.length === 0 && <div style={{ padding: 10, fontSize: 13, color: C.muted }}>No matching company.</div>}
            {matches.map(c => (
              <button key={c.id} type="button" role="option" onClick={() => add(c.id)}
                style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 12px", minHeight: 40, border: "none", borderBottom: `1px solid ${C.line}`, background: C.card, cursor: "pointer", fontFamily: "inherit", fontSize: 13 }}>
                {customerOptionLabel(c)}
              </button>
            ))}
          </div>
        )}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 10 }}>
          <span style={{ fontSize: 12, color: C.muted, fontWeight: 700 }}>Saved groups:</span>
          {groups.map(g => (
            <span key={g.id} style={{ display: "inline-flex", gap: 4, alignItems: "center", border: `1px solid ${C.line}`, borderRadius: 20, padding: "2px 4px 2px 10px", fontSize: 13 }}>
              <button type="button" onClick={() => setSelected(g.customers.map(c => c.id))} title={g.customers.map(c => c.name).join(", ")} style={{ ...linkBtn, textDecoration: "none", fontWeight: 600 }}>{g.name} ({g.customers.length})</button>
              <button type="button" aria-label={`Delete group ${g.name}`} onClick={() => deleteGroup(g)} style={{ ...linkBtn, textDecoration: "none", color: C.muted, padding: "0 6px" }}>×</button>
            </span>
          ))}
          {!groups.length && !groupsError && <span style={{ fontSize: 12, color: C.muted }}>none yet</span>}
          {groupsError && <span style={{ fontSize: 12, color: C.red }}>{groupsError}</span>}
          <Btn small onClick={saveGroup} disabled={!selected.length}>Save selection as group</Btn>
        </div>
        <div style={{ fontSize: 11, color: C.muted, marginTop: 6 }}>A group only remembers which companies to show together. Each company keeps its own invoices, payments and credit; nothing is merged and no credit moves between companies.</div>
      </div>

      {/* Options */}
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center", marginBottom: 14 }}>
        <label style={{ display: "inline-flex", gap: 8, alignItems: "center", fontSize: 13, fontWeight: 600 }}>As at
          <input type="date" value={asAt} max={today} onChange={e => e.target.value && setAsAt(e.target.value)}
            style={{ minHeight: 38, border: `1px solid ${C.line}`, borderRadius: C.radiusSm, padding: "4px 10px", fontFamily: "inherit" }} />
        </label>
        <Segmented label="Invoices in scope" value={scope} onChange={setScope}
          options={[{ value: "outstanding", label: "Outstanding only" }, { value: "all", label: "All invoices in scope" }]} />
        <div style={{ marginLeft: "auto" }}>
          <ExportButtons onPdf={() => download("pdf")} onCsv={() => download("csv")} busy={busy} disabled={!st || st.provisional || state.loading} />
        </div>
      </div>

      {msg && <Notice color="amber" style={{ marginBottom: 12 }}>{msg}</Notice>}
      {state.error && (
        <Notice color="red" style={{ marginBottom: 12 }}>
          {state.error} No statement was produced.{" "}
          <button type="button" onClick={() => setNonce(n => n + 1)} style={linkBtn}>Retry</button>
        </Notice>
      )}
      {state.loading && <Loading />}

      {st && !state.loading && (
        <>
          {st.notes.map(n => (
            <Notice key={n.code} color={n.level === "warn" ? "amber" : "blue"} style={{ marginBottom: 10 }}>
              {n.message}{n.drill && n.count > 0 && <> <button type="button" onClick={() => open(n.drill, n.code)} style={linkBtn}>Show {n.count} record{n.count === 1 ? "" : "s"}</button></>}
            </Notice>
          ))}

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 10, marginBottom: 12 }}>
            <ClickableStat label="Billed" value={kes(st.totals.billed)} sub={`${st.totals.invoiceCount} invoice${st.totals.invoiceCount === 1 ? "" : "s"} · ${st.scopeLabel}`} drillId="billed" open={open} />
            <ClickableStat label="Settled to date" value={kes(st.totals.settled)} drillId="settled" open={open} />
            <ClickableStat label="Outstanding" value={st.totals.outstanding > 0 ? kes(st.totals.outstanding) : "Cleared"} alert={st.totals.outstanding > 0} drillId="outstanding" open={open} />
            {st.totals.credit > 0 && <ClickableStat label="Overpaid / credit" value={kes(st.totals.credit)} sub="Not applied to other companies" drillId="credit" open={open} />}
            {st.unappliedReceipts.length > 0 && <ClickableStat label="Receipts awaiting an invoice" value={kes(st.drill.unapplied.total)} sub="Not included in Settled" drillId="unapplied" open={open} />}
          </div>

          {/* Ageing */}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 14 }}>
            {st.ageing.map(a => (
              <button key={a.key} type="button" disabled={!a.count} onClick={() => open(a.drill, a.label)}
                style={{ border: `1px solid ${C.line}`, borderRadius: C.radiusSm, background: C.card, padding: "8px 12px", cursor: a.count ? "pointer" : "default", fontFamily: "inherit", textAlign: "left", opacity: a.count ? 1 : 0.55 }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: C.muted, textTransform: "uppercase" }}>{a.label}</div>
                <div style={{ fontFamily: C.mono, fontSize: 13 }}>{kes(a.amount)} <span style={{ color: C.muted }}>· {a.count}</span></div>
              </button>
            ))}
          </div>

          {/* Company subtotals */}
          <div style={{ overflow: "auto", background: C.card, border: `1px solid ${C.line}`, borderRadius: C.radius, marginBottom: 14 }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead><tr><th style={th}>Company</th><th style={{ ...th, textAlign: "right" }}>Invoices</th><th style={{ ...th, textAlign: "right" }}>Billed</th><th style={{ ...th, textAlign: "right" }}>Settled</th><th style={{ ...th, textAlign: "right" }}>Outstanding</th></tr></thead>
              <tbody>
                {st.companies.map(c => (
                  <tr key={c.id}>
                    <td style={{ ...td, fontWeight: 600 }}><Link href={`/customers/${c.id}`} style={{ color: C.ink }}>{c.name}</Link></td>
                    <td style={num}><Figure label={`${c.name} invoices`} onClick={() => open(c.drill.invoiceCount, "Invoices")}>{c.invoiceCount}</Figure></td>
                    <td style={num}><Figure label={`${c.name} billed`} onClick={() => open(c.drill.billed, `${c.name} billed`)}>{kes(c.billed)}</Figure></td>
                    <td style={num}><Figure label={`${c.name} settled`} onClick={() => open(c.drill.settled, `${c.name} settled`)}>{kes(c.settled)}</Figure></td>
                    <td style={num}><Figure label={`${c.name} outstanding`} onClick={() => open(c.drill.outstanding, `${c.name} outstanding`)}>{kes(c.outstanding)}</Figure></td>
                  </tr>
                ))}
                <tr>
                  <td style={{ ...td, fontWeight: 800 }}>Combined total</td>
                  <td style={{ ...num, fontWeight: 800 }}><Figure label="combined invoice count" onClick={() => open("invoiceCount", "Invoices")}>{st.totals.invoiceCount}</Figure></td>
                  {["billed", "settled", "outstanding"].map(key => <td key={key} style={{ ...num, fontWeight: 800 }}>
                    <Figure label={`combined ${key}`} onClick={() => open(key, key)}>{kes(st.totals[key])}</Figure>
                  </td>)}
                </tr>
              </tbody>
            </table>
          </div>

          {/* Invoice register */}
          <div style={{ fontSize: 13, fontWeight: 800, margin: "4px 0 6px" }}>Invoice register (<Figure label="invoice count" onClick={() => open("invoiceCount", "Invoices")}>{st.invoices.length}</Figure>)</div>
          <div style={{ overflow: "auto", background: C.card, border: `1px solid ${C.line}`, borderRadius: C.radius, marginBottom: 14 }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead><tr>{["Company", "Invoice", "Issued", "Due"].map(h => <th key={h} style={th}>{h}</th>)}{["Billed", "Settled", "Balance"].map(h => <th key={h} style={{ ...th, textAlign: "right" }}>{h}</th>)}</tr></thead>
              <tbody>
                {st.invoices.length === 0 && <tr><td colSpan={7} style={{ ...td, color: C.muted, textAlign: "center" }}>No invoices in scope.</td></tr>}
                {st.invoices.map(i => (
                  <tr key={i.orderId}>
                    <td style={td}>{i.company}</td>
                    <td style={td}><Link href={`/orders/${i.orderId}`} style={{ color: C.coral, fontWeight: 700 }}>{i.invoice_number || i.order_num}</Link></td>
                    <td style={td}>{i.issued}</td><td style={td}>{i.due || "Undated"}</td>
                    <td style={num}>{kes(i.billed)}</td><td style={num}>{kes(i.settled)}</td><td style={num}>{kes(i.balance)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "4px 0 6px", flexWrap: "wrap" }}>
            <div style={{ fontSize: 13, fontWeight: 800 }}>Payments ({st.payments.length}){st.receipts?.some(r => r.grouped) ? ` · ${st.receipts.length} receipts` : ""}</div>
            <Btn small onClick={() => setReceiptModal("record")}>Record a receipt across invoices…</Btn>
            <Btn small onClick={() => setReceiptModal("group")}>Group payments as one receipt…</Btn>
          </div>
          <div style={{ overflow: "auto", background: C.card, border: `1px solid ${C.line}`, borderRadius: C.radius }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead><tr>{["Receipt", "Date", "Company", "Invoice", "Method", "Reference"].map(h => <th key={h} style={th}>{h}</th>)}<th style={{ ...th, textAlign: "right" }}>Amount</th><th style={{ ...th, textAlign: "right" }}>Invoice balance after</th></tr></thead>
              <tbody>
                {st.payments.length === 0 && <tr><td colSpan={8} style={{ ...td, color: C.muted, textAlign: "center" }}>No payments recorded.</td></tr>}
                {st.payments.map(p => (
                  <tr key={p.id}><td style={td}>{p.receiptSeq}{p.receiptPart ? " (part)" : ""}</td><td style={td}>{p.date}</td><td style={td}>{p.company}</td><td style={td}>{p.invoice_number || p.order_num}</td><td style={td}>{p.method}</td><td style={td}>{p.reference}</td><td style={num}>{kes(p.amount)}</td><td style={num}>{kes(p.balanceAfter)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {receiptModal === "record" && state.data && <RecordReceiptModal statement={state.data} today={today} onClose={() => setReceiptModal(null)} onDone={m => { setReceiptModal(null); setMsg(m); setNonce(n => n + 1); }} />}
      {receiptModal === "group" && state.data && <GroupPaymentsModal statement={state.data} onClose={() => setReceiptModal(null)} onDone={m => { setReceiptModal(null); setMsg(m); setNonce(n => n + 1); }} />}
      {drill && <DrillPanel drill={drill} figure={figureOf(drillId.id)} onClose={() => setDrillId(null)} />}
    </div>
  );
}
