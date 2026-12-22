import { useCallback, useEffect, useState } from "react";
import {
  BookOpen, Plus, Pencil, Users, DollarSign, Clock, CalendarDays, Download, Search, RefreshCw, Copy, Check,
  AlertTriangle, X, ExternalLink, Video, Send, ClipboardList,
} from "lucide-react";
import { authHeaders, authToken } from "../../lib/api";
import { formatPrice, formatDateTime } from "../../lib/format";

interface Masterclass {
  id: number;
  title: string;
  description: string;
  startsAt: string;
  durationMinutes: number;
  priceCents: number;
  currency: string;
  capacity: number | null;
  zoomMeetingId: string | null;
  meetingLink: string | null;
  inviteMode: "zoom_registrant" | "shared_link" | null;
  isActive: boolean;
  paidCount: number;
  pendingCount: number;
  revenueCents: number;
}

interface Registration {
  id: string;
  masterclassId: number;
  masterclassTitle: string;
  fullName: string;
  email: string;
  phone: string;
  participantType: "student" | "employee";
  organization: string;
  status: string;
  amountCents: number;
  currency: string;
  paypalOrderId: string | null;
  paypalCaptureId: string | null;
  payerEmail: string | null;
  paidAt: string | null;
  inviteStatus: string;
  inviteError: string | null;
  joinUrl: string | null;
  createdAt: string;
}

interface Integrations { paypal: boolean; paypalWebhook: boolean; zoom: boolean; email: boolean }

const PAGE_SIZE = 50;

const statusColors: Record<string, string> = {
  paid: "bg-emerald-50 text-emerald-700 border-emerald-200",
  pending: "bg-amber-50 text-amber-700 border-amber-200",
  failed: "bg-red-50 text-red-600 border-red-200",
  refunded: "bg-gray-100 text-gray-600 border-gray-200",
  duplicate: "bg-orange-50 text-orange-700 border-orange-200",
};
const inviteColors: Record<string, string> = {
  sent: "text-emerald-700",
  not_sent: "text-gray-500",
  failed: "text-red-600",
  cancelled: "text-gray-400",
};

const inputCls =
  "w-full px-3 py-2 border border-gray-200 rounded-lg text-[13px] focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 bg-white";

async function readJson(res: Response) {
  return res.json().catch(() => ({}));
}

