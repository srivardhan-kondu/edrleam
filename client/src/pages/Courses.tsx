import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  GraduationCap, CalendarDays, Clock, Users, CheckCircle2, ArrowLeft, Lock, Mail, Video, Briefcase, BookOpen,
} from "lucide-react";
import { loadPayPal } from "../lib/paypal";
import { formatPrice, formatDateTime } from "../lib/format";

interface Masterclass {
  id: number;
  title: string;
  description: string;
  startsAt: string;
  durationMinutes: number;
  priceCents: number;
  currency: string;
  seatsLeft: number | null;
}

interface CourseConfig {
  paymentsEnabled: boolean;
  paypalClientId: string | null;
  currency: string;
}

interface Details {
  fullName: string;
  email: string;
  phone: string;
  participantType: "" | "student" | "employee";
  organization: string;
}

interface Confirmation {
  fullName: string;
  email: string;
  masterclassTitle: string;
  startsAt: string;
  durationMinutes: number;
  inviteStatus: string;
  joinUrl: string | null;
  linkType: "personal" | "shared";
}

const emptyDetails: Details = { fullName: "", email: "", phone: "", participantType: "", organization: "" };

const inputCls =
  "w-full px-3.5 py-2.5 border border-gray-200 rounded-lg text-[14px] focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-colors disabled:bg-gray-50 disabled:text-gray-500";

function validate(d: Details): string | null {
  if (d.fullName.trim().length < 2) return "Please enter your full name";
  if (!/^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/.test(d.email.trim())) return "Please enter a valid email address";
  if (!/^\d{7,15}$/.test(d.phone.replace(/[\s\-().+]/g, ""))) return "Please enter a valid mobile number (with country code)";
  if (!d.participantType) return "Please choose Student or Employee";
  if (d.organization.trim().length < 2) {
    return d.participantType === "student" ? "Please enter your college / university" : "Please enter your company / organization";
  }
  return null;
}

async function readJson(res: Response) {
  return res.json().catch(() => ({}));
}

