"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, FormEvent, ReactNode } from "react";
import { canReviewLabel, hasOfficer, labelField, matchesOrigin, routes, type Staff, type Cycle, type Handoff } from "./model";
import { LabelValidity } from "./LabelValidity";
import { CheckoutFields, emptyCheckout } from "./CheckoutFields";
import { RigStatus } from "./RigStatus";
import { dispatchLabels, lookupRigStickers } from "./actions";
import type { Officer, RigSticker } from "./model";
import { LabelArtwork } from "./LabelArtwork";
import { ThermalSettings, useThermalSettings } from "./ThermalSettings";
import { feedSticker, printLayout, printRun, saveThermalImage, stickerStyles, thermalSetup } from "./print";
import Link from "next/link";
import "./labels.css";
import { elapsed, receiptDetails, type ReceiptRow } from "./receipts";
import { ReceiptTracker } from "./ReceiptTracker";
const symbol = (glyph: string) =>
  function SymbolIcon({ size }: { size: number }) {
    return (
      <span aria-hidden style={{ fontSize: size, lineHeight: 1 }}>
        {glyph}
      </span>
    );
  };
const AlertTriangle = symbol("!"),
  ArrowLeftRight = symbol("⇄"),
  ArrowRight = symbol("→"),
  Check = symbol("✓"),
  ChevronLeft = symbol("‹"),
  ChevronRight = symbol("›"),
  History = symbol("↶"),
  Search = symbol("⌕"),
  X = symbol("×");
function Printer({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path d="M6 8V3H18V8M6 17H3V8H21V17H18M6 14H18V21H6Z" />
    </svg>
  );
}
function FeedButton({ setup, disabled }: { setup: LabelSetup; disabled?: boolean }) {
  const { width, pageHeight } = printLayout(setup);
  const [feeding, setFeeding] = useState(false);
  return (
    <button
      className="qh-btn qh-feed"
      type="button"
      disabled={disabled || feeding}
      title={`Print one blank sticker · ${width} × ${pageHeight} mm paper`}
      onClick={async () => {
        setFeeding(true);
        try {
          if (await feedSticker(setup) === "downloaded")
            window.alert("Open the blank PDF and print one copy at actual size.");
        } catch {
          window.alert("Could not print a blank sticker. Use the printer’s Feed button.");
        } finally {
          setFeeding(false);
        }
      }}
    >
      <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24"
        fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 10v10h16V10M12 15V3m-5 5 5-5 5 5M8 17h8" />
      </svg>
      {feeding ? "Preparing…" : "Feed 1 Sticker"}
    </button>
  );
}
type Mode = "single" | "bulk";
type Roll = "gap" | "continuous" | "mark";

interface LabelSetup {
  w: number;
  h: number;
  gap: number;
  left: number;
  top?: number;
  scale?: number;
  raised?: boolean;
  feed: string;
  roll: Roll;
  text: string;
  mono: boolean;
}

interface CycleInfo {
  id: Cycle;
  team: string;
  from: string;
  to: string;
  badge: string;
  tab: string;
  heading: string;
  help: string;
  prefix: string;
  nameLabel: string;
  cityLabel: string;
  verb: string;
  quick: string;
  after: Cycle[];
}

const CYCLES: CycleInfo[] = [
  {
    id: "im-qc",
    team: "IM team",
    from: "IM",
    to: "QC",
    badge: "QC PENDING",
    tab: "QC Pending",
    heading: "IM → QC dispatch",
    help: "IM sends rigs to QC for checking.",
    prefix: "IM",
    nameLabel: "IM name",
    cityLabel: "Location (origin city)",
    verb: "Send to QC",
    quick: "Send to QC",
    after: ["qc-im"],
  },
  {
    id: "qc-im",
    team: "QC team",
    from: "QC",
    to: "IM",
    badge: "QC CHECKOUT",
    tab: "QC Checkout",
    heading: "QC → IM checkout",
    help: "Select an FO or IFO and enter the checkout location for the sticker.",
    prefix: "QC",
    nameLabel: "QC name",
    cityLabel: "Location (destination city)",
    verb: "Check out to IM",
    quick: "Checkout",
    after: ["im-qc", "hw-qc"],
  },
  {
    id: "qc-hw",
    team: "QC to Hardware",
    from: "QC",
    to: "Hardware",
    badge: "QC FAIL",
    tab: "QC Fail (At HW)",
    heading: "QC → Hardware fail",
    help: "Rig failed QC and goes to Hardware for repair.",
    prefix: "QC",
    nameLabel: "QC name",
    cityLabel: "Location (QC city)",
    verb: "Send to Hardware",
    quick: "Fail",
    after: ["im-qc", "hw-qc"],
  },
  {
    id: "hw-qc",
    team: "Hardware return",
    from: "Hardware",
    to: "QC",
    badge: "RTD RIG",
    tab: "RTD Rig",
    heading: "Hardware → QC return",
    help: "Repaired rig goes back to QC for a recheck.",
    prefix: "HW",
    nameLabel: "Hardware name",
    cityLabel: "Location (repair city)",
    verb: "Return to QC",
    quick: "Return to QC",
    after: ["qc-hw"],
  },
];
const CYCLE = Object.fromEntries(CYCLES.map((c) => [c.id, c])) as Record<
  Cycle,
  CycleInfo
>;
const possible = (cycle: Cycle) =>
  CYCLES.filter((c) => c.after.includes(cycle));

const REASONS = [
  "Camera not recording",
  "Battery not charging",
  "Cable damaged",
  "Strap or mount damaged",
  "Storage fault",
  "Other",
];
const SIZES: [number, number][] = [
  [50, 25],
  [50, 30],
  [40, 20],
  [75, 50],
];
const BULK_LIMIT = 300;


const istFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata",
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: true,
});
function ist(at: number) {
  const p = Object.fromEntries(
    istFormat.formatToParts(at).map((x) => [x.type, x.value]),
  );
  return `${p.day} ${p.month} ${p.year}, ${p.hour}:${p.minute} ${(p.dayPeriod ?? "").toUpperCase()}`;
}
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function parseBulk(text: string) {
  const ics: string[] = [];
  const duplicates = new Set<string>();
  const invalid: string[] = [];
  const seen = new Set<string>();
  let over = false;
  const add = (ic: string) => {
    if (seen.has(ic)) duplicates.add(ic);
    else if (ics.length >= BULK_LIMIT) over = true;
    else {
      seen.add(ic);
      ics.push(ic);
    }
  };
  for (const raw of text.split(/[\s,;]+/).filter(Boolean)) {
    const token = raw.replace(/^ic-?/i, "");
    const range = token.match(/^(\d{1,8})-(?:ic-?)?(\d{1,8})$/i);
    if (/^\d{1,8}$/.test(token)) add(token);
    else if (range && Number(range[2]) >= Number(range[1])) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (end - start >= BULK_LIMIT) over = true;
      for (let n = start; n <= Math.min(end, start + BULK_LIMIT - 1); n++)
        add(String(n).padStart(range[1].length, "0"));
    } else invalid.push(raw);
  }
  return { ics, duplicates: [...duplicates], invalid, over };
}

