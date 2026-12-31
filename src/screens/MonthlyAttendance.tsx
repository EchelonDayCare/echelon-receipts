// Monthly child attendance grid — matches Luxmi's paper sign-in sheet
// (name × day-of-month, single-character marks). No in/out time on purpose;
// the paper doesn't capture it either. See /reports/attendance for the
// analytics view (centre-wide + per-child).
import { useEffect, useMemo, useState } from "react";
import { useHelpContext } from "../hooks/useHelpContext";
import { useSearchParams } from "react-router-dom";
import { open } from "@tauri-apps/plugin-dialog";
import { readFile } from "@tauri-apps/plugin-fs";
import { invoke } from "@tauri-apps/api/core";
import { getSettings, listYears, listStudents } from "../lib/db";
import { matchStudentByName } from "../lib/attendance";
import {
  monthGrid, attendanceSchoolYear, hasDuplicateAttendanceNames, setMark, calendarForMonth, seedWeekends, seedBcHolidays,
  daysOpenInMonth, MARK_LABEL, MARK_COLOR, clearMonthMarks, countMarksInMonth,
  type MonthMark, type MonthCell, type CalendarDay,
} from "../lib/monthAttendance";
import { extractMonthAttendance, extractKidAttendanceLocal, fileToMime } from "../lib/ai";
import { h, sanitizeImageDataUrl } from "../lib/html";
import { DEFAULT_LOGO_DATA_URL } from "../lib/defaults";
import { showConfirm, showPrompt } from "../lib/dialogs";
import { inactiveLabel } from "../lib/inactiveLabel";
import { isBcHolidaysEnabled, getDisabledBcHolidayIds } from "../lib/centreCalendar";
import { bcStatHolidays } from "../lib/bcHolidays";
import { printHtmlDocument } from "../lib/print";
import { OcrProgressBanner, MONTH_OCR_STAGES } from "../components/OcrProgressBanner";
import { logAttendanceAiEvent } from "../lib/attendanceAiAudit";

const MARK_CYCLE: (MonthMark | null)[] = ["P", "A", null];
const MONTH_NAMES = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

function todayYm() {
  const d = new Date();
  return { year: d.getFullYear(), month: d.getMonth() + 1 };
}

function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