export default function CoursesPage() {
  const [config, setConfig] = useState<CourseConfig | null>(null);
  const [classes, setClasses] = useState<Masterclass[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const [selected, setSelected] = useState<Masterclass | null>(null);
  const [details, setDetails] = useState<Details>(emptyDetails);
  const [step, setStep] = useState<"details" | "pay" | "done">("details");
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState("");
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);

  const paypalRef = useRef<HTMLDivElement>(null);
  const detailsRef = useRef(details);
  detailsRef.current = details;

  useEffect(() => {
    Promise.all([fetch("/api/courses/config"), fetch("/api/courses")])
      .then(async ([cRes, mRes]) => {
        const [c, m] = await Promise.all([readJson(cRes), readJson(mRes)]);
        if (!cRes.ok || !mRes.ok) throw new Error(m.error || c.error || "Could not load masterclasses");
        setConfig(c);
        const list: Masterclass[] = Array.isArray(m) ? m : [];
        setClasses(list);
        if (list.length === 1) setSelected(list[0]);
      })
      .catch((e) => setLoadError(e.message || "Could not load masterclasses"))
      .finally(() => setLoading(false));
  }, []);

  // Render PayPal buttons once details are confirmed
  useEffect(() => {
    if (step !== "pay" || !selected || !config?.paypalClientId || !paypalRef.current) return;
    let buttons: { close: () => Promise<void> } | null = null;
    let cancelled = false;
    const masterclassId = selected.id;

    loadPayPal(config.paypalClientId, config.currency)
      .then((paypal) => {
        if (cancelled || !paypalRef.current) return;
        const instance = paypal.Buttons({
          style: { layout: "vertical", shape: "rect", label: "pay", height: 44 },
          createOrder: async () => {
            setError("");
            const res = await fetch(`/api/courses/${masterclassId}/orders`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(detailsRef.current),
            });
            const data = await readJson(res);
            if (!res.ok || !data.orderId) {
              const msg = data.error || "Could not start the payment";
              setError(msg);
              throw new Error(msg);
            }
            return data.orderId as string;
          },
          onApprove: async ({ orderID }, actions) => {
            setProcessing(true);
            let res: Response;
            try {
              res = await fetch(`/api/courses/orders/${encodeURIComponent(orderID)}/capture`, { method: "POST" });
            } catch {
              // Network dropped after approval: the PayPal webhook will still capture and send the invite
              setProcessing(false);
              setError(`Connection lost while confirming. If you were charged, your joining link will be emailed shortly (order ${orderID}).`);
              return;
            }
            const data = await readJson(res);
            setProcessing(false);
            if (res.ok && data.status === "paid") {
              setConfirmation(data.registration);
              setStep("done");
              return;
            }
            if (res.ok && data.status === "processing") {
              setConfirmation(null);
              setStep("done");
              return;
            }
            setError(data.error || "Payment could not be completed");
            if (data.retry) await actions.restart();
          },
          onCancel: () => setError("Payment cancelled. You have not been charged."),
          onError: () => setError((prev) => prev || "Something went wrong with PayPal. Please try again."),
        });
        buttons = instance;
        return instance.render(paypalRef.current);
      })
      .catch((e) => !cancelled && setError(e.message || "Could not load PayPal"));

    return () => {
      cancelled = true;
      buttons?.close().catch(() => {});
    };
  }, [step, selected, config]);

  const set = (key: keyof Details) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setDetails((d) => ({ ...d, [key]: e.target.value }));

  const continueToPayment = (e: React.FormEvent) => {
    e.preventDefault();
    const msg = validate(details);
    if (msg) return setError(msg);
    setError("");
    setStep("pay");
  };

  const chooseClass = (mc: Masterclass) => {
    setSelected(mc);
    setStep("details");
    setError("");
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-indigo-50/30">
      {/* Header */}
      <header className="border-b border-gray-100 bg-white/70 backdrop-blur">
        <div className="max-w-[1100px] mx-auto px-4 sm:px-6 h-16 flex items-center justify-between">
          <Link to="/courses" className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-lg bg-indigo-600 text-white flex items-center justify-center">
              <GraduationCap size={18} strokeWidth={2.5} />
            </div>
            <div>
              <span className="text-[15px] font-bold tracking-tight text-gray-900 block leading-none">Edleam</span>
              <span className="text-[10px] font-medium text-gray-400 uppercase tracking-[0.08em]">Courses</span>
            </div>
          </Link>
          <Link to="/login" className="text-[13px] font-semibold text-gray-500 hover:text-gray-900">Sign in</Link>
        </div>
      </header>

      <main className="max-w-[1100px] mx-auto px-4 sm:px-6 py-10">
        <div className="mb-8">
          <p className="text-[12px] font-semibold text-indigo-600 uppercase tracking-[0.1em]">Live masterclasses</p>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-gray-900 mt-1">Learn live with industry trainers</h1>
          <p className="text-[14px] text-gray-500 mt-2 max-w-[620px]">
            Register, pay securely with PayPal, and get the Zoom joining link by email. Only paid attendees are let in.
          </p>
        </div>

        {loading ? (
          <div className="flex items-center justify-center h-64"><div className="w-8 h-8 border-2 border-gray-200 border-t-indigo-600 rounded-full animate-spin" /></div>
        ) : loadError ? (
          <div className="bg-white border border-red-200 rounded-xl p-12 text-center text-[14px] text-red-700 font-medium">{loadError}</div>
        ) : step === "done" ? (
          <SuccessCard confirmation={confirmation} email={details.email} />
        ) : classes.length === 0 ? (
          <div className="bg-white border border-gray-200 rounded-xl p-16 text-center">
            <div className="w-14 h-14 rounded-full bg-gray-100 flex items-center justify-center mx-auto mb-4"><BookOpen size={24} className="text-gray-400" /></div>
            <p className="text-[14px] text-gray-600 font-medium">No upcoming masterclasses right now</p>
            <p className="text-[13px] text-gray-400 mt-1">Check back soon.</p>
          </div>
        ) : (
          <div className="grid lg:grid-cols-[1fr_420px] gap-6 items-start">
            {/* Masterclass list */}
            <div className="grid gap-3">
              {classes.map((mc) => {
                const active = selected?.id === mc.id;
                const full = mc.seatsLeft === 0;
                return (
                  <button
                    key={mc.id}
                    type="button"
                    disabled={full || processing}
                    onClick={() => chooseClass(mc)}
                    className={`text-left bg-white border rounded-xl p-5 transition-all duration-150 ${
                      active ? "border-indigo-500 ring-2 ring-indigo-500/15 shadow-sm" : "border-gray-200 hover:border-gray-300 hover:shadow-md"
                    } ${full ? "opacity-60 cursor-not-allowed" : ""}`}
                  >
                    <div className="flex items-start justify-between gap-4">
                      <h2 className="text-[17px] font-bold text-gray-900">{mc.title}</h2>
                      <span className="shrink-0 bg-indigo-50 text-indigo-700 text-[14px] font-bold px-2.5 py-1 rounded-lg">
                        {formatPrice(mc.priceCents, mc.currency)}
                      </span>
                    </div>
                    {mc.description && <p className="text-[13px] text-gray-500 mt-2 whitespace-pre-line">{mc.description}</p>}
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 mt-3 text-[12px] text-gray-500">
                      <span className="inline-flex items-center gap-1.5"><CalendarDays size={13} />{formatDateTime(mc.startsAt)}</span>
                      <span className="inline-flex items-center gap-1.5"><Clock size={13} />{mc.durationMinutes} min</span>
                      <span className="inline-flex items-center gap-1.5"><Video size={13} />Live on Zoom</span>
                      {mc.seatsLeft !== null && (
                        <span className={`inline-flex items-center gap-1.5 font-semibold ${full ? "text-red-600" : "text-emerald-600"}`}>
                          <Users size={13} />{full ? "Full" : `${mc.seatsLeft} seats left`}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Registration panel */}
            <div className="bg-white border border-gray-200 rounded-2xl p-6 shadow-sm lg:sticky lg:top-6">
              {!selected ? (
                <p className="text-[14px] text-gray-500 text-center py-10">Select a masterclass to register</p>
              ) : !config?.paymentsEnabled ? (
                <p className="text-[14px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3">
                  Registrations are temporarily unavailable. Please try again later.
                </p>
              ) : (
                <>
                  <p className="text-[11px] font-semibold text-gray-400 uppercase tracking-[0.1em]">Register for</p>
                  <h3 className="text-[16px] font-bold text-gray-900 mt-0.5">{selected.title}</h3>
                  <p className="text-[13px] text-gray-500 mt-0.5">{formatDateTime(selected.startsAt)}</p>

                  <form onSubmit={continueToPayment} className="mt-5 space-y-3.5" noValidate>
                    {error && (
                      <div className="text-[13px] text-red-700 bg-red-50 border border-red-200 rounded-lg px-4 py-3 font-medium" role="alert">{error}</div>
                    )}
                    <fieldset disabled={step !== "details"} className="space-y-3.5">
                      <div>
                        <label htmlFor="fullName" className="block text-[13px] font-medium text-gray-700 mb-1.5">Full name</label>
                        <input id="fullName" value={details.fullName} onChange={set("fullName")} autoComplete="name" maxLength={100} className={inputCls} placeholder="Your full name" />
                      </div>
                      <div>
                        <label htmlFor="email" className="block text-[13px] font-medium text-gray-700 mb-1.5">Email</label>
                        <input id="email" type="email" value={details.email} onChange={set("email")} autoComplete="email" maxLength={254} className={inputCls} placeholder="you@example.com" />
                        <p className="text-[11px] text-gray-400 mt-1">Your Zoom joining link will be sent here.</p>
                      </div>
                      <div>
                        <label htmlFor="phone" className="block text-[13px] font-medium text-gray-700 mb-1.5">Mobile number</label>
                        <input id="phone" type="tel" value={details.phone} onChange={set("phone")} autoComplete="tel" maxLength={20} className={inputCls} placeholder="+91 98765 43210" />
                      </div>
                      <div>
                        <span className="block text-[13px] font-medium text-gray-700 mb-1.5">I am a</span>
                        <div className="grid grid-cols-2 gap-2">
                          {([
                            { value: "student", label: "Student", Icon: GraduationCap },
                            { value: "employee", label: "Employee", Icon: Briefcase },
                          ] as const).map(({ value, label, Icon }) => (
                            <label
                              key={value}
                              className={`flex items-center justify-center gap-2 px-3 py-2.5 border rounded-lg text-[13px] font-semibold cursor-pointer transition-colors ${
                                details.participantType === value ? "border-indigo-500 bg-indigo-50 text-indigo-700" : "border-gray-200 text-gray-600 hover:bg-gray-50"
                              }`}
                            >
                              <input type="radio" name="participantType" value={value} checked={details.participantType === value}
                                onChange={() => setDetails((d) => ({ ...d, participantType: value }))} className="sr-only" />
                              <Icon size={15} />{label}
                            </label>
                          ))}
                        </div>
                      </div>
                      <div>
                        <label htmlFor="organization" className="block text-[13px] font-medium text-gray-700 mb-1.5">
                          {details.participantType === "student" ? "College / University" : details.participantType === "employee" ? "Company / Organization" : "Organization"}
                        </label>
                        <input id="organization" value={details.organization} onChange={set("organization")} autoComplete="organization" maxLength={150} className={inputCls}
                          placeholder={details.participantType === "student" ? "Your college name" : "Your company name"} />
                      </div>
                    </fieldset>

                    {step === "details" ? (
                      <button type="submit" className="w-full bg-indigo-600 text-white py-2.5 rounded-lg text-[14px] font-semibold hover:bg-indigo-700 transition-colors shadow-sm mt-1">
                        Continue to payment · {formatPrice(selected.priceCents, selected.currency)}
                      </button>
                    ) : (
                      <button type="button" disabled={processing} onClick={() => { setStep("details"); setError(""); }}
                        className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-gray-500 hover:text-gray-900 disabled:opacity-50">
                        <ArrowLeft size={14} />Edit details
                      </button>
                    )}
                  </form>

                  {processing && (
                    <div className="flex items-center gap-3 mt-4 text-[13px] text-gray-600">
                      <div className="w-5 h-5 border-2 border-gray-200 border-t-indigo-600 rounded-full animate-spin" />
                      Confirming your payment…
                    </div>
                  )}
                  {step === "pay" && (
                    <div className={`mt-4 ${processing ? "hidden" : ""}`}>
                      <div ref={paypalRef} />
                      <p className="flex items-center justify-center gap-1.5 text-[11px] text-gray-400 mt-2">
                        <Lock size={11} />Secure payment by PayPal. Cards accepted.
                      </p>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

function SuccessCard({ confirmation, email }: { confirmation: Confirmation | null; email: string }) {
  return (
    <div className="max-w-[560px] mx-auto bg-white border border-gray-200 rounded-2xl p-8 shadow-sm text-center">
      <div className="w-14 h-14 rounded-full bg-emerald-50 flex items-center justify-center mx-auto mb-4">
        <CheckCircle2 size={28} className="text-emerald-600" />
      </div>
      {confirmation ? (
        <>
          <h2 className="text-xl font-bold text-gray-900">You're registered!</h2>
          <p className="text-[14px] text-gray-500 mt-2">
            Thanks {confirmation.fullName.split(" ")[0]}. Your seat for <strong className="text-gray-900">{confirmation.masterclassTitle}</strong> is confirmed.
          </p>
          <p className="text-[13px] text-gray-500 mt-1">{formatDateTime(confirmation.startsAt)} · {confirmation.durationMinutes} min</p>

          <div className="mt-6 text-left bg-gray-50 border border-gray-200 rounded-xl p-4 text-[13px] text-gray-600 space-y-2">
            <p className="flex items-start gap-2">
              <Mail size={15} className="mt-0.5 shrink-0 text-indigo-600" />
              {confirmation.inviteStatus === "sent"
                ? <>We've emailed your receipt and the joining link to <strong className="text-gray-900">{confirmation.email}</strong>. Check spam if you don't see it.</>
                : <>We'll email your receipt and the joining link to <strong className="text-gray-900">{confirmation.email}</strong> before the session.</>}
            </p>
            {confirmation.linkType === "personal" ? (
              <p className="flex items-start gap-2">
                <Lock size={15} className="mt-0.5 shrink-0 text-indigo-600" />
                This link is unique to you and works on one device at a time. Please don't share it.
              </p>
            ) : (
              <>
                <p className="flex items-start gap-2">
                  <Users size={15} className="mt-0.5 shrink-0 text-indigo-600" />
                  <span>Join with the name you registered with, <strong className="text-gray-900">{confirmation.fullName}</strong>. The host lets paid attendees in from the waiting room.</span>
                </p>
                <p className="flex items-start gap-2">
                  <Lock size={15} className="mt-0.5 shrink-0 text-indigo-600" />
                  Please don't share the link. People who aren't on the paid list won't be admitted.
                </p>
              </>
            )}
          </div>

          {confirmation.joinUrl && (
            <a href={confirmation.joinUrl} target="_blank" rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-2 mt-6 w-full bg-indigo-600 text-white py-2.5 rounded-lg text-[14px] font-semibold hover:bg-indigo-700 transition-colors shadow-sm">
              <Video size={16} />Open joining link
            </a>
          )}
        </>
      ) : (
        <>
          <h2 className="text-xl font-bold text-gray-900">Payment received — confirming</h2>
          <p className="text-[14px] text-gray-500 mt-2">
            PayPal is still processing your payment. Once it clears, the joining link will be emailed to{" "}
            <strong className="text-gray-900">{email}</strong>.
          </p>
        </>
      )}
    </div>
  );
}