function Badge({ cycle, mono = false }: { cycle: Cycle; mono?: boolean }) {
  return (
    <span className={`qh-badge ${mono ? "mono" : cycle}`}>
      {CYCLE[cycle].badge}
    </span>
  );
}

function labelName(item: Pick<Handoff, "cycle" | "name">) {
  return hasOfficer(item) ? item.name : `${CYCLE[item.cycle].prefix} - ${item.name || "Name"}`;
}

type ArtworkItem = Pick<Handoff, "ic" | "cycle" | "name" | "city" | "remark" | "at"> & {
  currentRig?: RigSticker;
};
type PrintItem = ArtworkItem & Pick<Handoff, "id" | "copies">;

function Sticker({
  item,
  setup,
  thermal,
  maxW = 352,
  maxH = 210,
}: {
  item: ArtworkItem;
  setup: LabelSetup;
  thermal: boolean;
  maxW?: number;
  maxH?: number;
}) {
  const {width, pitch}=printLayout(setup);
  const {gap:gapMm,roll}=setup;
  const scale = Math.min(maxW / width, maxH / pitch);
  const info = CYCLE[item.cycle];
  const rig = item.currentRig;
  return (
    <div className={`qh-roll${thermal ? " qh-thermal-strip" : ""}`}
      style={{ width: width * scale, "--roll-gap": `${100 * gapMm / width}%` } as CSSProperties}>
      <LabelArtwork setup={setup} thermal={thermal} ic={`IC-${item.ic || "___"}`} cycle={rig?.colorCycle ?? item.cycle}
        badge={item.ic === "TEST" ? "TEST ONLY" : rig?.badge ?? info.badge} sender={rig && !item.name ? rig.status : labelName(item)}
        city={item.city || "Location"} reason={item.cycle === "qc-hw" && (!rig || rig.badge === "QC FAIL") ? item.remark : ""} stamp={ist(item.at)} />
      {!thermal && gapMm > 0 && (
        <div className="qh-gap" style={{ aspectRatio: `${width} / ${gapMm}` }}>
          {gapMm * scale >= 11 && (
            <span>
              {gapMm} mm {roll === "mark" ? "black mark" : roll === "continuous" ? "gap" : "die-cut gap"}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function NumberBox({
  label,
  value,
  min,
  max,
  unit = "mm",
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  unit?: string;
  disabled?: boolean;
  onChange: (n: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <label className={`qh-num ${disabled ? "off" : ""}`}>
      <span>{label}</span>
      <input
        type="number"
        min={min}
        max={max}
        disabled={disabled}
        value={draft ?? value}
        onChange={(e) => {
          setDraft(e.target.value);
          const n = Number(e.target.value);
          if (e.target.value !== "" && n >= min && n <= max) onChange(n);
        }}
        onBlur={() => {
          if (draft !== null && draft !== "")
            onChange(Math.min(max, Math.max(min, Number(draft))));
          setDraft(null);
        }}
      />
      <em>{unit}</em>
    </label>
  );
}

function Modal({
  title,
  note,
  onClose,
  children,
}: {
  title: string;
  note: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      className="qh-vars qh-modal"
      onCancel={onClose}
    >
      <header>
        <div>
          <h2>{title}</h2>
          <p>{note}</p>
        </div>
        <button className="qh-icon" onClick={onClose} aria-label="Close">
          <X size={18} />
        </button>
      </header>
      <div className="qh-modal-body">{children}</div>
    </dialog>
  );
}
function Options({readOnly,children}:{readOnly:boolean;children:ReactNode}) {
  if (!readOnly) return children;
  return <details className="qh-panel"><summary>Reprint settings & test print</summary>{children}</details>;
}
export function LabelStation({
  initial,
  staff,
  officers,
  role,
  readOnly,
  person,
  home,
  hubs,
  stamp,
}: {
  initial: ReceiptRow[];
  staff: Staff[];
  officers: Officer[];
  role: string;
  readOnly: boolean;
  person: string;
  home: string;
  hubs: { id: string; name: string; city: string }[];
  stamp: number;
}) {
  const [saved, setRows] = useState<Handoff[]>([]);
  const [reviews, setReviews] = useState(new Map<string, { value: boolean; stamp: number }>());
  function validity(row: Handoff) {
    const local = reviews.get(row.id);
    return local?.stamp === stamp ? local.value : row.isValid ?? null;
  }
  const rows = useMemo<ReceiptRow[]>(() => {
    const ids = new Set(initial.map((r) => r.id));
    return [...saved.filter((r) => !ids.has(r.id)), ...initial].slice(0, 5000);
  }, [saved, initial]);
  const [now, setNow] = useState(stamp);
  const allowed = (key: Cycle) => role === "admin" || routes[key][0] === role;
  const [cycle, setCycle] = useState<Cycle>(
    CYCLES.find((c) => allowed(c.id))?.id || "im-qc",
  );
  const [actor, setActor] = useState(person);
  const [checkout, setCheckout] = useState(emptyCheckout);
  const toIM = cycle === "qc-im";
  const locations = useMemo(() => [...new Set(hubs.map(h => h.city).filter(Boolean))].sort(), [hubs]);
  const [recipient, setRecipient] = useState("");
  const [origin, setOrigin] = useState(
    staff.find((p) => p.id === person)?.hub || "",
  );
  const [busy, setBusy] = useState(false);
  const [lookingUp, setLookingUp] = useState(false);
  const [failure, setFailure] = useState("");
  const [sending, receiving] = routes[cycle];
  const eligible = staff.filter(
    (p) => p.role === sending && (role === "admin" || p.id === person),
  );
  const sendersFor = (location: string) =>
    sending === "im" && location
      ? eligible.filter((p) => matchesOrigin(p.hub, location, hubs))
      : eligible;
  const senders = sendersFor(origin);
  const sender = senders.find((p) => p.id === actor);
  const hub = sending === "im" ? origin : home;
  const city = hubs.find((h) => h.id === hub)?.city || "";
  const noLocalIM = sending === "im" && !!city && !senders.length;
  function changeOrigin(location: string) {
    const choices = sendersFor(location);
    setOrigin(location);
    setActor(location && choices.length === 1 ? choices[0].id :
      location && choices.some((p) => p.id === actor) ? actor : "");
    setFailure("");
    setResult(null);
  }
  const receivers = staff.filter((p) => p.role === receiving);
  const nextFor = (key: Cycle) =>
    CYCLES.filter((c) => !readOnly && allowed(c.id) && c.after.includes(key));
  const [mode, setMode] = useState<Mode>("single");
  const [ic, setIc] = useState("");
  const [bulk, setBulk] = useState("");
  const [remark, setRemark] = useState("");
  const [reason, setReason] = useState("");
  const [copies, setCopies] = useState(1);
  const [tried, setTried] = useState(false);
  const [thermal, setThermal] = useState(true);
  const [customSetup, setSetup] = useState<LabelSetup>(thermalSetup);
  const [toast, setToast] = useState("");
  const calibration = useThermalSettings(setToast);
  const setup = thermal ? calibration.setup : customSetup;
  const [lockGap, setLockGap] = useState(true);
  const [printing, setPrinting] = useState(false);
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<Handoff[] | null>(null);
  const [tab, setTab] = useState<Cycle | "all">("all");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(10);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [labels, setLabels] = useState<{
    title: string;
    items: PrintItem[];
    reprint: boolean;
  } | null>(null);
  const [trace, setTrace] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const icRef = useRef<HTMLInputElement>(null);
  const bulkRef = useRef<HTMLTextAreaElement>(null);
  const submitting = useRef(false);

  useEffect(() => {
    if (readOnly) return;
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, [readOnly]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(""), 4500);
    return () => clearTimeout(t);
  }, [toast]);

  const info = CYCLE[cycle];
  const latest = useMemo(() => {
    const map = new Map<string, Handoff>();
    for (const r of rows) if (!map.has(r.ic)) map.set(r.ic, r);
    return map;
  }, [rows]);

  const parsed = useMemo(() => parseBulk(bulk), [bulk]);
  const entered = mode === "single" ? (ic ? [ic] : []) : parsed.ics;
  const statusNumbers = entered.join(",");
  const blocked = entered.filter((x) => latest.get(x)?.cycle === cycle);
  const ready = entered; // Inventory, not historical labels, determines current custody.
  const unusual = ready.filter((x) => {
    const last = latest.get(x);
    return last ? !info.after.includes(last.cycle) : cycle !== "im-qc";
  });
  const total = ready.length * copies;
  const name = sender?.name || "";
  const finalRemark =
    cycle === "qc-hw"
      ? reason === "Other"
        ? remark.trim()
        : [reason, remark.trim()].filter(Boolean).join(": ")
      : remark.trim();

  const errors = {
    ic:
      mode === "single" && ic && !/^\d{1,8}$/.test(ic)
        ? "Enter an IC number with 1–8 digits."
        : entered.length === 0
          ? "Enter at least one IC number."
          : mode === "bulk" && parsed.invalid.length > 0
            ? `Fix or remove: ${parsed.invalid.slice(0, 4).join(", ")}`
            : mode === "bulk" && parsed.over
              ? `Keep each run to ${BULK_LIMIT} rigs or fewer.`
              : "",
    officer: toIM && !officers.some(p => p.id === checkout.personId && p.name === checkout.name && p.role === checkout.role.toLowerCase())
      ? `Select an active ${checkout.role}.` : "",
    location: toIM && !labelField(checkout.location) ? "Enter a checkout location." : "",
    name: name.trim() ? "" : `Choose the ${info.nameLabel}.`,
    city: city.trim() ? "" : "Enter a location.",
    reason: cycle !== "qc-hw" || reason ? "" : "Choose why this rig failed.",
    remark:
      cycle === "qc-hw" && reason === "Other" && !remark.trim()
        ? "Describe the fault."
        : "",
  };
  const icError =
    errors.ic && (tried || blocked.length > 0 || parsed.invalid.length > 0)
      ? errors.ic
      : "";
  const current = Math.min(page, Math.max(0, ready.length - 1));
  const previewIc = ready[current] ?? entered[0] ?? "";
  const previewItem = {
    ic: previewIc,
    cycle,
    name: toIM ? `${checkout.role} - ${checkout.name.trim() || "Name"}` : name.trim(),
    city: toIM ? checkout.location.trim() : city.trim(),
    remark: finalRemark,
    at: now,
  };
  const last = mode === "single" ? latest.get(ic) : undefined;
  const patch = (next: Partial<LabelSetup>) =>
    setSetup((s) => ({ ...s, ...next }));

  function chooseCycle(next: Cycle) {
    setCycle(next);
    setCheckout(emptyCheckout);
    setRecipient("");
    setActor(person);
    setOrigin(staff.find((p) => p.id === person)?.hub || "");
    setFailure("");
    setTried(false);
    setReason("");
    setRemark("");
    setPage(0);
  }

  function startNext(items: Handoff[], next: Cycle) {
    chooseCycle(next);
    setCopies(1);
    setResult(null);
    setTrace(null);
    setPicked(new Set());
    if (items.length === 1) {
      setMode("single");
      setIc(items[0].ic);
    } else {
      setMode("bulk");
      setBulk(items.map((x) => `IC-${x.ic}`).join("\n"));
    }
    setToast(
      `${items.length === 1 ? `IC-${items[0].ic}` : plural(items.length, "rig")} loaded. Check the details, then confirm.`,
    );
    setTimeout(() => {
      const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)")
        .matches;
      formRef.current?.scrollIntoView({
        behavior: smooth ? "smooth" : "auto",
        block: "start",
      });
      document.getElementById(next === "qc-im" ? "qh-officer" : "qh-name")?.focus({ preventScroll: true });
    }, 60);
  }

  async function printOnly() {
    if (submitting.current || readOnly) return;
    setFailure("");
    setResult(null);
    setTried(false);
    if (errors.ic) {
      setFailure(errors.ic);
      document.getElementById("qh-ic")?.focus();
      return;
    }
    const withOfficer = toIM && !!(checkout.name.trim() || checkout.location.trim());
    if (withOfficer && (errors.officer || errors.location)) {
      setFailure(`${errors.officer || errors.location} Or clear both fields for a status-only sticker.`);
      document.getElementById(errors.officer ? "qh-officer" : "qh-location")?.focus();
      return;
    }
    submitting.current = true;
    setLookingUp(true);
    try {
      const response = await lookupRigStickers(entered);
      if ("error" in response) {
        setFailure(response.error);
        return;
      }
      setLabels({
        title: "Print only · No inventory change",
        reprint: false,
        items: response.stickers.map(rig => ({
          ...previewItem,
          id: `print-${rig.ic}`,
          ic: rig.ic,
          name: withOfficer ? previewItem.name : toIM ? "" : name.trim(),
          city: withOfficer ? previewItem.city : rig.city,
          currentRig: rig,
          copies,
          at: response.at,
        })),
      });
    } catch {
      setFailure("Unable to check the rigs. Please retry.");
    } finally {
      submitting.current = false;
      setLookingUp(false);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (submitting.current) return;
    setTried(true);
    const bad = (Object.keys(errors) as (keyof typeof errors)[]).find(
      (k) => errors[k],
    );
    if (bad) {
      setResult(null);
      document.getElementById(`qh-${bad}`)?.focus();
      return;
    }
    if (submitting.current || readOnly || !allowed(cycle)) return;
    if (!recipient) {
      setFailure("Choose the recipient.");
      return;
    }
    if (
      !window.confirm(
        `${info.verb}: ${ready.length} rig(s) to ${receivers.find((p) => p.id === recipient)?.name} at Bangalore?${toIM ? `\nLabel: ${previewItem.name} · ${previewItem.city}` : ""}\nThis records an inventory movement even if printing is cancelled.`,
      )
    )
      return;
    submitting.current = true;
    setBusy(true);
    setFailure("");
    setResult(null);
    try {
      const response = await dispatchLabels({
        cycle,
        ids: ready,
        sender: actor,
        checkout: toIM ? checkout : undefined,
        recipient,
        hub,
        remark: finalRemark,
        copies,
      });
      if ("error" in response) {
        setFailure(response.error);
        return;
      }
      const added = response.rows;
      setRows((r) => [...added, ...r]);
      setNow(added[0].at);
      setLabels({
        title: "Handoff saved · Print labels",
        items: added,
        reprint: false,
      });
      setResult(added);
      setTried(false);
      setIc("");
      setBulk("");
      setCheckout(emptyCheckout);
      setRemark("");
      setReason("");
      setPage(0);
      setTab("all");
      setQuery("");
      setPicked(new Set());
      (mode === "single" ? icRef.current : bulkRef.current)?.focus({
        preventScroll: true,
      });
    } catch {
      setFailure(
        "Unable to confirm the save. Refresh and check history before retrying.",
      );
    } finally {
      setBusy(false);
      submitting.current = false;
    }
  }

  const q = query.trim().toLowerCase();
  const filtered = rows.filter(
    (r) =>
      (tab === "all" || r.cycle === tab) &&
      (!q ||
        `ic-${r.ic} ${labelName(r)} ${r.recipient} ${r.city} ${r.remark} ${CYCLE[r.cycle].badge} ${r.sentBy || ""}`
          .toLowerCase()
          .includes(q)),
  );
  const visible = filtered.slice(0, limit);
  const selected = rows.filter((r) => picked.has(r.id));
  const isLatest = (r: Handoff) => latest.get(r.ic)?.id === r.id;
  const groupNext =
    selected.length > 0 &&
    selected.every((r) => isLatest(r) && r.cycle === selected[0].cycle)
      ? nextFor(selected[0].cycle)
      : [];
  const allPicked =
    visible.length > 0 && visible.every((r) => picked.has(r.id));
  const toggle = (ids: string[], on: boolean) =>
    setPicked((p) => {
      const next = new Set(p);
      ids.forEach((id) => (on ? next.add(id) : next.delete(id)));
      return next;
    });
  const tall = setup.h > setup.w;
  const sizeKey = SIZES.find(
    ([a, b]) =>
      Math.max(setup.w, setup.h) === a && Math.min(setup.w, setup.h) === b,
  );
  const {width:feedWidth, pitch, pageHeight}=printLayout(setup);
  const paper = `${feedWidth} × ${pageHeight} mm`;
  const gapHint = setup.roll === "continuous"
    ? `Continuous roll: the ${setup.gap} mm gap is included in the page.`
    : `Set the printer to ${setup.roll === "mark" ? "black mark" : "gap"} sensing. Do not add the ${setup.gap} mm gap to the paper height.`;
  function testRoll(count: number) {
    setLabels({
      title: "Test print · No inventory change",
      reprint: false,
      items: Array.from({length: count}, (_, i) => ({
        id: `test-${i}`, ic: "TEST", name: thermal ? paper : "TEST",
        city: count === 1 ? "Alignment only" : `Sticker ${i + 1} of ${count}`,
        cycle, remark: "", at: now, copies: thermal ? 1 : 2,
      })),
    });
  }
  async function outputLabels(download: boolean, onlyIndex?: number) {
    if (printing || !labels) return;
    setPrinting(true);
    try {
      const mode = await printRun(setup, labels.items.map(i => labels.reprint ? 1 : i.copies), download, thermal, onlyIndex);
      if (!download && mode === "downloaded")
        window.alert("Open the downloaded PDF and print at actual size (100%).");
    } catch {
      window.alert(download
        ? "Could not prepare the PDF. Check your connection and try again."
        : "Could not open the print dialog. Choose Download PDF and print at actual size.");
    } finally {
      setPrinting(false);
    }
  }
  const snapshot = Math.max(stamp, saved[0]?.at || 0);
  const traceRows = trace ? rows.filter((r) => r.ic === trace).map(r => receiptDetails(r, snapshot)) : [];
  const tracker = <ReceiptTracker rows={rows} stamp={snapshot} trace={setTrace} autoRefresh={readOnly} />;
  const labelTotal = labels
    ? labels.items.reduce((n, x) => n + (labels.reprint ? 1 : x.copies), 0)
    : 0;
  const invalid = (msg: string) => ({
    "aria-invalid": Boolean(tried && msg) || undefined,
  });

  return (
    <div className="qh qh-vars">
      <style>{stickerStyles}</style>

      <div className="qh-bar">
        <strong>IRL Inventory</strong>
        <span className="qh-sample">
          <Link href="/">← Home</Link> ·{" "}
          {readOnly ? "View only" : <Link href="/handover/receive">Receive items</Link>}
        </span>
      </div>
      <main>
        <div className="qh-title">
          <Link href={role === "admin" ? "/?open=qc" : "/"} className="qh-crumb">
            ← Back to {role === "admin" ? "Quality check" : "Home"}
          </Link>
          <h1>QC Handoff and Labelling Process</h1>
        </div>

        <nav aria-label="QC handoff sections" className="qh-sections">
          {!readOnly && <a href="#new-handoff">New handoff</a>}
          <a href="#receipt-tracker">Receipt tracker</a>
          <a href="#label-history">Label history</a>
        </nav>
        {readOnly && tracker}
        <section id="new-handoff" className={readOnly ? "qh-print-options" : "qh-panel"} aria-label={readOnly ? "Reprint settings" : "New handoff"}>
          {!readOnly && <>
          <div className="qh-row-head">
            <h2>1. Choose handoff type</h2>
            <span>
              {setup.w} × {setup.h} mm · Gap {setup.gap} mm ·{" "}
              {tall ? "Portrait" : "Landscape"} ·{" "}
              {setup.mono ? "Monochrome" : "Colour"}
            </span>
          </div>
          <div
            className="qh-cycles"
            role="radiogroup"
            aria-label="Handoff type"
          >
            {CYCLES.map((c) => (
              <label
                key={c.id}
                className={`qh-cycle ${c.id} ${cycle === c.id ? "on" : ""}`}
              >
                <input
                  type="radio"
                  name="cycle"
                  disabled={busy || lookingUp || !allowed(c.id)}
                  checked={cycle === c.id}
                  onChange={() => {
                    chooseCycle(c.id);
                    setResult(null);
                  }}
                />
                <small>{c.team}</small>
                <b>
                  {c.from} <ArrowRight size={15} aria-hidden /> {c.to}
                </b>
                <Badge cycle={c.id} />
              </label>
            ))}
          </div>

          </>}
          <div className={readOnly ? "" : "qh-work"}>
            {!readOnly && (
            <form id="qh-form" ref={formRef} onSubmit={submit} noValidate>
              <h2 className="big">{info.heading}</h2>
              <p className="qh-help">
                {info.help} The label prints <b>{info.badge}</b>.
              </p>

              <div className="qh-seg" role="group" aria-label="Entry mode">
                <button
                  type="button"
                  aria-pressed={mode === "single"}
                  onClick={() => {
                    setMode("single");
                    setTried(false);
                    setPage(0);
                  }}
                >
                  One by one
                </button>
                <button
                  type="button"
                  aria-pressed={mode === "bulk"}
                  onClick={() => {
                    setMode("bulk");
                    setTried(false);
                    setPage(0);
                  }}
                >
                  Bulk (up to {BULK_LIMIT})
                </button>
              </div>

              <div className="qh-field">
                <div className="qh-label-row">
                  <label htmlFor="qh-ic">
                    {mode === "single" ? "IC number" : "IC numbers"} <i>*</i>
                  </label>
                  <span className="qh-count">{plural(total, "label")}</span>
                </div>
                {mode === "single" ? (
                  <div className={`qh-prefix main ${icError ? "bad" : ""}`}>
                    <span>IC-</span>
                    <input
                      id="qh-ic"
                      ref={icRef}
                      value={ic}
                      maxLength={14}
                      inputMode="numeric"
                      autoComplete="off"
                      placeholder="001"
                      aria-invalid={Boolean(icError) || undefined}
                      aria-describedby="qh-ic-note"
                      onChange={(e) => {
                        setIc(e.target.value.trim().replace(/^IC-/i, ""));
                        setResult(null);
                        setFailure("");
                      }}
                    />
                    <kbd>Enter to confirm</kbd>
                  </div>
                ) : (
                  <>
                    <textarea
                      id="qh-ic"
                      ref={bulkRef}
                      rows={5}
                      value={bulk}
                      maxLength={5000}
                      spellCheck={false}
                      placeholder={"IC-120\nIC-121\n130-145"}
                      aria-invalid={Boolean(icError) || undefined}
                      aria-describedby="qh-ic-note"
                      onChange={(e) => {
                        setBulk(e.target.value);
                        setFailure("");
                        setPage(0);
                        setResult(null);
                      }}
                    />
                    <div className="qh-bulk-help">
                      <span>One per line, or a range such as 001-020.</span>
                    </div>
                  </>
                )}
                <div id="qh-ic-note" className="qh-notes">
                  {!errors.ic && <RigStatus key={statusNumbers} numbers={statusNumbers} />}
                  {icError && <p className="err">{icError}</p>}
                  {mode === "bulk" && parsed.duplicates.length > 0 && (
                    <p className="warn">
                      <AlertTriangle size={14} />
                      Repeats removed:{" "}
                      {parsed.duplicates
                        .slice(0, 5)
                        .map((x) => `IC-${x}`)
                        .join(", ")}
                      {parsed.duplicates.length > 5
                        ? ` and ${parsed.duplicates.length - 5} more`
                        : ""}
                    </p>
                  )}
                  {mode === "bulk" &&
                    blocked.length > 0 &&
                    ready.length > 0 && (
                      <p className="warn">
                        <AlertTriangle size={14} />
                        Last label was {info.badge}. Reprint instead if already
                        sent:{" "}
                        {blocked
                          .slice(0, 5)
                          .map((x) => `IC-${x}`)
                          .join(", ")}
                        {blocked.length > 5
                          ? ` and ${blocked.length - 5} more`
                          : ""}
                      </p>
                    )}
                  {unusual.length > 0 && (
                    <p className="warn">
                      <AlertTriangle size={14} />
                      {mode === "single"
                        ? last
                          ? `Usual next step after ${CYCLE[last.cycle].badge}: ${possible(
                              last.cycle,
                            )
                              .map((x) => x.quick)
                              .join(" or ")}. Check before confirming.`
                          : `No earlier handoff for IC-${ic}. Check the number.`
                        : `${plural(unusual.length, "rig")} out of the usual order: ${unusual
                            .slice(0, 4)
                            .map((x) => `IC-${x}`)
                            .join(
                              ", ",
                            )}${unusual.length > 4 ? ` and ${unusual.length - 4} more` : ""}`}
                    </p>
                  )}
                  {last && (
                    <p className="last">
                      <span>Last label</span>
                      <Badge cycle={last.cycle} />
                      <span>{elapsed(now - last.at)} ago</span>
                      <button
                        type="button"
                        className="qh-link"
                        onClick={() => setTrace(last.ic)}
                      >
                        View history
                      </button>
                    </p>
                  )}
                </div>
              </div>

              {toIM && (
                <CheckoutFields
                  value={checkout}
                  officers={officers}
                  locations={locations}
                  nameError={tried ? errors.officer : ""}
                  locationError={tried ? errors.location : ""}
                  onChange={(next) => {
                    setCheckout(next);
                    setResult(null);
                    setFailure("");
                  }}
                />
              )}
              <div className="qh-two">
                <div className="qh-field">
                  <label htmlFor="qh-name">
                    {info.nameLabel} <i>*</i>
                  </label>
                  <div
                    className={`qh-prefix ${tried && errors.name ? "bad" : ""}`}
                  >
                    <span>{info.prefix} -</span>
                    <select
                      id="qh-name"
                      value={sender?.id || ""}
                      disabled={noLocalIM}
                      onChange={(e) => {
                        setActor(e.target.value);
                        if (sending === "im" && !origin)
                          setOrigin(senders.find((p) => p.id === e.target.value)?.hub || "");
                        setFailure("");
                        setResult(null);
                      }}
                    >
                      <option value="">{noLocalIM ? "No eligible IM" : sending === "im" ? "Choose IM" : "Choose sender"}</option>
                      {senders.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} · {p.hub}
                        </option>
                      ))}
                    </select>
                  </div>
                  {noLocalIM ? (
                    <p className="err" role="status">
                      {role === "admin"
                        ? `No active IM assigned to ${city}. Check Manage people.`
                        : `Your IM account is not assigned to ${city}. Choose your city.`}
                    </p>
                  ) : tried && errors.name && <p className="err">{errors.name}</p>}
                </div>
                {!toIM && <div className="qh-field">
                  <label htmlFor="qh-city">
                    {info.cityLabel} <i>*</i>
                  </label>
                  <select
                    id="qh-city"
                    value={hub}
                    disabled={sending !== "im"}
                    onChange={(e) => changeOrigin(e.target.value)}
                  >
                    <option value="">Choose hub</option>
                    {hubs.map((h) => (
                      <option key={h.id} value={h.id}>
                        {h.name} · {h.city}
                      </option>
                    ))}
                  </select>
                  {tried && errors.city && <p className="err">{errors.city}</p>}
                </div>}

              <div className="qh-field" style={toIM ? undefined : { gridColumn: "1 / -1" }}>
                <label htmlFor="receiver">
                  Send to {info.to} · Bangalore *
                </label>
                <select
                  id="receiver"
                  value={recipient}
                  required
                  onChange={(e) => setRecipient(e.target.value)}
                >
                  <option value="">Choose recipient</option>
                  {receivers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} · {p.hub}
                    </option>
                  ))}
                </select>
              </div>
              </div>
              {toIM && !city && <p className="err">A Bangalore hub is required for the IM handoff.</p>}
              {sending === "qc" && (
                <p>
                  Record {cycle === "qc-im" ? "Pass" : "Fail"} in Rig checks
                  before sending.
                </p>
              )}
              {!senders.length && !noLocalIM && (
                <p className="err">
                  An active {info.from} staff link is required. Contact an
                  admin.
                </p>
              )}
              {cycle === "qc-hw" && (
                <div className="qh-field">
                  <label htmlFor="qh-reason">
                    Failure reason <i>*</i>
                  </label>
                  <select
                    id="qh-reason"
                    value={reason}
                    {...invalid(errors.reason)}
                    onChange={(e) => setReason(e.target.value)}
                  >
                    <option value="">Choose a reason</option>
                    {REASONS.map((r) => (
                      <option key={r}>{r}</option>
                    ))}
                  </select>
                  {tried && errors.reason && (
                    <p className="err">{errors.reason}</p>
                  )}
                </div>
              )}
              <div className="qh-two remarks">
                <div className="qh-field">
                  <label htmlFor="qh-remark">
                    {cycle === "qc-hw" ? (
                      reason === "Other" ? (
                        <>
                          Describe the fault <i>*</i>
                        </>
                      ) : (
                        "Fault details (optional)"
                      )
                    ) : cycle === "hw-qc" ? (
                      "Repair done (optional)"
                    ) : (
                      "Remarks (optional)"
                    )}
                  </label>
                  <input
                    id="qh-remark"
                    value={remark}
                    maxLength={80}
                    autoComplete="off"
                    placeholder={
                      cycle === "hw-qc"
                        ? "Part replaced or repaired"
                        : "Item note"
                    }
                    {...invalid(errors.remark)}
                    onChange={(e) => setRemark(e.target.value)}
                  />
                  {tried && errors.remark && (
                    <p className="err">{errors.remark}</p>
                  )}
                </div>
                <div className="qh-field">
                  <span className="qh-lab">Copies per IC</span>
                  <NumberBox
                    label="Qty"
                    unit=""
                    min={1}
                    max={10}
                    value={copies}
                    onChange={(n) => setCopies(Math.round(n))}
                  />
                </div>
              </div>
            </form>)}
            <Options readOnly={readOnly}>
            <aside aria-label="Label setup and preview">
              <div className="qh-seg dark qh-paper-mode" role="group" aria-label="Printer setup">
                <button type="button" aria-pressed={thermal} onClick={() => setThermal(true)}>
                  Thermal roll
                </button>
                <button type="button" aria-pressed={!thermal} onClick={() => { calibration.setDraft(null); setThermal(false); }}>
                  Custom settings
                </button>
              </div>
              {thermal ? (
                <ThermalSettings {...calibration} />
              ) : <>
              <div className="qh-setup">
                <div className="qh-setup-head">
                  <label htmlFor="qh-size">Sticker size and gap</label>
                  <select
                    id="qh-size"
                    value={sizeKey ? sizeKey.join("x") : "custom"}
                    onChange={(e) => {
                      if (e.target.value === "custom") return;
                      const [a, b] = e.target.value.split("x").map(Number);
                      patch(tall ? { w: b, h: a } : { w: a, h: b });
                    }}
                  >
                    {SIZES.map(([a, b], i) => (
                      <option key={a + "x" + b} value={`${a}x${b}`}>
                        {a} × {b} mm{i === 0 ? " (default)" : ""}
                      </option>
                    ))}
                    {!sizeKey && <option value="custom">Custom size</option>}
                  </select>
                </div>
                <div
                  className="qh-seg dark"
                  role="group"
                  aria-label="Orientation"
                >
                  <button
                    type="button"
                    aria-pressed={!tall}
                    onClick={() => tall && patch({ w: setup.h, h: setup.w })}
                  >
                    <i className="land" />
                    Landscape
                  </button>
                  <button
                    type="button"
                    aria-pressed={tall}
                    onClick={() =>
                      setup.w > setup.h && patch({ w: setup.h, h: setup.w })
                    }
                  >
                    <i className="port" />
                    Portrait
                  </button>
                </div>
                <div className="qh-dims">
                  <NumberBox
                    label="W"
                    value={setup.w}
                    min={20}
                    max={100}
                    onChange={(w) => patch({ w })}
                  />
                  <button
                    type="button"
                    className="qh-icon border"
                    aria-label="Swap width and height"
                    title="Swap width and height"
                    onClick={() => patch({ w: setup.h, h: setup.w })}
                  >
                    <ArrowLeftRight size={15} />
                  </button>
                  <NumberBox
                    label="H"
                    value={setup.h}
                    min={20}
                    max={100}
                    onChange={(h) => patch({ h })}
                  />
                </div>
                <div className="qh-dims second">
                  <NumberBox
                    label="Gap"
                    value={setup.gap}
                    min={0}
                    max={10}
                    disabled={lockGap}
                    onChange={(gap) => patch({ gap })}
                  />
                  <NumberBox
                    label="Left"
                    value={setup.left}
                    min={-5}
                    max={5}
                    onChange={(left) => patch({ left })}
                  />
                  <button
                    type="button"
                    className="qh-btn"
                    disabled={setup.left === 0}
                    onClick={() => patch({ left: 0 })}
                  >
                    Centre
                  </button>
                </div>
                <div className="qh-lock">
                  <label>
                    <input
                      type="checkbox"
                      checked={lockGap}
                      onChange={(e) => setLockGap(e.target.checked)}
                    />
                    Lock gap feed
                  </label>
                  <span>Pitch {pitch} mm</span>
                </div>
                <div className="qh-three">
                  <label>
                    Print rotation
                    <select
                      value={setup.feed}
                      onChange={(e) => patch({ feed: e.target.value })}
                    >
                      <option value="0">0°</option>
                      <option value="90">90°</option>
                      <option value="180">180°</option>
                      <option value="270">270°</option>
                    </select>
                  </label>
                  <label>
                    Roll type
                    <select
                      value={setup.roll}
                      onChange={(e) => patch({ roll: e.target.value as Roll })}
                    >
                      <option value="gap">Die-cut gap</option>
                      <option value="continuous">Continuous</option>
                      <option value="mark">Black mark</option>
                    </select>
                  </label>
                  <label>
                    Text size
                    <select
                      value={setup.text}
                      onChange={(e) => patch({ text: e.target.value })}
                    >
                      <option value="auto">Auto</option>
                      <option value="0.85">Small</option>
                      <option value="1.1">Large</option>
                    </select>
                  </label>
                </div>
              </div>

              <div
                className="qh-seg dark"
                role="group"
                aria-label="Label colour"
              >
                <button
                  type="button"
                  aria-pressed={!setup.mono}
                  onClick={() => patch({ mono: false })}
                >
                  <span className="qh-dots" aria-hidden>
                    <i />
                    <i />
                    <i />
                    <i />
                  </span>
                  Colour
                </button>
                <button
                  type="button"
                  aria-pressed={setup.mono}
                  onClick={() => patch({ mono: true })}
                >
                  Monochrome (B&W)
                </button>
              </div>
              </>}

              <div className="qh-live-head">
                <div>
                  <b>
                    Live {thermal ? paper : `${setup.w} × ${setup.h} mm`} handoff label
                  </b>
                  <span>
                    {thermal ? `${setup.feed === "0" ? (tall ? "Vertical" : "Horizontal") + " label" : setup.feed + "° print rotation"} · Roll feeds vertically` :
                      `${setup.feed}° print rotation · ${setup.roll === "gap"
                      ? "die-cut roll"
                      : setup.roll === "mark"
                        ? "black mark roll"
                        : "continuous roll"}`}
                  </span>
                </div>
                {ready.length > 1 && (
                  <div className="qh-pager">
                    <button
                      type="button"
                      className="qh-icon"
                      aria-label="Previous label"
                      disabled={current === 0}
                      onClick={() => setPage(current - 1)}
                    >
                      <ChevronLeft size={16} />
                    </button>
                    <span>
                      {current + 1} of {ready.length}
                    </span>
                    <button
                      type="button"
                      className="qh-icon"
                      aria-label="Next label"
                      disabled={current === ready.length - 1}
                      onClick={() => setPage(current + 1)}
                    >
                      <ChevronRight size={16} />
                    </button>
                  </div>
                )}
              </div>
              <div className={`qh-stage${thermal ? " qh-thermal-stage" : ""}`}>
                <Sticker
                  item={previewItem}
                  setup={setup}
                  thermal={thermal}
                  maxH={tall ? 290 : 210}
                />
              </div>

              <div className="qh-print-tools">
                <FeedButton setup={setup} />
                {thermal && <button type="button" className="qh-btn qh-test-roll" onClick={() => testRoll(3)}>
                  Test 3 stickers
                </button>}
                <button
                  type="button"
                  className="qh-btn"
                  onClick={() => testRoll(1)}
                >
                  <Printer size={16} />
                  Test print · {thermal ? "1 label" : "2 labels"}
                </button>
              </div>
              {thermal ? (
                <p className="qh-fine">Set the printer to <strong>{feedWidth} mm wide × {pageHeight} mm high</strong> with gap sensing. Print at 100% without extra rotation.</p>
              ) : <p className="qh-fine"><strong>Printer paper: {paper}.</strong> {gapHint} Print at 100% with one page per sheet.</p>}
              <p className="qh-fine">Feed and test print do not change inventory.</p>
              {!readOnly && <>
              <button
                className="qh-primary qh-print-only"
                disabled={lookingUp || busy}
                type="button"
                onClick={printOnly}
              >
                <Printer size={17} />
                {lookingUp ? "Checking IC numbers…" : "Print labels only"}
              </button>
              <p className="qh-fine">
                Uses each rig’s latest QC result, including QC passed and RTD.
                No handoff or receipt needed.
              </p>
              {failure && (
                <p className="err" role="alert">
                  {failure}
                </p>
              )}
              <button
                disabled={busy || lookingUp || readOnly || noLocalIM}
                type="submit"
                form="qh-form"
                className="qh-primary"
              >
                <Printer size={17} />
                {busy ? "Saving…" : info.verb} & prepare{" "}
                {total > 0 ? plural(total, "label") : "label"}
              </button>
              <div aria-live="polite">
                {result ? (
                  <div className="qh-result">
                    <Check size={17} />
                    <div>
                      <b>
                        {result.length === 1
                          ? `IC-${result[0].ic}`
                          : plural(result.length, "rig")}{" "}
                        marked {CYCLE[result[0].cycle].badge}
                      </b>
                      <span>
                        {plural(result.length * result[0].copies, "label")}{" "}
                        ready. Handoff saved; recipient must receive separately.
                      </span>
                      <div>
                        <button
                          type="button"
                          className="qh-link"
                          onClick={() =>
                            setLabels({
                              title: "Generated labels",
                              items: result,
                              reprint: false,
                            })
                          }
                        >
                          View labels
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <p className="qh-fine">
                    Saves the handoff before printing. Reprints do not move stock.
                  </p>
                )}
              </div>
              </>}
            </aside>
            </Options>
          </div>
        </section>

        {!readOnly && tracker}
        <section id="label-history" className="qh-panel" aria-label="Label history">
          <p>
            Label history · Latest 5,000 handoffs ·{" "}
            <a href="/qc/labels">Refresh</a>
          </p>
          <div className="qh-hist-head">
            <div className="qh-tabs" role="group" aria-label="Filter by status">
              {[{ id: "all" as const, tab: "All labels" }, ...CYCLES].map(
                (c) => (
                  <button
                    key={c.id}
                    type="button"
                    aria-pressed={tab === c.id}
                    onClick={() => {
                      setTab(c.id);
                      setLimit(10);
                      setPicked(new Set());
                    }}
                  >
                    {c.tab}
                    <span>
                      {c.id === "all"
                        ? rows.length
                        : rows.filter((r) => r.cycle === c.id).length}
                    </span>
                  </button>
                ),
              )}
            </div>
            <label className="qh-search">
              <Search size={16} />
              <input
                type="search"
                aria-label="Search labels"
                placeholder="Search IC, name, city or reason"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setLimit(10);
                  setPicked(new Set());
                }}
              />
            </label>
          </div>

          {selected.length > 0 && (
            <div className="qh-selected">
              <b>{selected.length} selected</b>
              {groupNext.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  className={`qh-btn act ${n.id}`}
                  onClick={() => startNext(selected, n.id)}
                >
                  {n.quick}
                </button>
              ))}
              <button
                type="button"
                className="qh-btn"
                onClick={() =>
                  setLabels({
                    title: "Reprint preview",
                    items: selected,
                    reprint: true,
                  })
                }
              >
                <Printer size={14} />
                Reprint
              </button>
              <button
                type="button"
                className="qh-link"
                onClick={() => setPicked(new Set())}
              >
                Clear
              </button>
            </div>
          )}

          {visible.length === 0 ? (
            <div className="qh-empty">
              <Search size={22} />
              <b>{q ? "No matching labels" : "No labels with this status"}</b>
              <button
                type="button"
                className="qh-btn"
                onClick={() => {
                  setQuery("");
                  setTab("all");
                }}
              >
                Show all labels
              </button>
            </div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>
                    <input
                      type="checkbox"
                      aria-label="Select all shown"
                      checked={allPicked}
                      onChange={(e) =>
                        toggle(
                          visible.map((r) => r.id),
                          e.target.checked,
                        )
                      }
                    />
                  </th>
                  <th>IC number</th>
                  <th>Name on label</th>
                  <th>Location</th>
                  <th>Status</th>
                  <th>Reason / remarks</th>
                  <th>Saved on (IST)</th>
                  <th>{readOnly ? "Reprint / validity" : "Next step / reprint / validity"}</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((r) => (
                  <tr
                    key={r.id}
                    className={result?.some((x) => x.id === r.id) ? "new" : ""}
                  >
                    <td className="c-pick">
                      <input
                        type="checkbox"
                        aria-label={`Select IC-${r.ic}, ${CYCLE[r.cycle].badge}`}
                        checked={picked.has(r.id)}
                        onChange={(e) => toggle([r.id], e.target.checked)}
                      />
                    </td>
                    <td className="c-ic">
                      <button
                        type="button"
                        className="qh-ic"
                        title="View rig history"
                        onClick={() => setTrace(r.ic)}
                      >
                        IC-{r.ic}
                        <History size={13} />
                      </button>
                    </td>
                    <td className="c-name">
                      {labelName(r)}
                    </td>
                    <td className="c-city">{r.city}</td>
                    <td className="c-badge">
                      <Badge cycle={r.cycle} />
                    </td>
                    <td className="c-remark">
                      {r.remark || <span className="qh-none">None</span>}
                    </td>
                    <td className="c-time">{ist(r.at)}</td>
                    <td className="c-act">
                      <div>
                        {isLatest(r) ? (
                          nextFor(r.cycle).map((n) => (
                            <button
                              key={n.id}
                              type="button"
                              className={`qh-btn act ${n.id}`}
                              onClick={() => startNext([r], n.id)}
                            >
                              {n.quick}
                            </button>
                          ))
                        ) : (
                          <span className="qh-moved">
                            Now {CYCLE[latest.get(r.ic)!.cycle].badge}
                          </span>
                        )}
                        <button
                          type="button"
                          className="qh-btn qh-reprint"
                          onClick={() =>
                            setLabels({
                              title: "Reprint preview",
                              items: [r],
                              reprint: true,
                            })
                          }
                        >
                          <Printer size={14} />
                          Reprint
                        </button>
                        <LabelValidity
                          id={r.id}
                          ic={r.ic}
                          value={validity(r)}
                          editable={!readOnly && canReviewLabel(role, r.cycle)}
                          onSaved={value => setReviews(prev =>
                            new Map(prev).set(r.id, { value, stamp })
                          )}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {filtered.length > 0 && (
            <div className="qh-more">
              <span>
                Showing {visible.length} of {filtered.length}
              </span>
              {filtered.length > limit && (
                <button
                  type="button"
                  className="qh-btn"
                  onClick={() => setLimit(limit + 20)}
                >
                  Show more
                </button>
              )}
            </div>
          )}
        </section>
      </main>

      {trace && (
        <Modal
          title={`IC-${trace} history`}
          note={`${plural(traceRows.length, "handoff")}, newest first. Times are IST.`}
          onClose={() => setTrace(null)}
        >
          <ol className="qh-trace">
            {traceRows.map((r, i) => (
              <li key={r.id} className={r.cycle}>
                <div>
                  <Badge cycle={r.cycle} />
                  <b>
                    {CYCLE[r.cycle].from} → {CYCLE[r.cycle].to}
                  </b>
                  {i === 0 && <em>Latest label</em>}
                </div>
                <p>
                  {r.officer ? `${r.sender} → ${r.recipient}` : `${labelName(r)}, ${r.city} → ${r.recipient}`}
                </p>
                {r.officer && <p>{r.officer} · {r.city}</p>}
                {r.remark && <p>{r.remark}</p>}
                <small>Sent {ist(r.at)}</small>
                {validity(r) !== null && (
                  <small>Label: {validity(r) ? "Valid" : "Invalid"}</small>
                )}
                {r.end !== null ? (
                  <p className="qh-received">Received by {r.receivedBy || "Unknown"} · {ist(r.end)} · {elapsed(r.end - r.at)}</p>
                ) : r.rank === 1 ? (
                  <p className="qh-review">Check history · Receipt could not be verified.</p>
                ) : (
                  <p className={r.rank === 0 ? "qh-overdue" : ""}>Awaiting receipt · {elapsed(snapshot - r.at)}</p>
                )}
              </li>
            ))}
          </ol>
          {!readOnly && traceRows[0] && (
            <footer>
              {nextFor(traceRows[0].cycle).map((n) => (
                <button
                  key={n.id}
                  type="button"
                  className={`qh-btn act ${n.id}`}
                  onClick={() => startNext([traceRows[0]], n.id)}
                >
                  {n.quick}
                </button>
              ))}
            </footer>
          )}
        </Modal>
      )}
      {labels && (
        <Modal
          title={labels.title}
          note={`${plural(labelTotal, "label")} · ${setup.mono ? "Monochrome" : "Colour"} · ${setup.gap} mm gap · One sticker per page`}
          onClose={() => setLabels(null)}
        >
          <div className={`qh-sheet${thermal ? " qh-roll-list" : ""}`}>
            {labels.items.map((x, index) => (
              <figure key={x.id}>
                <Sticker item={x} setup={setup} thermal={thermal} maxW={thermal ? 352 : 300} maxH={thermal ? 210 : 190} />
                <figcaption>
                  IC-{x.ic}
                  {x.currentRig && ` · ${x.currentRig.status}`}
                  {!labels.reprint && x.copies > 1
                    ? ` · ${x.copies} copies`
                    : ""}
                </figcaption>
                {thermal && labelTotal > 1 && <button type="button" className="qh-btn qh-single-label"
                  disabled={printing} onClick={() => outputLabels(false, index)}>
                  <Printer size={15} /> Print this sticker only
                </button>}
                {thermal && (
                  <button type="button" className="qh-btn qh-save-label" disabled={printing}
                    aria-label={`Save IC-${x.ic} as a ${paper} PNG`}
                    onClick={async () => {
                      setPrinting(true);
                      try {
                        await saveThermalImage(index, labels.items.length, x.ic, setup);
                      } catch {
                        window.alert("Could not save this label image. Check your connection and try again.");
                      } finally {
                        setPrinting(false);
                      }
                    }}>
                    Save label image (PNG)
                  </button>
                )}
              </figure>
            ))}
          </div>
          <div className="qh-printer-guide">
            <strong>Printer paper: {paper}</strong>
            {thermal ? <>
              <p>In printer preferences, choose label mode: {feedWidth} mm across × {pageHeight} mm along the roll, {setup.gap} mm gap. Do not include the gap in the height.</p>
              <p>Print at 100%, 1 page per sheet, 1 copy. Set margins to None. Turn off rotation, headers and footers.</p>
              {labelTotal > 1 && <p>Prints down the roll, one sticker per page. Turn off multiple pages per sheet in the printer settings.</p>}
              <p><strong>Does each sticker print lower than the last?</strong> Select Gap or Die-cut instead of Continuous and calibrate the printer’s gap sensor. Press the printer’s Feed button twice. Each press should advance exactly one sticker and stop at the same edge.</p>
            </> : <>
              <p>{gapHint}</p>
              <p>Choose Actual size (100%), 1 page per sheet and 1 copy. Turn off Fit to page and auto-rotation.</p>
            </>}
          </div>
          <footer className="qh-print-footer">
            <FeedButton setup={setup} disabled={printing} />
            <button type="button" className="qh-btn" disabled={printing} onClick={() => outputLabels(true)}>
              Download PDF
            </button>
            <button
              type="button"
              className="qh-primary"
              disabled={printing}
              onClick={() => outputLabels(false)}
            >
              <Printer size={16} />
              {printing ? "Preparing…" : `Print ${plural(labelTotal, "label")}`}
            </button>
          </footer>
          <p className="qh-fine">If the print dialog doesn’t open, download the PDF and print it at actual size. Feed prints one blank sticker.</p>
        </Modal>
      )}
      <div className="qh-toast-wrap" role="status">
        {toast && <div className="qh-toast">{toast}</div>}
      </div>
    </div>
  );
}