function isoDay(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function nextMark(current: MonthMark | undefined | null): MonthMark | null {
  const idx = MARK_CYCLE.indexOf((current ?? null) as any);
  const next = MARK_CYCLE[(idx + 1) % MARK_CYCLE.length];
  return next;
}

export default function MonthlyAttendance() {
  const [searchParams] = useSearchParams();
  const start = (() => {
    const qy = Number(searchParams.get("year"));
    const qm = Number(searchParams.get("month"));
    if (Number.isFinite(qy) && qy >= 2000 && Number.isFinite(qm) && qm >= 1 && qm <= 12) {
      return { year: qy, month: qm };
    }
    return todayYm();
  })();
  const [year, setYear] = useState(start.year);
  const [month, setMonthState] = useState(start.month);
  useHelpContext("Monthly Attendance", { year: String(year), month: String(month) });
  const [cells, setCells] = useState<MonthCell[]>([]);
  const [calendar, setCalendar] = useState<CalendarDay[]>([]);
  const [daycareName, setDaycareName] = useState("");
  const [daycareAddress, setDaycareAddress] = useState("");
  const [contactPhone, setContactPhone] = useState("");
  const [contactEmail, setContactEmail] = useState("");
  const [contactEmailAlt, setContactEmailAlt] = useState("");
  const [logoDataUrl, setLogoDataUrl] = useState<string>("");
  const [dataYears, setDataYears] = useState<number[]>([]);
  const [toast, setToast] = useState<{ msg: string; tone: "ok" | "err" } | null>(null);
  // v3.18.0: date the daily kid sign-in sheet will be dated for. Defaults
  // to today; user picks any date via the inline date input.
  const [signInDate, setSignInDate] = useState<string>(() => {
    const t = new Date();
    return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
  });

  // OCR state
  const [ocrBusy, setOcrBusy] = useState(false);
  // Post-import breadcrumb — small badge near month picker showing which
  // sheet just landed. Auto-clears when the user changes month/year.
  const [justImported, setJustImported] = useState<null | { month: string; ts: number; marks: number }>(null);
  const [ocrReview, setOcrReview] = useState<null | {
    month: string;
    daysOpen: number | null;
    rows: {
      inputName: string;
      matchedId: number | null;
      matchedName: string | null;
      marks: Record<string, MonthMark>;
      /** Days flagged as low-confidence by the consensus merger (models disagreed). */
      uncertainDays: Set<string>;
      skip: boolean;
    }[];
    unmatched: string[];
    /** Cells where the primary model saw blank but the secondary saw a mark. */
    missedByPrimary: { childName: string; day: string; secondaryMark: string }[];
    providers: { provider: string; ok: boolean; latency_ms: number; row_count: number; mark_count: number; error: string | null }[];
    /** v3.0.7: consensus action taken by the Rust layer. */
    consensusAction: string;
    /** v3.0.7: rotation applied by normalize_sheet (0/90/180/270). */
    rotationApplied: number;
  }>(null);

  async function refresh() {
    const [g, cal, s] = await Promise.all([
      monthGrid(year, month),
      calendarForMonth(year, month),
      getSettings(),
    ]);
    setCells(g);
    setCalendar(cal);
    setDaycareName(s.daycare_name || "");
    setDaycareAddress(s.daycare_address || "");
    setContactPhone(s.contact_phone || "");
    // Sign-in sheet header shows the SMTP sender email (what parents
    // actually reply to when we email them) AND the generic
    // contact_email side-by-side when both are set and distinct.
    // Both are lowercased on render — settings may hold uppercase
    // legacy values.
    setContactEmail(s.sender_email || s.contact_email || "");
    setContactEmailAlt(
      s.sender_email && s.contact_email && s.sender_email.trim().toLowerCase() !== s.contact_email.trim().toLowerCase()
        ? s.contact_email
        : "",
    );
    setLogoDataUrl(s.logo_data_url || "");
  }
  useEffect(() => { refresh();   }, [year, month]);
  useEffect(() => { listYears().then(setDataYears).catch(() => {}); }, []);

  // Seed weekend rows the first time a month is opened so the header
  // "days open" figure and the greyed-cell hinting Just Work.
  useEffect(() => {
    // Auto-clear the "just imported" breadcrumb when the user navigates
    // to a different month/year — it only makes sense on the sheet that
    // was just written to.
    setJustImported(null);
    (async () => {
      const added = await seedWeekends(year, month);
      const holidayAdded = (await isBcHolidaysEnabled()) ? await seedBcHolidays(year, month) : 0;
      if (added + holidayAdded > 0) setCalendar(await calendarForMonth(year, month));
    })();
     
  }, [year, month]);

  // Keyboard shortcuts for the OCR review modal:
  //   Enter → confirm import   Esc → cancel
  // Only bind while the modal is open so it doesn't collide with cell nav.
  useEffect(() => {
    if (!ocrReview) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      // Don't hijack typing in the roster-picker inputs inside the modal.
      const tag = t?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "Enter") { e.preventDefault(); void importOcr(); }
      else if (e.key === "Escape") { e.preventDefault(); setOcrReview(null); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ocrReview]);

  function show(msg: string, tone: "ok" | "err" = "ok") {
    setToast({ msg, tone });
    setTimeout(() => setToast(null), 2500);
  }

  const nDays = daysInMonth(year, month);
  const dayNums = useMemo(() => Array.from({ length: nDays }, (_, i) => i + 1), [nDays]);
  const closedByIso = useMemo(() => {
    const m = new Map<string, CalendarDay>();
    for (const c of calendar) if (!c.is_open) m.set(c.day, c);
    return m;
  }, [calendar]);
  const opensCount = useMemo(() => daysOpenInMonth(year, month, calendar), [year, month, calendar]);

  const yearOptions = useMemo(() => {
    const nowY = new Date().getFullYear();
    const s = new Set<number>([year, nowY, nowY - 1, nowY + 1]);
    for (const y of dataYears) { s.add(y); s.add(y + 1); }
    return [...s].sort((a, b) => a - b);
  }, [dataYears, year]);

  async function onCellClick(studentId: number, day: number, current: MonthMark | undefined) {
    const iso = isoDay(year, month, day);
    // Client-side pre-check — avoid a round-trip when we already know the
    // day is closed. Mirrors the server-side guard in setMark().
    if (closedByIso.has(iso)) {
      show("Centre closed on this day — open it in the Centre Calendar first.", "err");
      return;
    }
    const next = nextMark(current);
    const res = await setMark(studentId, iso, next);
    // Only apply the optimistic UI update when the write actually persisted.
    // The closed-day guard is defence-in-depth and can trip even after the
    // client-side pre-check (race with a Calendar toggle in another tab).
    if (!res.saved) {
      show(res.reason === "closed"
        ? "Centre closed on this day — open it in the Centre Calendar first."
        : "Mark not saved.", "err");
      return;
    }
    setCells((prev) => prev.map((c) => {
      if (c.student_id !== studentId) return c;
      const marks = { ...c.marks };
      if (next === null) delete marks[String(day)];
      else marks[String(day)] = next;
      return { ...c, marks };
    }));
  }

  // ─── OCR flow ─────────────────────────────────────────────────────────
  async function runExtractOnPath(path: string) {
    setOcrBusy(true);
    const scanStartedAt = Date.now();
    try {
      const originalMime = fileToMime(path);
      // QR pre-check: if the printed sheet embeds a v2 QR with year+month,
      // lock extraction to THAT month regardless of the UI period picker.
      // Prevents "wrong month selected in UI, right month printed on paper"
      // → wrong-month imports. Staff Hours has done this since v2.6.0;
      // student attendance now matches.
      //
      // v3.0.7: normalize_sheet also returns rotation_applied + oriented_path
      // when the QR only decoded after a rotation. We MUST feed the oriented
      // pixels to OCR (root cause of Jul 2026 primary-underread incident).
      let qrYear: number | null = null;
      let qrMonth: number | null = null;
      let qrNote: string | null = null;
      let rotationApplied = 0;
      let orientedPath: string | null = null;
      try {
        const norm = await invoke<{
          qr: { year: number | null; month: number | null; sheet_id: string | null; student_ids: number[] | null };
          note: string;
          rotation_applied?: number;
          oriented_path?: string | null;
        }>("normalize_sheet", { args: { image_path: path } });
        if (norm.qr.year && norm.qr.month) {
          qrYear = norm.qr.year;
          qrMonth = norm.qr.month;
          if (qrYear !== year || qrMonth !== month) {
            qrNote = `QR on the scanned sheet says ${qrYear}-${String(qrMonth).padStart(2, "0")}; UI has ${year}-${String(month).padStart(2, "0")}. Reading as printed.`;
          }
        }
        rotationApplied = norm.rotation_applied ?? 0;
        if (rotationApplied !== 0 && norm.oriented_path) {
          orientedPath = norm.oriented_path;
          console.info(`[month-ocr] using oriented image (rotated ${rotationApplied}°): ${orientedPath}`);
        }
      } catch { /* non-fatal — fall through with UI-selected month */ }
      // v3.0.7: read the ORIENTED image bytes when available, else original.
      const readPath = orientedPath ?? path;
      const bytes = await readFile(readPath);
      // Oriented image is always JPEG (written by persist_oriented_jpeg);
      // for the original path fall back to the sniffed mime.
      const mime = orientedPath ? "image/jpeg" : originalMime;
      const effYear = qrYear ?? year;
      const effMonth = qrMonth ?? month;
      const targetMonth = `${effYear}-${String(effMonth).padStart(2, "0")}`;
      const targetCells = effYear === year && effMonth === month
        ? cells
        : await monthGrid(effYear, effMonth);
      if (hasDuplicateAttendanceNames(targetCells)) {
        show("This month has duplicate student names across roster records. Enter attendance manually to avoid importing marks to the wrong record.", "err");
        return;
      }
      if (effYear !== year || effMonth !== month) {
        setCells(targetCells);
        setYear(effYear);
        setMonthState(effMonth);
      }
      const knownNames = targetCells.map((c) => c.student_name);
      // Recompute STAT holidays inline instead of trusting the component
      // state `statSet` — that state is populated by a `useEffect([year])`
      // and could still be empty on the first render (M4 race). Building
      // it here from the same primitives makes the OCR corroboration hints
      // deterministic regardless of render timing. Compute against the
      // effective year (which may differ from UI year when QR overrode).
      const liveStatSet = new Set<string>();
      try {
        if (await isBcHolidaysEnabled()) {
          const disabled = new Set(await getDisabledBcHolidayIds());
          for (const h of bcStatHolidays(effYear)) if (!disabled.has(h.id)) liveStatSet.add(h.iso);
        }
      } catch { /* non-fatal — degrade to no stat hints */ }
      // Corroboration hints for the OCR prompt: pass the calendar so the
      // model knows which columns should be empty (weekend/STAT/closed)
      // and can detect its own column drift when ink appears there.
      // Iterate 1..N for the EFFECTIVE month, not the UI-selected month,
      // so hints stay aligned with `targetMonth` when QR forced a shift.
      const weekendDays: number[] = [];
      const statDaysArr: number[] = [];
      const closedDaysArr: number[] = [];
      const effDaysInMonth = daysInMonth(effYear, effMonth);
      // When QR overrides the UI-selected month, `closedByIso` still
      // reflects the UI's month. Rebuild the closed-day set for the QR's
      // effective month so custom-closed hints don't silently vanish (or
      // worse, get grafted onto the wrong month).
      const effClosedByIso = (effYear === year && effMonth === month)
        ? closedByIso
        : await (async () => {
            const cal = await calendarForMonth(effYear, effMonth).catch(() => [] as typeof calendar);
            const m = new Map<string, CalendarDay>();
            for (const c of cal) if (!c.is_open) m.set(c.day, c);
            return m;
          })();
      for (let d = 1; d <= effDaysInMonth; d++) {
        const iso = isoDay(effYear, effMonth, d);
        const dow = new Date(effYear, effMonth - 1, d).getDay();
        if (dow === 0 || dow === 6) weekendDays.push(d);
        if (liveStatSet.has(iso)) statDaysArr.push(d);
        // Only truly custom-closed non-weekend/non-stat days are "closed"
        // hints. Skip weekend/stat to avoid double-counting.
        if (effClosedByIso.has(iso) && !(dow === 0 || dow === 6) && !liveStatSet.has(iso)) {
          closedDaysArr.push(d);
        }
      }
      // v3.2.4: three-way engine selector — "llm" (Azure only), "local"
      // (Rust deterministic only, hard fail if it can't lock on), "both"
      // (local first, LLM fallback). Legacy `fast_local_ocr_enabled === "1"`
      // maps to "both" so existing installs don't regress.
      const settingsNow = await getSettings().catch(() => ({} as Record<string, string>));
      const engine: "llm" | "local" | "both" = (() => {
        const raw = settingsNow.attendance_ocr_engine;
        if (raw === "llm" || raw === "local" || raw === "both") return raw;
        return settingsNow.fast_local_ocr_enabled === "1" ? "both" : "llm";
      })();
      const llmCall = () => extractMonthAttendance({
        imageBytes: bytes as Uint8Array,
        mimeType: mime,
        targetMonth,
        knownStudentNames: knownNames,
        weekendDays,
        statDays: statDaysArr,
        closedDays: closedDaysArr,
      });
      const localCall = () => extractKidAttendanceLocal({
        imagePath: readPath,
        targetMonth,
        weekendDays,
        statDays: statDaysArr,
        closedDays: closedDaysArr,
        roster: targetCells.map((c) => ({ student_id: c.student_id, student_name: c.student_name })),
      });
      let res: Awaited<ReturnType<typeof extractMonthAttendance>>;
      let engineUsed: "llm" | "local" = "llm";
      if (engine === "local") {
        console.info("[month-ocr] engine=local (no fallback)");
        res = await localCall();
        engineUsed = "local";
      } else if (engine === "both") {
        try {
          console.info("[month-ocr] engine=both, trying local first");
          res = await localCall();
          engineUsed = "local";
        } catch (localErr) {
          console.warn("[month-ocr] local OCR failed, falling back to Azure vision:", localErr);
          show(`Fast local OCR couldn't lock onto the sheet (${String(localErr).slice(0, 60)}…). Falling back to Azure vision.`);
          res = await llmCall();
          engineUsed = "llm";
        }
      } else {
        console.info("[month-ocr] engine=llm");
        res = await llmCall();
        engineUsed = "llm";
      }
      console.info(`[month-ocr] engine used: ${engineUsed}`);
      const roster = targetCells.map((c) => ({ id: c.student_id, name: c.student_name }));
      // Bucket uncertain cells by child name for quick lookup while building review rows.
      const uncertainByChild = new Map<string, Set<string>>();
      const missedByPrimary: { childName: string; day: string; secondaryMark: string }[] = [];
      for (const u of res.uncertain_cells ?? []) {
        // "primary blank + secondary marked" — surface separately so user can add manually.
        if (u.picked === "-" && u.votes[1] && u.votes[1] !== "-") {
          missedByPrimary.push({ childName: u.child_name, day: u.day, secondaryMark: u.votes[1] });
          continue;
        }
        // Anything else = disagreement or primary-only — flag the day on that child row.
        let s = uncertainByChild.get(u.child_name);
        if (!s) { s = new Set<string>(); uncertainByChild.set(u.child_name, s); }
        s.add(u.day);
      }
      const review = res.rows.map((r) => {
        const match = matchStudentByName(r.child_name, roster);
        return {
          inputName: r.child_name,
          matchedId: match?.id ?? null,
          matchedName: match?.name ?? null,
          marks: r.marks as Record<string, MonthMark>,
          uncertainDays: uncertainByChild.get(r.child_name) ?? new Set<string>(),
          skip: !match,
        };
      });
      const unmatched = review.filter((r) => !r.matchedId).map((r) => r.inputName);
      const importedRowCount = review.filter((r) => !r.skip).length;
      const importedMarkCount = review.reduce(
        (acc, r) => acc + (r.skip ? 0 : Object.keys(r.marks).length),
        0,
      );
      const consensusAction = res.consensus_action ?? "primary";
      // v3.0.8: when the consensus action is anything but a clean primary
      // read (secondary_promoted, *_only, *_dense), pre-uncheck the Import
      // toggle so the user must actively confirm each row. Prevents
      // one-click acceptance of a hallucinated 200-mark import.
      const requiresConfirmation = consensusAction !== "primary";
      // Also flag any single row with an unrealistic mark count (>22)
      // as needing manual review, even in a clean-primary scan.
      const denseRowThreshold = 22;
      const review2 = review.map((r) => {
        const markCount = Object.keys(r.marks).length;
        const isDense = markCount > denseRowThreshold;
        return {
          ...r,
          skip: r.skip || requiresConfirmation || isDense,
        };
      });
      setOcrReview({
        month: res.month || targetMonth,
        daysOpen: res.days_centre_open,
        rows: review2,
        unmatched,
        missedByPrimary,
        providers: res.providers ?? [],
        consensusAction,
        rotationApplied,
      });
      const uncertainCount = (res.uncertain_cells ?? []).length;
      const prefix = qrNote ? `${qrNote} ` : "";
      show(
        prefix +
        `OCR read ${review.length} rows${unmatched.length ? `; ${unmatched.length} unmatched` : ""}` +
        (uncertainCount ? `; ${uncertainCount} cells flagged for review` : ""),
      );
      // v3.0.7: audit log — fire-and-forget, never blocks the UI.
      const filename = path.split(/[\\/]/).pop() ?? null;
      const primaryMeta = (res.providers ?? [])[0];
      const secondaryMeta = (res.providers ?? [])[1];
      void logAttendanceAiEvent({
        imageFilename: filename,
        targetMonth,
        rosterSize: knownNames.length,
        rotationApplied,
        qrYear,
        qrMonth,
        primaryModel: primaryMeta?.provider ?? null,
        primaryOk: primaryMeta?.ok ?? null,
        primaryRowCount: primaryMeta?.row_count ?? null,
        primaryMarkCount: primaryMeta?.mark_count ?? null,
        primaryLatencyMs: primaryMeta?.latency_ms ?? null,
        primaryError: primaryMeta?.error ?? null,
        secondaryModel: secondaryMeta?.provider ?? null,
        secondaryOk: secondaryMeta?.ok ?? null,
        secondaryRowCount: secondaryMeta?.row_count ?? null,
        secondaryMarkCount: secondaryMeta?.mark_count ?? null,
        secondaryLatencyMs: secondaryMeta?.latency_ms ?? null,
        secondaryError: secondaryMeta?.error ?? null,
        consensusAction,
        importedRowCount,
        importedMarkCount,
        uncertainCount,
      });
      // scanStartedAt is captured for future end-to-end latency reporting.
      void scanStartedAt;
    } catch (e: any) {
      show(String(e?.message || e), "err");
    } finally {
      setOcrBusy(false);
    }
  }

  async function pickAndExtract() {
    const picked = await open({
      multiple: false,
      filters: [{ name: "Attendance sheet", extensions: ["jpg","jpeg","png","webp","heic"] }],
    });
    const path = typeof picked === "string" ? picked : null;
    if (!path) return;
    await runExtractOnPath(path);
  }

  // AirDrop / save-from-iPad workflow: pick up images dropped into ~/Downloads
  // within the last 10 minutes. Mirrors Staff Hours "Import from Downloads".
  async function importLatestFromDownloads() {
    if (ocrBusy) return;
    if (cells.length === 0) {
      show(`Add at least one student to the ${attendanceSchoolYear(year, month)} school-year roster before uploading.`, "err");
      return;
    }
    try {
      const items = await invoke<Array<{ path: string; name: string; modified_secs_ago: number; size: number }>>(
        "inbox_list_recent",
        { withinMinutes: 10, limit: 5 },
      );
      if (!items.length) {
        show("No image files found in Downloads from the last 10 minutes. AirDrop from iPad and try again.", "err");
        return;
      }
      const fmtMin = (secs: number) => Math.max(1, Math.round(secs / 60));
      const fmtMb = (b: number) => (b / (1024 * 1024)).toFixed(1);
      let picked = items[0];
      if (items.length === 1) {
        const ok = await showConfirm(
          `Import "${picked.name}" (${fmtMin(picked.modified_secs_ago)} min ago, ${fmtMb(picked.size)} MB) for OCR?`,
        );
        if (!ok) return;
      } else {
        const list = items
          .map((it, i) => `${i + 1}. ${it.name}  (${fmtMin(it.modified_secs_ago)} min ago, ${fmtMb(it.size)} MB)`)
          .join("\n");
        const ans = await showPrompt(
          `Multiple recent images in Downloads:\n\n${list}\n\nWhich number to import?`,
          "1",
        );
        if (ans === null) return;
        const n = Number(ans.trim());
        if (!Number.isInteger(n) || n < 1 || n > items.length) {
          show(`Enter a number from 1 to ${items.length}.`, "err");
          return;
        }
        picked = items[n - 1];
      }
      show(`Reading ${picked.name}…`);
      await runExtractOnPath(picked.path);
    } catch (e: any) {
      show("Couldn't read Downloads: " + (e?.message || e), "err");
    }
  }

  async function importOcr() {
    if (!ocrReview) return;
    const [ry, rm] = ocrReview.month.split("-").map((x) => parseInt(x, 10));
    if (!Number.isFinite(ry) || !Number.isFinite(rm)) { show("Bad month from OCR", "err"); return; }
    const rowsToImport = ocrReview.rows.filter((r) => !r.skip && r.matchedId);
    // Closed-day guard: build the ISO set now so we never write marks on
    // Sat/Sun or stat-holiday days even if the model emits them. Seed the
    // target month first — the calendar may be a different month than the
    // grid currently on screen, and holidays only seed on month change so
    // they can silently be missing on first import. We deliberately seed
    // BC holidays here regardless of the master "Apply BC statutory
    // holidays" toggle: the OCR filter should always guard against writing
    // Canada Day etc. Per-holiday opt-outs in getDisabledBcHolidayIds()
    // are still honoured inside seedBcHolidays.
    await seedWeekends(ry, rm);
    await seedBcHolidays(ry, rm);
    const targetCalendar = await calendarForMonth(ry, rm);
    const closedIso = new Set(targetCalendar.filter((c) => !c.is_open).map((c) => c.day));
    // FIX-4: bound days by actual month length so an OCR hallucination
    // like "31" on a 30-day month can't skirt the closed-day set. `month`
    // here is 1-indexed (see setMonthState / MONTH_NAMES[month-1]), so
    // new Date(year, month, 0) is day 0 of the NEXT month = last day of THIS
    // month. E.g. rm=2 for Feb → new Date(y,2,0).getDate() = 28 or 29.
    const daysInMonth = new Date(ry, rm, 0).getDate();
    const filteredRows = rowsToImport.map((r) => ({
      ...r,
      marks: Object.fromEntries(
        Object.entries(r.marks).filter(([dStr]) => {
          const d = parseInt(dStr, 10);
          if (!Number.isFinite(d) || d < 1 || d > daysInMonth) return false;
          return !closedIso.has(isoDay(ry, rm, d));
        }),
      ) as Record<string, MonthMark>,
    }));
    const totalMarks = filteredRows.reduce((n, r) => n + Object.keys(r.marks).length, 0);
    // Smart confirm: skip the scary "REPLACE ALL" dialog when there's
    // nothing to replace (empty month) — the user just wants their marks
    // imported. Only interrupt when we'd actually destroy existing data.
    const existing = await countMarksInMonth(ry, rm);
    if (existing > 0) {
      const ok = await showConfirm(
        `Replace ${existing} existing mark${existing === 1 ? "" : "s"} in ${MONTH_NAMES[rm-1]} ${ry} with ${totalMarks} new mark${totalMarks === 1 ? "" : "s"} across ${filteredRows.length} children?\n\n` +
        `Closed days (weekends, stat holidays) stay empty.`,
      );
      if (!ok) return;
    }
    // Replace-not-merge: wipe the entire month first.
    await clearMonthMarks(ry, rm);
    let saved = 0;
    let skipped = 0;
    for (const r of filteredRows) {
      for (const [dStr, mark] of Object.entries(r.marks)) {
        const d = parseInt(dStr, 10);
        const res = await setMark(r.matchedId!, isoDay(ry, rm, d), mark);
        if (res.saved) saved++;
        else skipped++;
      }
    }
    if (ocrReview.daysOpen != null) {
      // Nothing to persist explicitly; calendar drives days_open. Skip.
    }
    setOcrReview(null);
    setJustImported({ month: `${MONTH_NAMES[rm-1]} ${ry}`, ts: Date.now(), marks: saved });
    if (ry !== year || rm !== month) { setYear(ry); setMonthState(rm); } else { await refresh(); }
    const suffix = skipped > 0 ? ` (${skipped} skipped — closed days)` : "";
    show(`Imported ${saved} marks (month cleared first)${suffix}`);
  }

  function printBlank() {
    void _printBlank().catch((e) => show("Print failed: " + (e as Error).message, "err"));
  }

  async function _printBlank() {
    const monthLabel = `${MONTH_NAMES[month-1]}'${String(year).slice(-2)}`;

    // STAT holidays for the year, honouring per-holiday opt-out. Rendered
    // as amber cells distinct from generic closed-day grey.
    let statSet = new Set<string>();
    try {
      if (await isBcHolidaysEnabled()) {
        const disabled = new Set(await getDisabledBcHolidayIds());
        for (const h of bcStatHolidays(year)) {
          if (!disabled.has(h.id)) statSet.add(h.iso);
        }
      }
    } catch { /* non-fatal: sheet still prints without STAT tint */ }

    // QR manifest — encodes the printed roster IDs in the exact row order
    // the table renders below. Must match `cells` (which can include
    // inactive students with attendance history) so downstream OCR can map
    // row N → student_ids[N-1] without ambiguity.
    const sheetId = `ED-STU-${year}-${String(month).padStart(2, "0")}`;
    const qrPayload = {
      centre: daycareName || "Echelon",
      year,
      month,
      sheet_id: sheetId,
      kind: "attendance",
      student_ids: cells.map((c) => c.student_id),
      rows: cells.length,
      v: 2,
    };
    const QRCode = await import("qrcode");
    const qrDataUrl = await QRCode.toDataURL(JSON.stringify(qrPayload), {
      errorCorrectionLevel: "H",
      margin: 1,
      width: 128,
      color: { dark: "#000000", light: "#FFFFFF" },
    });

    // v3.2.0: corner fiducial QRs. Each encodes its own ID (ECHFID:TL/TR/BL/BR).
    // The Rust OCR pipeline scans for these first; even a single decoded corner
    // is enough to recover the full sheet transform via known geometry. Far more
    // robust than plain black squares under uneven lighting / print fade.
    const fidOpts = {
      errorCorrectionLevel: "H" as const, // high — resilient to 30% loss
      margin: 1,
      width: 96,
      color: { dark: "#000000", light: "#FFFFFF" },
    };
    const [fidQrTL, fidQrTR, fidQrBL, fidQrBR] = await Promise.all([
      QRCode.toDataURL("ECHFID:TL", fidOpts),
      QRCode.toDataURL("ECHFID:TR", fidOpts),
      QRCode.toDataURL("ECHFID:BL", fidOpts),
      QRCode.toDataURL("ECHFID:BR", fidOpts),
    ]);

    // Fit strictly on one landscape page — shrink row height + font as the
    // child count grows. Landscape Letter usable area (with 6mm body padding)
    // is roughly 780px of vertical space for the table. Row min/max bumped
    // by 4px per user request (Jul'26) — the sheet now breathes vertically.
    const nRows = Math.max(1, cells.length);
    const TABLE_AVAIL_PX = 780;
    // Auto-fit rows to fill the landscape page. Cap at 28px per row so
     // a very small roster (5 kids) doesn't give absurdly tall cells;
     // floor at 15px so a very large roster still fits on one page.
     // v3.0.6: min/max reduced by 2px per user request — tighter rows.
    // v3.2.0e: divisor now `nRows + 2` because the table has BOTH a top
    // header row and a bottom footer row (repeated day-number header
    // added as an OCR row-recovery anchor). Was `+ 1` for header-only.
    const rowH = Math.max(13, Math.min(23, Math.floor(TABLE_AVAIL_PX / (nRows + 2)) - 3));
    const fontPx = rowH <= 17 ? 8 : rowH <= 20 ? 9 : 10;
    const nameFontPx = fontPx + 1;
    const padY = Math.max(1, Math.floor(rowH / 8));
    // Print variant of the child name — first + last only. Drops middle
    // names so 25-child months don't ellipsis-truncate. Keeps trailing
    // possessive ("'s") that Luxmi's original sheet uses.
    const firstLast = (full: string): string => {
      const parts = full.trim().split(/\s+/).filter(Boolean);
      if (parts.length <= 2) return full.trim();
      return `${parts[0]} ${parts[parts.length - 1]}`;
    };

    // Compute longest name in chars so the name column auto-fits (+20px
     // slack). Anything narrower truncates; anything wider wastes space
     // that day columns could use for handwriting.
    const maxNameChars = Math.max(6, ...cells.map((c) => firstLast(c.student_name).length));

    // Per-day column classes so we can shrink weekend/STAT columns
    // horizontally (nobody writes X's there — save the pixels for weekdays).
    const dayColClass = (d: number): string => {
      const iso = isoDay(year, month, d);
      if (statSet.has(iso)) return "day narrow";
      const dow = new Date(year, month - 1, d).getDay();
      if (dow === 0 || dow === 6) return "day narrow";
      if (closedByIso.get(iso)) return "day narrow";
      return "day wide";
    };
    const rowsHtml = cells.map((c, idx) => `
      <tr${c.active ? "" : ' style="opacity:0.6"'}>
        <td class="name">${h(firstLast(c.student_name))}${c.roster_year === attendanceSchoolYear(year, month) ? "" : ` <span style="font-style:italic;color:#6b7280">(${c.roster_year} roster)</span>`}${c.active ? "" : ` <span style="font-style:italic;color:#6b7280">${h(inactiveLabel("student", c.withdrawn_at))}</span>`}</td>
        ${dayNums.map((d) => {
          const iso = isoDay(year, month, d);
          const isStat = statSet.has(iso);
          const closed = closedByIso.get(iso);
          // Thicker vertical divider on the LEFT edge of every Sunday
          // column — visually separates each week. Helps humans track
          // columns and gives OCR a periodic anchor on skewed photos.
          const weekBoundary = new Date(year, month - 1, d).getDay() === 0;
          const classes = [
            isStat ? "stat" : closed ? "closed" : "",
            weekBoundary ? "wkbound" : "",
          ].filter(Boolean).join(" ");
          // Empty content — STAT tint alone conveys "no data expected"
          // to humans; the OCR prompt gets the STAT day list via the
          // calendar hints and never depends on reading the label. This
          // avoids clipping vertical text inside a 17-19px row.
          const content = "";
          return `<td${classes ? ` class="${classes}"` : ""}>${content}</td>`;
        }).join("")}
        <td class="rownum">${idx + 1}</td>
      </tr>`).join("");
    const headerCells = dayNums.map((d) => {
      const weekBoundary = new Date(year, month - 1, d).getDay() === 0;
      return `<th${weekBoundary ? ' class="wkbound"' : ""}>${d}</th>`;
    }).join("");
    const html = `<!doctype html><html><head><title>Attendance ${monthLabel}</title>
      <style>
        /* margin:0 tells Chromium/WebView2 not to draw its default header &
           footer (date, URL, page number, "Tauri + React + Typescript" title).
           We add visual whitespace via body padding instead. */
        @page { size: 11in 8.5in; margin: 0; }
        html, body { margin: 0; padding: 0; }
        body {
          font-family: -apple-system, "Segoe UI", sans-serif;
          font-size: ${fontPx}px;
          padding: 5mm 3mm;
          -webkit-print-color-adjust: exact;
          print-color-adjust: exact;
          position: relative;
        }
        /* Corner fiducials — 4mm black squares, one per page corner.
           Give OCR strong registration marks even under photo skew.
           v3.0.5: horizontal inset bumped 2mm -> 15mm so they sit just
           outside the table's left/right edges (~20mm inset) rather than
           the paper corners. Still safely clear of the QR (right: 20mm)
           and the title/legend text (indented 64.5px). */
        /* v3.2.0: self-identifying corner fiducial QR codes. Each encodes
           its own corner ID; the Rust OCR reads even one and reconstructs
           the full sheet transform from known 10mm-QR geometry. Replaces
           the plain black squares entirely — QR error-correction handles
           lighting/fade far better than bulk-fill detection. */
        .fid-qr {
          position: fixed;
          width: 10mm;
          height: 10mm;
          background: #fff;
          display: block;
        }
        .fid-qr img { width: 10mm; height: 10mm; display: block; }
        .fid-qr.tl { top: calc(4mm + 53px); left: calc(4mm + 6px); }
        .fid-qr.tr { top: calc(4mm + 53px); right: calc(4mm + 6px); }
        .fid-qr.bl { bottom: calc(4mm + 19px); left: calc(4mm + 6px); }
        .fid-qr.br { bottom: calc(4mm + 19px); right: calc(4mm + 6px); }
        /* v3.0.5: title, meta, and legend indented 64.5px to align with
           the table's left edge (which is centered with 64.5px margin
           on each side per the width: calc(100% - 129px) rule).
           v3.1.1: daycare name centered so the TR fiducial has a clear
           corner and the title reads as a proper page header.
           v3.2.0b: header + table + top QRs shifted 50px down for
           more visual breathing room above the title. */
        h1 { margin: 35px 0 2px 0; font-size: 14px; text-align: center; padding: 0 40mm; }
        .meta { margin: 0; font-size: 10px; text-align: center; padding: 0 40mm; }
        .qr {
          /* v3.1.1: QR shifted from right: 3mm to right: 20mm so it no
             longer overlaps the TR corner fiducial (which sits at
             right: 15mm to right: 19mm). Restores the original design
             intent — see the comment above .fid.
             v3.1.1b: nudged another 20px (~5mm) left → right: 25mm for
             extra breathing room around the fiducial.
             v3.2.0b: shifted 50px down with the rest of the top block. */
          position: absolute; top: calc(2.5mm + 25px); right: 25mm;
          width: 14mm; height: 14mm;
          background: #fff; padding: 1mm; box-sizing: content-box;
          border: 1px solid #d1d5db; border-radius: 2px;
        }
        .qr img { width: 14mm; height: 14mm; display: block; }
        /* v3.0.5: table narrower than 100% (by 129px, half the reclaim)
           and centered — leaves ~64.5px margin on each side of the sheet.
           The other half of the reclaim (129px) is distributed across
           the 31 data cells since the name column got compact. */
        table {
          border-collapse: collapse;
          width: calc(100% - 129px);
          table-layout: fixed;
          margin: 16px auto 0;
        }
        /* Compact name column: longest first-last name + 10px slack. */
        col.name { width: calc(${maxNameChars}ch + 10px); }
        /* v3.2.0e: right-edge row-index column. Symmetric to the name
           column: gives OCR a right-side row anchor for grid-recovery. */
        col.rownum { width: 3ch; }
        td.rownum, th.rownum {
          color: #6b7280; font-size: 9px; text-align: center;
          font-variant-numeric: tabular-nums;
        }
        /* Weekend / STAT / closed columns get a slimmer allotment — they
           carry a label, not handwriting. The reclaimed pixels go to the
           weekday columns where staff actually write. */
        col.day.narrow { width: 1.6%; }
        col.day.wide { width: auto; }
        th, td {
          /* Grid lines are 1.5px (not 1px) — thicker lines survive phone
             camera + warp-downsample blur that pushes 1px lines below the
             OCR grid-detector's projection threshold. */
          border: 1.5px solid #111; padding: ${padY}px 1px;
          text-align: center; height: ${rowH}px;
          overflow: hidden;
        }
        /* Zebra-striping: alternate rows get a very light background so the
           eye (and OCR row-splitter) has a stronger row rhythm — helps
           phone-scan photos where thin 1px grid lines can drop out. */
        tbody tr:nth-child(even) td { background: #f9fafb; }
        tbody tr:nth-child(even) td.closed { background: #dcdcdc; }
        tbody tr:nth-child(even) td.stat { background: #fdecc4; }
        /* Thicker vertical divider on the first day of each week (8, 15,
           22, 29) — a periodic anchor for OCR column detection. */
        th.wkbound, td.wkbound { border-left-width: 2px; border-left-color: #111; }
        td.name {
          text-align: left; white-space: nowrap;
          padding-left: 4px; font-size: ${nameFontPx}px;
          text-overflow: ellipsis;
        }
        td.closed { background: #e5e5e5; }
        td.stat { background: #fef3c7; }
        td.stat .statmark {
          font-size: 7px; color: #78350f; font-weight: 700;
          letter-spacing: 1px;
          /* Rotate STAT vertically so it fits inside the slim STAT column
             (~1.6% of page width) without truncating to "STA". */
          writing-mode: vertical-rl;
          transform: rotate(180deg);
          display: inline-block;
          line-height: 1;
        }
        thead th { background: #f0f0f0; font-size: ${fontPx}px; }
        tfoot th { background: #f0f0f0; font-size: ${fontPx}px; }
        .legend { margin: 4px 0 0 64.5px; font-size: 9px; color: #333; }
        .legend .sw {
          display: inline-block; width: 10px; height: 10px;
          border: 1px solid #333; vertical-align: -1px; margin: 0 3px 0 8px;
        }
        .legend .sw.wk { background: #e5e5e5; }
        .legend .sw.st { background: #fef3c7; }
        /* Belt-and-braces: never spill onto a 2nd page. */
        table, tr, td, th { page-break-inside: avoid; break-inside: avoid; }
      </style></head><body>
      <div class="fid-qr tl"><img src="${fidQrTL}" alt="fid-tl" /></div>
      <div class="fid-qr tr"><img src="${fidQrTR}" alt="fid-tr" /></div>
      <div class="fid-qr bl"><img src="${fidQrBL}" alt="fid-bl" /></div>
      <div class="fid-qr br"><img src="${fidQrBR}" alt="fid-br" /></div>
      <div class="qr"><img src="${qrDataUrl}" alt="sheet code" /></div>
      <h1>${h(daycareName || "Echelon Day Care")}</h1>
      <p class="meta">Attendance report for month of ${monthLabel}. Number of days Centre <b>____</b> open</p>
      <table>
        <colgroup>
          <col class="name" />
          ${dayNums.map((d) => `<col class="${dayColClass(d)}" />`).join("")}
          <col class="rownum" />
        </colgroup>
        <thead><tr><th style="text-align:left;">Child</th>${headerCells}<th class="rownum">#</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
        <tfoot><tr><th style="text-align:left;">Child</th>${headerCells}<th class="rownum">#</th></tr></tfoot>
      </table>
      <p class="legend">
        Legend — <b>&#x2715;</b> = Present &middot; <b>&ndash;</b> = Absent
        <span class="sw st"></span>STAT holiday
        <span class="sw wk"></span>Weekend / closed
      </p>
      </body></html>`;
    await printHtmlDocument(html);
  }

  // ── v3.18.0: Daily kid sign-in sheet ────────────────────────────────
  //
  // Mirrors the paper "Echelon Daycare Teachers Association" sign-in
  // sheet Luxmi keeps on the wall each day: header block with centre
  // info + day/date field, one row per currently-active kid with
  // Time-In (sign) / Time-Out (sign) / Comments columns, footer
  // "Playground Checked". Rendered as an HTML page and piped through
  // the same `printHtmlDocument` helper we already use for the monthly
  // sheet — no jsPDF layout math needed, the browser's print dialog
  // handles paper sizing.
  //
  // Currently-active kids only (`listStudents(_, activeOnly=true)`),
  // sorted first-name alphabetical to match the paper roster order.
  function printSignInSheet(dateIso: string) {
    void _printSignInSheets([dateIso]).catch(
      (e) => show("Print failed: " + (e as Error).message, "err"),
    );
  }
  // v3.19.0: Whole-month print. Iterates the currently-selected
  // year/month's calendar and prints one sheet per open day, skipping
  // weekends and stat holidays (is_open=false rows). All sheets go
  // into one browser print job — the OS dialog handles duplex, tray,
  // etc. across the whole batch.
  function printSignInSheetMonth() {
    // The centre_calendar table only stores CLOSED days (weekends, stat
    // holidays), so "open days" = every day of the month that isn't in
    // the closed set. This matches `daysOpenInMonth()` in monthAttendance.ts.
    const closedSet = new Set(calendar.filter((c) => !c.is_open).map((c) => c.day));
    const daysInMonth = new Date(year, month, 0).getDate();
    const openDays: string[] = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const iso = `${year}-${String(month).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      if (!closedSet.has(iso)) openDays.push(iso);
    }
    if (openDays.length === 0) {
      show("No open days in this month — check the centre calendar.", "err");
      return;
    }
    void _printSignInSheets(openDays).catch(
      (e) => show("Print failed: " + (e as Error).message, "err"),
    );
  }
  async function _printSignInSheets(dateIsos: string[]) {
    const [sheetYear, sheetMonth] = (dateIsos[0] ?? "").split("-").map(Number);
    if (!sheetYear || sheetMonth < 1 || sheetMonth > 12) {
      show("Choose a valid date for the sign-in sheet.", "err");
      return;
    }
    const schoolYear = attendanceSchoolYear(sheetYear, sheetMonth);
    const roster = (await listStudents(schoolYear, true))
      .filter((s) => (s.name ?? "").trim().length > 0)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    if (roster.length === 0) {
      show(`No active students in the ${schoolYear} school-year roster.`, "err");
      return;
    }

    // Row heights + font sizes depend only on roster size, so we compute
    // them once and reuse across every page in the batch.
    const nRows = roster.length;
    const TABLE_AVAIL_PX = 843;
    const rowH = Math.max(20, Math.min(40, Math.floor(TABLE_AVAIL_PX / (nRows + 1))));
    const fontPx = rowH <= 22 ? 10.5 : rowH <= 26 ? 11.5 : rowH <= 32 ? 12.5 : 13.5;

    const centre = daycareName || "Echelon Daycare Teachers Association";
    const logo = sanitizeImageDataUrl(logoDataUrl) || DEFAULT_LOGO_DATA_URL;
    const contactParts = [
      daycareAddress,
      contactPhone,
      contactEmail ? contactEmail.trim().toLowerCase() : "",
      contactEmailAlt ? contactEmailAlt.trim().toLowerCase() : "",
    ]
      .map((p) => (p ?? "").trim())
      .filter((p) => p.length > 0);
    const contactLine = contactParts.map(h).join(' <span class="dot">&middot;</span> ');

    const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const MONTH_FULL = ["January","February","March","April","May","June","July","August","September","October","November","December"];

    // Body rows are identical across every page — same roster.
    const rowsHtml = roster
      .map(
        (s, i) => `
          <tr>
            <td class="idx">${String(i + 1).padStart(2, "0")}</td>
            <td class="name">${h(s.name)}</td>
            <td class="sig"></td>
            <td class="sig"></td>
            <td class="comment"></td>
          </tr>`,
      )
      .join("");

    // Build one <section class="sheet page"> per date. `page-break-after`
    // sends every-but-last onto its own printed page.
    const pagesHtml = dateIsos
      .map((dateIso, idx) => {
        const [yy, mm, dd] = dateIso.split("-").map(Number);
        const d = new Date(yy, (mm ?? 1) - 1, dd ?? 1);
        const dow = WEEKDAYS[d.getDay()];
        const dateLabel = `${dow} · ${String(dd).padStart(2, "0")} ${MONTH_FULL[(mm ?? 1) - 1]} ${yy}`;
        const isLast = idx === dateIsos.length - 1;
        return `
  <section class="sheet${isLast ? "" : " page-break"}">
    <div class="header">
      <img class="logo" src="${h(logo)}" alt=""/>
      <div class="title">
        <h1>${h(centre)}</h1>
        ${contactLine ? `<div class="contact">${contactLine}</div>` : ""}
      </div>
    </div>
    <div class="date-line">
      <span class="value">${h(dateLabel)}</span>
    </div>
    <table>
      <colgroup>
        <col style="width:6%"/>
        <col style="width:22.6%"/>
        <col style="width:20.8%"/>
        <col style="width:20.8%"/>
        <col style="width:29.8%"/>
      </colgroup>
      <thead><tr>
        <th class="center">#</th>
        <th>Child</th>
        <th>Time In &middot; Sign</th>
        <th>Time Out &middot; Sign</th>
        <th>Comments</th>
      </tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    <div class="footer">
      <span class="check"><span class="box"></span> Playground checked: <span class="remark"></span></span>
      <span class="sig-line">By: <span class="rule"></span></span>
    </div>
  </section>`;
      })
      .join("");

    const title = dateIsos.length === 1
      ? `Sign-in sheet — ${dateIsos[0]}`
      : `Sign-in sheets — ${dateIsos.length} days`;

    const html = `<!doctype html>
<html><head><meta charset="utf-8"/><title>${h(title)}</title>
<style>
  @page { size: Letter portrait; margin: 9mm 9mm 8mm 9mm; }
  html, body {
    margin: 0; padding: 0;
    font-family: "Segoe UI", -apple-system, "SF Pro Text", Helvetica, Arial, sans-serif;
    color: #1c1917;
    -webkit-print-color-adjust: exact; print-color-adjust: exact;
  }
  .sheet { width: 100%; }
  .sheet.page-break { page-break-after: always; break-after: page; }

  .header {
    display: grid;
    grid-template-columns: 62px 1fr;
    gap: 14px; align-items: center;
    padding-bottom: 10px; margin-bottom: 10px;
    border-bottom: 1px solid #1c1917;
    position: relative;
  }
  .header::after {
    content: ""; position: absolute; left: 0; right: 0; bottom: -4px;
    border-bottom: 1px solid #1c1917;
  }
  .header .logo {
    width: 62px; height: 62px; border-radius: 50%;
    object-fit: cover; border: 1px solid #d6d3d1; background: #fff;
  }
  .header .title h1 {
    margin: 0 0 3px; font-size: 22px; font-weight: 700;
    letter-spacing: -0.015em; line-height: 1.15;
    font-family: Georgia, "Times New Roman", "Iowan Old Style", serif;
    text-wrap: balance;
  }
  .header .title .contact {
    font-size: 10.5px; color: #57534e; margin-top: 3px;
    line-height: 1.4;
  }
  .header .title .contact .dot { color: #a8a29e; margin: 0 2px; }

  .date-line {
    display: flex; align-items: baseline; gap: 12px;
    margin: 0 0 10px; padding: 6px 10px;
    background: #fafaf9; border: 1px solid #e7e5e4; border-radius: 4px;
  }
  .date-line .label {
    font-size: 9px; letter-spacing: 0.16em; text-transform: uppercase;
    color: #78716c; font-weight: 700;
  }
  .date-line .value {
    font-size: 15px; font-weight: 700; color: #1c1917;
    letter-spacing: -0.005em;
    font-family: Georgia, "Times New Roman", serif;
  }

  table {
    width: 100%; border-collapse: collapse; table-layout: fixed;
    border: 1px solid #1c1917;
  }
  thead th {
    padding: 5px 8px;
    font-size: 9.5px; letter-spacing: 0.14em; text-transform: uppercase;
    text-align: left; font-weight: 700; color: #1c1917;
    border-bottom: 1.5px solid #1c1917;
    border-right: 1px solid #78716c;
    background: #f5f5f4;
  }
  thead th:last-child { border-right: none; }
  thead th.center { text-align: center; }
  tbody td {
    height: ${rowH}px;
    padding: 0 8px; font-size: ${fontPx}px; vertical-align: middle;
    border-bottom: 1px solid #78716c;
    border-right: 1px solid #78716c;
  }
  tbody td:last-child { border-right: none; }
  tbody tr:last-child td { border-bottom: none; }
  tbody td.idx {
    text-align: center;
    color: #1c1917; font-weight: 700;
    font-variant-numeric: tabular-nums; font-size: ${fontPx - 1.5}px;
    letter-spacing: 0.02em;
  }
  tbody td.name { font-weight: 600; color: #1c1917; padding-left: 4px; }
  tbody tr:nth-child(even) td { background: #fdfcfb; }

  .footer {
    display: flex; align-items: center; justify-content: space-between;
    gap: 12px; margin-top: 10px; padding-top: 8px;
    border-top: 1px solid #e7e5e4;
    font-size: 10px; color: #57534e;
  }
  .footer .check {
    display: inline-flex; align-items: center; gap: 8px;
    font-weight: 700; color: #1c1917; font-size: 11px;
    flex: 1; min-width: 0;
  }
  .footer .check .box {
    width: 13px; height: 13px; border: 1.5px solid #1c1917;
    display: inline-block; flex: 0 0 auto;
  }
  .footer .check .remark {
    flex: 1; border-bottom: 1px solid #78716c;
    height: 1.2em; margin-left: 4px; min-width: 120px;
  }
  .footer .sig-line {
    display: inline-flex; align-items: baseline; gap: 8px; color: #1c1917;
    font-weight: 700;
  }
  .footer .sig-line .rule {
    display: inline-block; width: 180px;
    border-bottom: 1px solid #1c1917; height: 1em;
  }
</style></head>
<body onload="setTimeout(function(){window.print();},250)">
${pagesHtml}
</body></html>`;
    await printHtmlDocument(html);
  }
  const monthLabel = `${MONTH_NAMES[month-1]} ${year}`;

  return (
    <div>
      <h1>Monthly Attendance</h1>
      <p className="subtitle">Name × day-of-month grid. Click a cell to cycle P → A → blank. Matches the paper sign-in sheet.</p>

      {/* Breadcrumb after a successful OCR import — makes it obvious which
          month you're now looking at and that fresh data just landed. */}
      {justImported && (
        <div style={{
          marginBottom: 12, padding: "8px 12px",
          background: "#ecfdf5", border: "1px solid #a7f3d0", borderRadius: 8,
          color: "#065f46", fontSize: 13,
          display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12,
        }}>
          <span>
            ✅ Viewing <b>{justImported.month}</b> — just imported {justImported.marks} mark{justImported.marks === 1 ? "" : "s"} from your sheet.
          </span>
          <button
            onClick={() => setJustImported(null)}
            style={{ background: "transparent", border: 0, color: "#065f46", cursor: "pointer", fontSize: 16, lineHeight: 1 }}
            title="Dismiss"
          >×</button>
        </div>
      )}

      {/* Long-wait progress banner for the dual-model OCR call. */}
      <OcrProgressBanner
        active={ocrBusy}
        stages={MONTH_OCR_STAGES}
        hint="Two AI vision models run in parallel; the review panel opens as soon as they finish."
      />

      <div className="toolbar">
        <label style={{ fontSize: 13, color: "var(--muted)" }}>Year:</label>
        <select value={year} onChange={(e) => setYear(parseInt(e.target.value, 10))}>
          {yearOptions.map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
        <label style={{ fontSize: 13, color: "var(--muted)", marginLeft: 12 }}>Month:</label>
        <select value={month} onChange={(e) => setMonthState(parseInt(e.target.value, 10))}>
          {MONTH_NAMES.map((n, i) => <option key={n} value={i+1}>{n}</option>)}
        </select>
        <button className="btn secondary" onClick={() => { const t = todayYm(); setYear(t.year); setMonthState(t.month); }}>This month</button>
        <div className="grow" />
        <button
          className="btn secondary"
          onClick={async () => {
            const ok = await showConfirm(
              `Clear every attendance mark in ${MONTH_NAMES[month-1]} ${year}?\n\n` +
              `Days with in/out evidence keep their times; only the P/A marks are removed. Cannot be undone.`,
            );
            if (!ok) return;
            await clearMonthMarks(year, month);
            await refresh();
            show(`Cleared all marks for ${MONTH_NAMES[month-1]} ${year}`);
          }}
          disabled={cells.length === 0}
          title="Wipe every P/A mark for this month"
        >
          Clear This Month
        </button>
        <button className="btn secondary" onClick={printBlank} disabled={cells.length === 0}>Print Blank Template</button>
        {/* v3.18.0: Daily kid sign-in sheet. Independent of the monthly
            grid — uses currently-active students, not month cells, so
            it works even on a fresh month with no attendance history. */}
        <span
          style={{
            display: "inline-flex",
            alignItems: "stretch",
            border: "1px solid var(--border, #cbd5e1)",
            borderRadius: 6,
            overflow: "hidden",
          }}
          title="Daily kid sign-in sheet — active roster with time in / out / comments columns"
        >
          <input
            type="date"
            value={signInDate}
            onChange={(e) => setSignInDate(e.target.value)}
            style={{
              border: "none",
              borderRight: "1px solid var(--border, #cbd5e1)",
              padding: "0 10px",
              background: "#fff",
              fontSize: 13,
            }}
            aria-label="Sign-in sheet date"
          />
          <button
            className="btn secondary"
            style={{ borderRadius: 0, border: "none" }}
            onClick={() => printSignInSheet(signInDate)}
          >
            🖨 Daily sign-in sheet
          </button>
        </span>
        <button
          className="btn secondary"
          onClick={printSignInSheetMonth}
          title={`Print one sign-in sheet per open day in ${MONTH_NAMES[month-1]} ${year} — skips weekends and stat holidays`}
        >
          📅 Whole month · {MONTH_NAMES[month-1]}
        </button>
      </div>

      <div className="kpi" style={{ gridTemplateColumns: "repeat(4, minmax(0, 1fr))" }}>
        <div className="card"><div className="lbl">Children ({attendanceSchoolYear(year, month)} school year)</div><div className="val">{cells.length}</div></div>
        <div className="card"><div className="lbl">Days Centre open</div><div className="val">{opensCount}</div></div>
        <div className="card"><div className="lbl">Total P marks</div><div className="val">{cells.reduce((n,c) => n + Object.values(c.marks).filter(m => m==="P").length, 0)}</div></div>
        <div className="card"><div className="lbl">Total A marks</div><div className="val">{cells.reduce((n,c) => n + Object.values(c.marks).filter(m => m==="A").length, 0)}</div></div>
      </div>

      {/* OCR upload */}
      <section className="card" style={{ marginBottom: 16, background: "linear-gradient(180deg, #ecfdf5 0%, #ffffff 65%)", borderColor: "#a7f3d0" }}>
        <div style={{ display: "flex", gap: 18, alignItems: "center", flexWrap: "wrap" }}>
          <div style={{ width: 56, height: 56, borderRadius: 12, background: "#d1fae5", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 28, flexShrink: 0 }}>📅</div>
          <div style={{ flex: 1, minWidth: 240 }}>
            <h3 style={{ margin: "0 0 4px" }}>Upload {monthLabel} sheet</h3>
            <p style={{ margin: 0, color: "var(--muted)", fontSize: 13 }}>
              Snap or scan the completed monthly attendance sheet. Azure AI reads each child's row of P / A marks; you review and import.
            </p>
            {cells.length === 0 && (
              <p style={{ margin: "6px 0 0", color: "var(--danger)", fontSize: 13 }}>Add at least one student to the {attendanceSchoolYear(year, month)} school-year roster before uploading.</p>
            )}
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 10, alignItems: "stretch" }}>
            <button
              onClick={importLatestFromDownloads}
              disabled={ocrBusy || cells.length === 0}
              title="Picks the newest image AirDropped or saved to ~/Downloads in the last 10 min"
              style={{
                position: "relative",
                padding: "16px 22px",
                fontSize: 16,
                fontWeight: 700,
                background: "linear-gradient(180deg, #16a34a 0%, #15803d 100%)",
                color: "white",
                border: "none",
                borderRadius: 12,
                cursor: ocrBusy ? "not-allowed" : "pointer",
                boxShadow: "0 4px 14px rgba(22, 163, 74, 0.35)",
                opacity: (ocrBusy || cells.length === 0) ? 0.55 : 1,
                minWidth: 260,
              }}
            >
              <span style={{
                position: "absolute", top: -8, right: -8,
                background: "#f59e0b", color: "white", fontSize: 10,
                padding: "2px 7px", borderRadius: 10, fontWeight: 800, letterSpacing: 0.5,
              }}>NEW</span>
              <div style={{ fontSize: 22, marginBottom: 2 }}>📥 Import from Downloads</div>
              <div style={{ fontSize: 11, fontWeight: 400, opacity: 0.9 }}>
                AirDrop from iPad → click here
              </div>
            </button>
            <button
              className="btn secondary"
              onClick={pickAndExtract}
              disabled={ocrBusy || cells.length === 0}
              style={{ fontSize: 13 }}
            >
              {ocrBusy ? "Reading sheet…" : "…or choose file manually"}
            </button>
          </div>
        </div>
      </section>

      {/* Centre Calendar edit surface removed in v2.6.7 — moved to Home's
          Today drawer + Settings → Holidays & Closures. Attendance grid
          still uses the calendar data below for open/closed day tinting. */}

      {/* Grid */}
      <div style={{ overflowX: "auto", border: "1px solid var(--border, #e5e7eb)", borderRadius: 8 }}>
        <table style={{ borderCollapse: "collapse", fontSize: 12 }}>
          <thead>
            <tr style={{ background: "#f9fafb" }}>
              <th style={{ position: "sticky", left: 0, background: "#f9fafb", zIndex: 2, padding: "6px 10px", textAlign: "left", borderBottom: "1px solid var(--border, #e5e7eb)", minWidth: 180 }}>Child</th>
              {dayNums.map((d) => {
                const iso = isoDay(year, month, d);
                const closed = closedByIso.has(iso);
                const dow = new Date(year, month - 1, d).getDay();
                return (
                  <th key={d} style={{
                    padding: "4px 2px", textAlign: "center", borderBottom: "1px solid var(--border, #e5e7eb)",
                    background: closed ? "#f3f4f6" : "#f9fafb",
                    color: (dow === 0 || dow === 6) ? "#6b7280" : "inherit",
                    minWidth: 26,
                  }}>{d}</th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {cells.length === 0 && (
              <tr><td colSpan={nDays + 1} style={{ padding: 20, textAlign: "center", color: "var(--muted)" }}>No students in the {attendanceSchoolYear(year, month)} school-year roster (or with marks this month).</td></tr>
            )}
            {cells.map((c) => (
              <tr key={c.student_id} style={{ opacity: c.active ? 1 : 0.55 }}>
                <td
                  style={{ position: "sticky", left: 0, background: "#fff", padding: "6px 10px", borderBottom: "1px solid var(--border, #f3f4f6)", whiteSpace: "nowrap" }}
                  title={c.active ? undefined : "Inactive — historical marks preserved for compliance"}
                >
                  {c.student_name}
                  {c.roster_year !== attendanceSchoolYear(year, month) && <span style={{ marginLeft: 6, color: "var(--muted)", fontStyle: "italic", fontSize: 11 }}>({c.roster_year} roster)</span>}
                  {!c.active && <span style={{ marginLeft: 6, color: "var(--muted)", fontStyle: "italic", fontSize: 11 }}>{inactiveLabel("student", c.withdrawn_at)}</span>}
                </td>
                {dayNums.map((d) => {
                  const iso = isoDay(year, month, d);
                  const closed = closedByIso.has(iso);
                  const mark = c.marks[String(d)];
                  const color = mark ? MARK_COLOR[mark] : undefined;
                  return (
                    <td key={d} style={{ padding: 0, borderBottom: "1px solid var(--border, #f3f4f6)", background: closed ? "#f3f4f6" : undefined }}>
                      <button
                        onClick={() => onCellClick(c.student_id, d, mark)}
                        title={mark ? MARK_LABEL[mark] : (closed ? "Centre closed" : "Empty — click to mark")}
                        style={{
                          width: "100%", minWidth: 26, height: 26, border: "none",
                          background: "transparent", cursor: "pointer",
                          color: color || (closed ? "#9ca3af" : "#111827"),
                          fontWeight: 600, fontSize: 13, padding: 0,
                        }}
                      >{mark ?? ""}</button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Legend */}
      <div style={{ marginTop: 10, display: "flex", gap: 14, flexWrap: "wrap", fontSize: 12, color: "var(--muted)" }}>
        {(["P","A"] as MonthMark[]).map((m) => (
          <span key={m}><span style={{ display: "inline-block", width: 18, textAlign: "center", color: MARK_COLOR[m], fontWeight: 700 }}>{m}</span> {MARK_LABEL[m]}</span>
        ))}
        <span style={{ marginLeft: 8 }}>Shaded columns = Centre closed.</span>
      </div>

      {/* OCR review modal */}
      {ocrReview && (
        <div style={{
          position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex",
          alignItems: "center", justifyContent: "center", zIndex: 100, padding: 20,
        }}>
          <div style={{ background: "#fff", borderRadius: 12, maxWidth: 900, width: "100%", maxHeight: "90vh", overflow: "auto", padding: 20 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <h2 style={{ margin: 0 }}>Review OCR — {ocrReview.month}</h2>
              <button className="btn secondary" onClick={() => setOcrReview(null)}>Cancel</button>
            </div>
            {ocrReview.daysOpen != null && (
              <p style={{ margin: "0 0 10px", color: "var(--muted)", fontSize: 13 }}>
                Header says <b>{ocrReview.daysOpen}</b> days Centre open. Compare with your Centre Calendar figure of <b>{opensCount}</b>.
              </p>
            )}
            {(() => {
              // Row-count reconciliation: alert loudly if OCR row count doesn't
              // match roster size, or if any roster child is missing from the sheet.
              const rosterCount = cells.length;
              const ocrCount = ocrReview.rows.length;
              const matchedIds = new Set(ocrReview.rows.filter(r => r.matchedId).map(r => r.matchedId!));
              const missingFromSheet = cells
                .filter(c => !matchedIds.has(c.student_id))
                .map(c => c.student_name);
              const anyProblem = ocrCount !== rosterCount || missingFromSheet.length > 0 || ocrReview.unmatched.length > 0;
              if (!anyProblem) return null;
              return (
                <div style={{
                  margin: "0 0 10px", padding: 10,
                  background: "#fef2f2", border: "2px solid #f87171", borderRadius: 6,
                  fontSize: 13, color: "#7f1d1d",
                }}>
                  <div style={{ fontWeight: 700, marginBottom: 4 }}>⚠ Roster / sheet mismatch — review before import</div>
                  <ul style={{ margin: 0, paddingLeft: 20 }}>
                    {ocrCount !== rosterCount && (
                      <li>Sheet has <b>{ocrCount}</b> rows, roster has <b>{rosterCount}</b> children.</li>
                    )}
                    {missingFromSheet.length > 0 && (
                      <li>
                        Roster children <b>not found on sheet</b> ({missingFromSheet.length}):{" "}
                        <span style={{ fontStyle: "italic" }}>{missingFromSheet.join(", ")}</span>
                      </li>
                    )}
                    {ocrReview.unmatched.length > 0 && (
                      <li>
                        Names on sheet <b>not in roster</b> ({ocrReview.unmatched.length}, will be skipped):{" "}
                        <span style={{ fontStyle: "italic" }}>{ocrReview.unmatched.join(", ")}</span>
                      </li>
                    )}
                  </ul>
                </div>
              );
            })()}
            {/* v3.0.7 + v3.0.8: consensus-action banner. In v3.0.8 the action
                string may carry a trailing "_dense" suffix (e.g. "primary_dense",
                "secondary_promoted_dense") signalling that per-row mark counts
                are unrealistically high. */}
            {ocrReview.consensusAction && ocrReview.consensusAction !== "primary" && (() => {
              const action = ocrReview.consensusAction;
              const dense = action.endsWith("_dense");
              const base = dense ? action.slice(0, -"_dense".length) : action;
              const bg = dense ? "#fed7aa" : "#fef3c7";
              const border = dense ? "#ea580c" : "#f59e0b";
              const ink = dense ? "#7c2d12" : "#78350f";
              return (
              <div style={{
                marginBottom: 10, padding: "8px 10px",
                background: bg, border: `1px solid ${border}`,
                borderRadius: 6, fontSize: 12, color: ink,
              }}>
                <div style={{ fontWeight: 700, marginBottom: 2 }}>
                  {base === "primary" && dense && "⚠ Unrealistically dense read — please review row-by-row"}
                  {base === "secondary_promoted" && "⚠ Backup model used — primary under-read the sheet"}
                  {base === "primary_only" && "ℹ Second-opinion model unavailable — primary result used alone"}
                  {base === "secondary_only" && "⚠ Primary model failed — backup model used alone"}
                </div>
                <div>
                  {base === "primary" && dense && (
                    <>The model returned an unusually high number of marks per row (&gt;15 avg; realistic is 4-22). Some cells may have been filled in that were actually blank. Every row is pre-unchecked — <b>tick each row you've verified</b>, then Import.</>
                  )}
                  {base === "secondary_promoted" && (
                    <>The primary vision model saw far fewer rows than your roster of {(ocrReview.providers[0]?.row_count ?? 0)} vs {(ocrReview.providers[1]?.row_count ?? 0)}. We automatically switched to the secondary model. {dense ? <><b>AND</b> the secondary model returned unusually dense rows — likely hallucinated marks. </> : ""}<b>Every row is pre-unchecked</b> — tick each row you've verified before importing.</>
                  )}
                  {base === "primary_only" && (
                    <>Without a cross-check the rows below have no second opinion. {dense && "The mark density also looks unrealistically high. "}Rows are pre-unchecked — verify each before importing.</>
                  )}
                  {base === "secondary_only" && (
                    <>The primary model didn't respond in time. Rows below come from the backup model alone{dense && ", AND the mark density looks unrealistically high"} — every row is pre-unchecked, verify each before importing.</>
                  )}
                </div>
                <div style={{ marginTop: 6, display: "flex", gap: 6 }}>
                  <button className="btn secondary" style={{ fontSize: 11, padding: "2px 8px" }}
                    onClick={() => setOcrReview((prev) => prev ? {
                      ...prev, rows: prev.rows.map((x) => x.matchedId ? { ...x, skip: false } : x)
                    } : prev)}>
                    I've reviewed all rows — confirm all
                  </button>
                  <button className="btn secondary" style={{ fontSize: 11, padding: "2px 8px" }}
                    onClick={() => setOcrReview((prev) => prev ? {
                      ...prev, rows: prev.rows.map((x) => ({ ...x, skip: true }))
                    } : prev)}>
                    Uncheck all
                  </button>
                </div>
              </div>
              );
            })()}
            {/* v3.0.7: rotation-normalized banner (informational). */}
            {ocrReview.rotationApplied !== 0 && (
              <div style={{
                marginBottom: 10, padding: "6px 10px",
                background: "#ecfdf5", border: "1px solid #86efac",
                borderRadius: 6, fontSize: 12, color: "#065f46",
              }}>
                ✓ Photo was rotated {ocrReview.rotationApplied}° automatically so the sheet reads landscape — no action needed.
              </div>
            )}
            {/* Consensus diagnostic strip — how each vision model performed + how many cells disagreed. */}
            {ocrReview.providers.length > 0 && (
              <div style={{ marginBottom: 10, padding: 8, background: "#f0f9ff", border: "1px solid #bae6fd", borderRadius: 6, fontSize: 12, color: "#0c4a6e" }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>Model consensus</div>
                <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
                  {ocrReview.providers.map((p) => (
                    <div key={p.provider}>
                      <b>{p.provider}</b>: {p.ok ? `${p.mark_count} marks / ${p.row_count} rows` : `failed`}
                      {" "}<span style={{ opacity: 0.6 }}>({(p.latency_ms/1000).toFixed(1)}s)</span>
                      {p.error && <span style={{ color: "#b91c1c" }}> — {p.error.slice(0, 80)}</span>}
                    </div>
                  ))}
                </div>
                {ocrReview.rows.some((r) => r.uncertainDays.size > 0) && (
                  <div style={{ marginTop: 4 }}>
                    <span style={{ background: "#fef3c7", padding: "1px 4px", borderRadius: 3, fontWeight: 600 }}>⚠ Highlighted marks below</span>
                    {" "}= the two models disagreed. Double-check before importing.
                  </div>
                )}
                {ocrReview.missedByPrimary.length > 0 && (
                  <div style={{ marginTop: 4 }}>
                    <b>{ocrReview.missedByPrimary.length}</b> potential mark(s) that the secondary model saw but the primary didn't — not imported. Review manually if needed:
                    {" "}<span style={{ fontStyle: "italic" }}>
                      {ocrReview.missedByPrimary.slice(0, 8).map((m) => `${m.childName} d${m.day}(${m.secondaryMark})`).join(", ")}
                      {ocrReview.missedByPrimary.length > 8 && ` … +${ocrReview.missedByPrimary.length - 8} more`}
                    </span>
                  </div>
                )}
              </div>
            )}
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
              <thead>
                <tr style={{ background: "#f9fafb" }}>
                  <th style={{ padding: 6, textAlign: "left" }}>OCR name</th>
                  <th style={{ padding: 6, textAlign: "left" }}>Matched student</th>
                  <th style={{ padding: 6, textAlign: "left" }}>Marks</th>
                  <th style={{ padding: 6 }}>Import?</th>
                </tr>
              </thead>
              <tbody>
                {ocrReview.rows.map((r, i) => {
                  const markCount = Object.keys(r.marks).length;
                  const pCount = Object.values(r.marks).filter((m) => m === "P").length;
                  const aCount = markCount - pCount;
                  // v3.0.8: any row above 22 marks in a 31-day month is
                  // implausible for a real daycare — flag it.
                  const dense = markCount > 22;
                  return (
                  <tr key={i} style={{ borderTop: "1px solid #f3f4f6", opacity: r.skip ? 0.5 : 1 }}>
                    <td style={{ padding: 6 }}>{r.inputName}</td>
                    <td style={{ padding: 6 }}>{r.matchedName ?? <em style={{ color: "var(--danger)" }}>no match</em>}</td>
                    <td style={{ padding: 6, fontFamily: "monospace" }}>
                      <div style={{ marginBottom: 3, fontSize: 10, color: dense ? "#c2410c" : "var(--muted)", fontFamily: "system-ui" }}>
                        {pCount}P · {aCount}A · {markCount} total
                        {dense && <span style={{ marginLeft: 6, background: "#fed7aa", color: "#7c2d12", padding: "1px 5px", borderRadius: 3, fontWeight: 700 }}>⚠ high — verify</span>}
                      </div>
                      {Object.entries(r.marks).sort((a,b)=>parseInt(a[0])-parseInt(b[0]))
                        .map(([d,m]) => {
                          const flagged = r.uncertainDays.has(d);
                          return (
                            <span key={d} style={{
                              padding: flagged ? "1px 4px" : 0,
                              background: flagged ? "#fef3c7" : "transparent",
                              borderRadius: 3,
                              marginRight: 4,
                            }} title={flagged ? "Models disagreed on this day" : undefined}>
                              {d}:{m}{flagged ? "⚠" : ""}
                            </span>
                          );
                        })}
                    </td>
                    <td style={{ padding: 6, textAlign: "center" }}>
                      <input type="checkbox" checked={!r.skip} disabled={!r.matchedId}
                        onChange={(e) => setOcrReview((prev) => prev ? {
                          ...prev, rows: prev.rows.map((x, xi) => xi === i ? { ...x, skip: !e.target.checked } : x)
                        } : prev)} />
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
            <div style={{ marginTop: 14, display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 8 }}>
              <span style={{ marginRight: "auto", fontSize: 12, color: "var(--muted)" }}>
                <kbd style={{ padding: "1px 6px", border: "1px solid #cbd5e1", borderRadius: 4, background: "#f8fafc" }}>Enter</kbd> to import ·{" "}
                <kbd style={{ padding: "1px 6px", border: "1px solid #cbd5e1", borderRadius: 4, background: "#f8fafc" }}>Esc</kbd> to cancel
              </span>
              <button className="btn secondary" onClick={() => setOcrReview(null)}>Cancel</button>
              <button className="btn primary" onClick={importOcr} autoFocus>Import marks</button>
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div style={{
          position: "fixed", bottom: 20, right: 20, padding: "10px 16px",
          background: toast.tone === "err" ? "#fee2e2" : "#d1fae5",
          color: toast.tone === "err" ? "#991b1b" : "#065f46",
          borderRadius: 8, boxShadow: "0 4px 12px rgba(0,0,0,0.15)", zIndex: 200,
        }}>{toast.msg}</div>
      )}
    </div>
  );
}