export default function AdminCoursesPage() {
  const [masterclasses, setMasterclasses] = useState<Masterclass[]>([]);
  const [integrations, setIntegrations] = useState<Integrations | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<Masterclass | "new" | null>(null);

  const [regs, setRegs] = useState<Registration[]>([]);
  const [total, setTotal] = useState(0);
  const [regsLoading, setRegsLoading] = useState(true);
  const [filters, setFilters] = useState({ masterclassId: "", status: "paid", participantType: "", q: "" });
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [rowError, setRowError] = useState("");
  const [notice, setNotice] = useState("");
  const [bulkBusy, setBulkBusy] = useState<number | null>(null);

  const loadMasterclasses = useCallback(() => {
    fetch("/api/courses/admin/masterclasses", { headers: authHeaders() })
      .then(async (r) => {
        const data = await readJson(r);
        if (!r.ok) throw new Error(data.error || "Failed to load masterclasses");
        setMasterclasses(data.masterclasses || []);
        setIntegrations(data.integrations || null);
        setError("");
      })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, []);

  const queryString = useCallback(
    (extra: Record<string, string> = {}) => {
      const params = new URLSearchParams();
      Object.entries({ ...filters, ...extra }).forEach(([k, v]) => v && params.set(k, v));
      return params.toString();
    },
    [filters]
  );

  const loadRegistrations = useCallback(() => {
    setRegsLoading(true);
    fetch(`/api/courses/admin/registrations?${queryString({ page: String(page), limit: String(PAGE_SIZE) })}`, { headers: authHeaders() })
      .then(async (r) => {
        const data = await readJson(r);
        if (!r.ok) throw new Error(data.error || "Failed to load registrations");
        setRegs(data.items || []);
        setTotal(data.total || 0);
      })
      .catch((e) => setRowError(e.message))
      .finally(() => setRegsLoading(false));
  }, [queryString, page]);

  useEffect(() => { loadMasterclasses(); }, [loadMasterclasses]);
  useEffect(() => { loadRegistrations(); }, [loadRegistrations]);

  // Debounce search box → filter
  useEffect(() => {
    const t = setTimeout(() => {
      setFilters((f) => (f.q === search ? f : { ...f, q: search }));
      setPage(1);
    }, 350);
    return () => clearTimeout(t);
  }, [search]);

  const setFilter = (key: keyof typeof filters, value: string) => {
    setFilters((f) => ({ ...f, [key]: value }));
    setPage(1);
  };

  const exportCsv = async () => {
    const res = await fetch(`/api/courses/admin/registrations/export?${queryString()}`, { headers: authToken() });
    if (!res.ok) return setRowError("Export failed");
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = `masterclass-registrations-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const sendInvite = async (reg: Registration) => {
    setBusyId(reg.id);
    setRowError("");
    const res = await fetch(`/api/courses/admin/registrations/${reg.id}/invite`, { method: "POST", headers: authHeaders() });
    const data = await readJson(res);
    setBusyId(null);
    if (!res.ok) setRowError(`${reg.fullName}: ${data.error || "Invite failed"}`);
    loadRegistrations();
  };

  const copyLink = async (reg: Registration) => {
    if (!reg.joinUrl) return;
    await navigator.clipboard.writeText(reg.joinUrl).catch(() => {});
    setCopiedId(reg.id);
    setTimeout(() => setCopiedId(null), 1500);
  };

  const copyAttendees = async (m: Masterclass) => {
    const res = await fetch(`/api/courses/admin/registrations?masterclassId=${m.id}&status=paid&limit=200`, { headers: authHeaders() });
    const data = await readJson(res);
    if (!res.ok) return setRowError(data.error || "Could not load attendees");
    const items: Registration[] = data.items || [];
    const lines = items
      .map((r) => `${r.fullName} <${r.email}>`)
      .sort((a, b) => a.localeCompare(b));
    await navigator.clipboard.writeText(lines.join("\n")).catch(() => {});
    setNotice(`Copied ${items.length} paid attendee${items.length === 1 ? "" : "s"} for "${m.title}". Use it to admit people from the waiting room.`);
  };

  const emailAllLinks = async (m: Masterclass) => {
    if (!confirm(`Email the joining link to all ${m.paidCount} paid attendee(s) of "${m.title}"? People who already got it will get it again.`)) return;
    setBulkBusy(m.id);
    setRowError("");
    const res = await fetch(`/api/courses/admin/masterclasses/${m.id}/send-links`, { method: "POST", headers: authHeaders() });
    const data = await readJson(res);
    setBulkBusy(null);
    if (!res.ok) return setRowError(data.error || "Sending failed");
    setNotice(`Sent ${data.sent} email${data.sent === 1 ? "" : "s"}${data.failed ? `, ${data.failed} failed (see the Registrations table)` : ""}.`);
    loadRegistrations();
  };

  const totals = masterclasses.reduce(
    (acc, m) => ({ paid: acc.paid + m.paidCount, revenue: acc.revenue + m.revenueCents, pending: acc.pending + m.pendingCount }),
    { paid: 0, revenue: 0, pending: 0 }
  );
  const upcoming = masterclasses.filter((m) => m.isActive && new Date(m.startsAt) > new Date()).length;
  const missing = integrations
    ? [
        !integrations.paypal && "PayPal (PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET)",
        !integrations.paypalWebhook && "PayPal webhook (PAYPAL_WEBHOOK_ID)",
        !integrations.email && "Email for joining links (SMTP_USER / SMTP_PASS)",
      ].filter(Boolean)
    : [];
  const pages = Math.max(Math.ceil(total / PAGE_SIZE), 1);

  if (loading) return <div className="flex items-center justify-center h-96"><div className="w-8 h-8 border-2 border-gray-200 border-t-indigo-600 rounded-full animate-spin" /></div>;

  if (error) {
    return (
      <div className="bg-white border border-red-200 rounded-xl p-16 text-center">
        <p className="text-sm text-red-700 font-medium">{error}</p>
        <p className="text-[12px] text-gray-500 mt-2">Check that NEON_DATABASE_URL is set on the server.</p>
      </div>
    );
  }

  return (
    <div className="animate-fade-in">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-6">
        <div className="pl-10 sm:pl-0">
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-gray-900">Courses</h1>
          <p className="text-sm text-gray-500 mt-1">Masterclasses, payments and Zoom invites</p>
        </div>
        <div className="flex gap-2">
          <a href="/courses" target="_blank" rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-3.5 py-2 border border-gray-200 bg-white rounded-lg text-[13px] font-semibold text-gray-700 hover:bg-gray-50">
            <ExternalLink size={14} />Public page
          </a>
          <button onClick={() => setEditing("new")}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 text-white rounded-lg text-[13px] font-semibold hover:bg-indigo-700 shadow-sm">
            <Plus size={15} />New masterclass
          </button>
        </div>
      </div>

      {missing.length > 0 && (
        <div className="flex gap-3 bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 mb-6 text-[13px] text-amber-800">
          <AlertTriangle size={16} className="shrink-0 mt-0.5" />
          <div><span className="font-semibold">Not configured on the server:</span> {missing.join(" · ")}</div>
        </div>
      )}

      {integrations && !integrations.zoom && (
        <p className="text-[12px] text-gray-500 mb-4">
          Zoom API not connected: using a shared meeting link per masterclass (free plan). Paid people get the link by email; admit them from the waiting room.
        </p>
      )}

      {notice && (
        <div className="flex items-center justify-between gap-3 text-[13px] text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-4 py-2.5 mb-4">
          {notice}<button onClick={() => setNotice("")}><X size={14} /></button>
        </div>
      )}

      {/* Stats */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-6">
        {[
          { label: "Paid registrations", value: totals.paid.toLocaleString(), Icon: Users, tint: "text-indigo-600 bg-indigo-50" },
          { label: "Revenue", value: formatPrice(totals.revenue), Icon: DollarSign, tint: "text-emerald-600 bg-emerald-50" },
          { label: "Unfinished checkouts", value: totals.pending.toLocaleString(), Icon: Clock, tint: "text-amber-600 bg-amber-50" },
          { label: "Upcoming classes", value: upcoming.toLocaleString(), Icon: CalendarDays, tint: "text-sky-600 bg-sky-50" },
        ].map(({ label, value, Icon, tint }) => (
          <div key={label} className="bg-white border border-gray-200 rounded-xl p-4">
            <div className={`w-8 h-8 rounded-lg flex items-center justify-center ${tint}`}><Icon size={16} /></div>
            <p className="text-[22px] font-bold text-gray-900 mt-3 leading-none">{value}</p>
            <p className="text-[12px] text-gray-500 mt-1.5">{label}</p>
          </div>
        ))}
      </div>

      {/* Masterclasses */}
      <h2 className="text-[15px] font-bold text-gray-900 mb-3">Masterclasses</h2>
      {masterclasses.length === 0 ? (
        <div className="bg-white border border-gray-200 rounded-xl p-12 text-center mb-8">
          <div className="w-14 h-14 rounded-full bg-gray-100 flex items-center justify-center mx-auto mb-4"><BookOpen size={24} className="text-gray-400" /></div>
          <p className="text-sm text-gray-500 font-medium">No masterclasses yet</p>
          <button onClick={() => setEditing("new")} className="mt-3 text-[13px] font-semibold text-indigo-600 hover:text-indigo-700">Create your first masterclass</button>
        </div>
      ) : (
        <div className="grid md:grid-cols-2 gap-3 mb-8">
          {masterclasses.map((m) => {
            const past = new Date(m.startsAt) <= new Date();
            return (
              <div key={m.id} className="bg-white border border-gray-200 rounded-xl p-4 hover:shadow-md hover:border-gray-300 transition-all">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="font-semibold text-gray-900 text-[15px]">{m.title}</h3>
                      <span className={`px-2 py-0.5 rounded-md text-[11px] font-semibold border ${
                        !m.isActive ? "bg-gray-100 text-gray-500 border-gray-200" : past ? "bg-sky-50 text-sky-700 border-sky-200" : "bg-emerald-50 text-emerald-700 border-emerald-200"
                      }`}>{!m.isActive ? "Hidden" : past ? "Completed" : "Open"}</span>
                    </div>
                    <p className="text-[12px] text-gray-500 mt-1">{formatDateTime(m.startsAt)} · {m.durationMinutes} min · {formatPrice(m.priceCents, m.currency)}</p>
                  </div>
                  <button onClick={() => setEditing(m)} className="p-2 text-gray-400 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg" title="Edit"><Pencil size={15} /></button>
                </div>
                <div className="flex items-center gap-4 mt-3 text-[12px] text-gray-600 flex-wrap">
                  <span><strong className="text-gray-900">{m.paidCount}</strong>{m.capacity ? ` / ${m.capacity}` : ""} paid</span>
                  <span><strong className="text-gray-900">{formatPrice(m.revenueCents, m.currency)}</strong> revenue</span>
                  <span className={`inline-flex items-center gap-1 ${m.inviteMode ? "" : "text-red-600 font-semibold"}`}>
                    <Video size={12} />
                    {m.inviteMode === "zoom_registrant" ? `Personal Zoom links · ${m.zoomMeetingId}` : m.inviteMode === "shared_link" ? "Shared meeting link" : "No meeting link"}
                  </span>
                </div>
                <div className="flex items-center gap-3 mt-3 pt-3 border-t border-gray-100 text-[12px] flex-wrap">
                  <button onClick={() => copyAttendees(m)} disabled={m.paidCount === 0}
                    className="inline-flex items-center gap-1 font-semibold text-gray-600 hover:text-indigo-600 disabled:opacity-40">
                    <ClipboardList size={13} />Copy attendee list
                  </button>
                  <button onClick={() => emailAllLinks(m)} disabled={m.paidCount === 0 || !m.inviteMode || bulkBusy === m.id}
                    className="inline-flex items-center gap-1 font-semibold text-gray-600 hover:text-indigo-600 disabled:opacity-40">
                    <Send size={13} className={bulkBusy === m.id ? "animate-pulse" : ""} />{bulkBusy === m.id ? "Sending…" : "Email link to all paid"}
                  </button>
                  <button onClick={() => { setFilter("masterclassId", String(m.id)); }} className="ml-auto text-indigo-600 font-semibold hover:text-indigo-700">
                    View registrations →
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Registrations */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 mb-3">
        <h2 className="text-[15px] font-bold text-gray-900">Registrations <span className="text-gray-400 font-medium">({total})</span></h2>
        <button onClick={exportCsv} className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-gray-200 bg-white rounded-lg text-[12px] font-semibold text-gray-700 hover:bg-gray-50 w-fit">
          <Download size={13} />Export CSV
        </button>
      </div>

      <div className="flex flex-col md:flex-row gap-2 mb-3">
        <div className="flex gap-1 bg-gray-100/80 rounded-lg p-1 w-fit overflow-x-auto">
          {["paid", "pending", "failed", "refunded", "duplicate", ""].map((s) => (
            <button key={s || "all"} onClick={() => setFilter("status", s)}
              className={`px-3 py-1.5 rounded-md text-[12px] font-semibold capitalize whitespace-nowrap transition-colors ${filters.status === s ? "bg-white text-gray-900 shadow-sm" : "text-gray-500 hover:text-gray-700"}`}>
              {s || "all"}
            </button>
          ))}
        </div>
        <select value={filters.masterclassId} onChange={(e) => setFilter("masterclassId", e.target.value)} className={`${inputCls} md:w-56`}>
          <option value="">All masterclasses</option>
          {masterclasses.map((m) => <option key={m.id} value={m.id}>{m.title}</option>)}
        </select>
        <select value={filters.participantType} onChange={(e) => setFilter("participantType", e.target.value)} className={`${inputCls} md:w-40`}>
          <option value="">Students & employees</option>
          <option value="student">Students</option>
          <option value="employee">Employees</option>
        </select>
        <div className="relative flex-1">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name, email, phone, organization"
            className={`${inputCls} pl-8`} maxLength={100} />
        </div>
      </div>

      {rowError && (
        <div className="flex items-center justify-between text-[13px] text-red-700 bg-red-50 border border-red-200 rounded-lg px-4 py-2.5 mb-3">
          {rowError}<button onClick={() => setRowError("")}><X size={14} /></button>
        </div>
      )}

      <div className="bg-white border border-gray-200 rounded-xl overflow-x-auto">
        <table className="w-full text-[13px] min-w-[960px]">
          <thead>
            <tr className="border-b border-gray-100 text-left text-[11px] uppercase tracking-wider text-gray-400">
              <th className="px-4 py-3 font-semibold">Participant</th>
              <th className="px-4 py-3 font-semibold">Organization</th>
              <th className="px-4 py-3 font-semibold">Masterclass</th>
              <th className="px-4 py-3 font-semibold">Payment</th>
              <th className="px-4 py-3 font-semibold">Joining link</th>
              <th className="px-4 py-3 font-semibold">Registered</th>
            </tr>
          </thead>
          <tbody>
            {regsLoading ? (
              <tr><td colSpan={6} className="px-4 py-12 text-center"><div className="w-6 h-6 border-2 border-gray-200 border-t-indigo-600 rounded-full animate-spin mx-auto" /></td></tr>
            ) : regs.length === 0 ? (
              <tr><td colSpan={6} className="px-4 py-12 text-center text-gray-500">No registrations match these filters</td></tr>
            ) : regs.map((r) => (
              <tr key={r.id} className="border-b border-gray-50 last:border-0 align-top hover:bg-gray-50/50">
                <td className="px-4 py-3">
                  <p className="font-semibold text-gray-900">{r.fullName}</p>
                  <p className="text-gray-500">{r.email}</p>
                  <p className="text-gray-500">{r.phone}</p>
                </td>
                <td className="px-4 py-3">
                  <span className={`inline-block px-1.5 py-0.5 rounded text-[11px] font-semibold capitalize ${r.participantType === "student" ? "bg-violet-50 text-violet-700" : "bg-sky-50 text-sky-700"}`}>{r.participantType}</span>
                  <p className="text-gray-700 mt-1">{r.organization}</p>
                </td>
                <td className="px-4 py-3 text-gray-700 max-w-[200px]">{r.masterclassTitle}</td>
                <td className="px-4 py-3">
                  <span className={`inline-block px-2 py-0.5 rounded-md text-[11px] font-semibold border capitalize ${statusColors[r.status] || ""}`}>{r.status}</span>
                  <p className="text-gray-700 mt-1 font-semibold">{formatPrice(r.amountCents, r.currency)}</p>
                  {r.paypalCaptureId && <p className="text-[11px] text-gray-400 font-mono" title="PayPal capture ID">{r.paypalCaptureId}</p>}
                  {r.status !== "paid" && r.inviteError && r.status !== "pending" && <p className="text-[11px] text-red-600 mt-1 max-w-[220px]">{r.inviteError}</p>}
                </td>
                <td className="px-4 py-3">
                  {r.status === "paid" || r.inviteStatus === "cancelled" ? (
                    <>
                      <p className={`font-semibold capitalize ${inviteColors[r.inviteStatus] || ""}`}>{r.inviteStatus.replace("_", " ")}</p>
                      {r.status === "paid" && r.inviteError && <p className="text-[11px] text-red-600 max-w-[220px]">{r.inviteError}</p>}
                      <div className="flex gap-1 mt-1">
                        {r.joinUrl && r.status === "paid" && (
                          <button onClick={() => copyLink(r)} className="inline-flex items-center gap-1 text-[11px] font-semibold text-gray-500 hover:text-indigo-600">
                            {copiedId === r.id ? <Check size={12} /> : <Copy size={12} />}{copiedId === r.id ? "Copied" : "Copy link"}
                          </button>
                        )}
                        {r.status === "paid" && (
                          <button disabled={busyId === r.id} onClick={() => sendInvite(r)}
                            className="inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-600 hover:text-indigo-700 disabled:opacity-50">
                            <RefreshCw size={12} className={busyId === r.id ? "animate-spin" : ""} />{r.inviteStatus === "failed" ? "Retry" : r.inviteStatus === "sent" ? "Resend" : "Send"}
                          </button>
                        )}
                      </div>
                    </>
                  ) : <span className="text-gray-300">—</span>}
                </td>
                <td className="px-4 py-3 text-gray-500 whitespace-nowrap">{new Date(r.createdAt).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {pages > 1 && (
        <div className="flex items-center justify-end gap-2 mt-3 text-[12px]">
          <button disabled={page <= 1} onClick={() => setPage((p) => p - 1)} className="px-3 py-1.5 border border-gray-200 rounded-lg bg-white disabled:opacity-40">Previous</button>
          <span className="text-gray-500">Page {page} of {pages}</span>
          <button disabled={page >= pages} onClick={() => setPage((p) => p + 1)} className="px-3 py-1.5 border border-gray-200 rounded-lg bg-white disabled:opacity-40">Next</button>
        </div>
      )}

      {editing && (
        <MasterclassModal
          masterclass={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); loadMasterclasses(); }}
        />
      )}
    </div>
  );
}

function toLocalInput(iso: string) {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function MasterclassModal({ masterclass, onClose, onSaved }: { masterclass: Masterclass | null; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({
    title: masterclass?.title || "",
    description: masterclass?.description || "",
    startsAt: masterclass ? toLocalInput(masterclass.startsAt) : "",
    durationMinutes: String(masterclass?.durationMinutes || 60),
    priceUsd: masterclass ? (masterclass.priceCents / 100).toFixed(2) : "2.00",
    capacity: masterclass?.capacity ? String(masterclass.capacity) : "",
    zoomMeetingId: masterclass?.zoomMeetingId || "",
    meetingLink: masterclass?.meetingLink || "",
    isActive: masterclass?.isActive ?? true,
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.startsAt) return setError("Please choose a start date and time");
    setSaving(true);
    setError("");
    const res = await fetch(masterclass ? `/api/courses/admin/masterclasses/${masterclass.id}` : "/api/courses/admin/masterclasses", {
      method: masterclass ? "PUT" : "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        ...form,
        startsAt: new Date(form.startsAt).toISOString(), // datetime-local is in the admin's own timezone
        durationMinutes: Number(form.durationMinutes),
        priceUsd: Number(form.priceUsd),
        capacity: form.capacity ? Number(form.capacity) : null,
      }),
    });
    const data = await readJson(res);
    setSaving(false);
    if (!res.ok) return setError(data.error || "Could not save");
    onSaved();
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/30 backdrop-blur-sm flex items-center justify-center p-4" onClick={onClose}>
      <form onSubmit={save} onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl shadow-xl w-full max-w-[560px] max-h-[90vh] overflow-y-auto p-6">
        <div className="flex items-center justify-between mb-5">
          <h2 className="text-[17px] font-bold text-gray-900">{masterclass ? "Edit masterclass" : "New masterclass"}</h2>
          <button type="button" onClick={onClose} className="p-1.5 text-gray-400 hover:text-gray-700 rounded-md"><X size={16} /></button>
        </div>

        {error && <div className="text-[13px] text-red-700 bg-red-50 border border-red-200 rounded-lg px-4 py-2.5 mb-4 font-medium">{error}</div>}

        <div className="space-y-3.5">
          <Field label="Title"><input value={form.title} onChange={set("title")} required maxLength={150} className={inputCls} placeholder="e.g. AI for Beginners Masterclass" /></Field>
          <Field label="Description"><textarea value={form.description} onChange={set("description")} rows={3} maxLength={2000} className={inputCls} placeholder="What participants will learn" /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Starts at (your local time)"><input type="datetime-local" value={form.startsAt} onChange={set("startsAt")} required className={inputCls} /></Field>
            <Field label="Duration (minutes)"><input type="number" min={15} max={600} value={form.durationMinutes} onChange={set("durationMinutes")} required className={inputCls} /></Field>
            <Field label="Price (USD)"><input type="number" min={1} step="0.01" value={form.priceUsd} onChange={set("priceUsd")} required className={inputCls} /></Field>
            <Field label="Seat limit (optional)"><input type="number" min={1} value={form.capacity} onChange={set("capacity")} className={inputCls} placeholder="Unlimited" /></Field>
          </div>
          <Field label="Meeting link" hint="Zoom (free) or Google Meet link. Never shown publicly; emailed only to paid people. Turn on the waiting room and a passcode.">
            <input type="url" value={form.meetingLink} onChange={set("meetingLink")} maxLength={500} className={inputCls} placeholder="https://us05web.zoom.us/j/81234567890?pwd=…" />
          </Field>
          <Field label="Zoom meeting ID (paid Zoom only, optional)" hint="Once the Zoom API keys are set on the server, each paid person gets a personal link for this meeting instead of the shared link.">
            <input value={form.zoomMeetingId} onChange={set("zoomMeetingId")} inputMode="numeric" maxLength={14} className={inputCls} placeholder="812 3456 7890" />
          </Field>
          <label className="flex items-center gap-2 text-[13px] text-gray-700 font-medium">
            <input type="checkbox" checked={form.isActive} onChange={(e) => setForm((f) => ({ ...f, isActive: e.target.checked }))} className="rounded" />
            Show on public Courses page
          </label>
        </div>

        <div className="flex justify-end gap-2 mt-6">
          <button type="button" onClick={onClose} className="px-4 py-2 rounded-lg text-[13px] font-semibold text-gray-600 hover:bg-gray-100">Cancel</button>
          <button type="submit" disabled={saving} className="px-4 py-2 rounded-lg text-[13px] font-semibold bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
            {saving ? "Saving…" : masterclass ? "Save changes" : "Create masterclass"}
          </button>
        </div>
      </form>
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-[12px] font-semibold text-gray-700 mb-1">{label}</label>
      {children}
      {hint && <p className="text-[11px] text-gray-400 mt-1">{hint}</p>}
    </div>
  );
}
