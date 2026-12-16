"use server";

import { revalidatePath } from "next/cache";
import { nextNumber } from "@/lib/case-number";
import {
  casesRepo,
  caseTypesRepo,
  clientsRepo,
  eventsRepo,
  eventTypesRepo,
  quotesRepo,
  toCase,
  toEvent,
  toQuote,
} from "@/lib/db/entities";
import { canSeeEvent } from "@/lib/calendar";
import { disconnect as disconnectOneDriveConnection, getValidAccessToken } from "@/lib/db/onedrive-connection";
import {
  currentRole,
  currentUserId,
  loadCaseTypes,
  loadEventTypes,
  requirePartnerId,
  requireOwnerId,
} from "@/lib/db/queries";
import { seedDemoData } from "@/lib/db/seed";
import { formatParcel, propertyLines } from "@/lib/format";
import {
  createCaseFolder,
  createUploadSession,
  getAppFolderFile,
  sanitizeFolderName,
  uploadSmallFile,
  wordDesktopUri,
  type UploadParent,
} from "@/lib/onedrive";
import { buildQuoteDocx, formatQuoteDates } from "@/lib/quote-document";
import { deleteOutlookTwin, syncCalendar } from "@/lib/calendar-sync";
import { removeCalendarConnection } from "@/lib/db/calendar-connection";
import { rotateFeedToken } from "@/lib/db/calendar-feed";
import {
  buildInstallments,
  collectableLines,
  feeFromQuote,
  feeStageOf,
  normalizePercents,
  quoteFeeText,
} from "@/lib/fees";
import { bettermentTotals, type BettermentStatementInput } from "@/lib/betterment-statement";
import { buildBettermentDocx, buildTransactionDocx } from "@/lib/transaction-document";
import { addVat, removeVat, VAT_RATE } from "@/lib/vat";
import { ensureClients } from "@/lib/db/clients-sync";
import { getDb } from "@/lib/mongodb";
import { listOrganizationMembers } from "@/lib/users";
import { createUploadToken } from "@/lib/upload-token";
import {
  BETTERMENT_LEVY,
  bettermentStageNames,
  caseProgress,
  COLLECTION_STAGE,
  COLLECTION_STATUS,
  isInCollection,
  COMPLETED_STAGE,
  caseStatuses,
  caseTypes,
  clientStatuses,
  eventTypes,
  NEW_CASE_STATUS,
  NEW_CASE_TYPE,
  type CaseStatus,
  type ClientStatus,
  type EventVisibility,
  type UploadTarget,
  paymentMethods,
  POST_DATED_CHEQUE,
  type PaymentMethod,
} from "@/lib/types";

function text(form: FormData, key: string) {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
}

function date(form: FormData, key: string) {
  const value = text(form, key);
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function number(form: FormData, key: string, fallback = 0) {
  const parsed = Number(text(form, key));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function oneOf<T extends string>(form: FormData, key: string, allowed: T[], fallback: T): T {
  const value = text(form, key) as T;
  return allowed.includes(value) ? value : fallback;
}

// Shared by quotes and cases - matches the columns of the office's existing
// quotes spreadsheet (גוש/חלקה/תת חלקה/עיר/תיאור/...).
function propertyDetails(form: FormData) {
  return {
    block: text(form, "block"),
    parcel: text(form, "parcel"),
    subParcel: text(form, "subParcel"),
    city: text(form, "city"),
    description: text(form, "description"),
    clientEmail: text(form, "clientEmail"),
    clientPhone: text(form, "clientPhone"),
    notes: text(form, "notes"),
    feeNote: text(form, "feeNote"),
    extraProperties: extraProperties(form),
  };
}

// The further properties typed in the form's "נכסים נוספים" rows (ExtraPropertiesFields); empty rows are dropped.
function extraProperties(form: FormData) {
  const column = (key: string) => form.getAll(key).map((v) => (typeof v === "string" ? v.trim().slice(0, 120) : ""));
  const blocks = column("extraBlock");
  const parcels = column("extraParcel");
  const subParcels = column("extraSubParcel");
  const addresses = column("extraAddress");
  const cities = column("extraCity");
  return blocks
    .map((block, i) => ({
      block,
      parcel: parcels[i] ?? "",
      subParcel: subParcels[i] ?? "",
      address: addresses[i] ?? "",
      city: cities[i] ?? "",
    }))
    .filter((p) => p.block || p.parcel || p.subParcel || p.address || p.city)
    .slice(0, 50);
}

function refresh() {
  revalidatePath("/dashboard", "layout");
}

/**
 * Validates the chosen appraisal type against the office's list. A partner may
 * pick "new type" and type a name, which is saved so it joins the list for
 * everyone; anyone else posting that value just gets "אחר".
 */
async function resolveCaseType(ownerId: string, form: FormData, canAdd: boolean): Promise<string> {
  const available = await loadCaseTypes(ownerId);
  const chosen = text(form, "type");

  if (chosen === NEW_CASE_TYPE) {
    const name = text(form, "newType").slice(0, 60);
    if (!canAdd || !name) return "אחר";
    if (!available.includes(name)) await caseTypesRepo.insert(ownerId, { name });
    return name;
  }
  return available.includes(chosen) ? chosen : "אחר";
}

// Who handles a case: one partner and one employee, each chosen from the
// organization's own accounts (an id from anywhere else is ignored).
async function assignees(ownerId: string, form: FormData) {
  const members = await listOrganizationMembers(ownerId);
  const pick = (key: string, role: "partner" | "employee") => {
    const id = text(form, key);
    return members.some((m) => m.id === id && m.role === role) ? id : "";
  };
  return { partnerId: pick("partnerId", "partner"), employeeId: pick("employeeId", "employee") };
}

// The event's type: one of the known ones, or a new one the user typed (added for everybody).
async function resolveEventType(ownerId: string, form: FormData): Promise<string> {
  const fallback = "פגישת לקוח";
  const available = await loadEventTypes(ownerId);
  const chosen = text(form, "type");

  if (chosen === NEW_CASE_TYPE) {
    const name = text(form, "newType").slice(0, 60);
    if (!name) return fallback;
    if (!available.includes(name)) await eventTypesRepo.insert(ownerId, { name });
    return name;
  }
  return available.includes(chosen) ? chosen : fallback;
}

// ---- managing the types a partner added (the built-in ones can't be touched) ----

type TypeResult = { ok: true } | { ok: false; error: string };

async function renameCustomType(
  repo: typeof caseTypesRepo,
  builtIn: readonly string[],
  collections: string[],
  oldName: string,
  rawNewName: string,
): Promise<TypeResult> {
  const ownerId = await requirePartnerId();
  const newName = rawNewName.trim().slice(0, 60);
  if (!newName) return { ok: false, error: "יש להקליד שם" };
  if (newName === oldName) return { ok: true };

  const docs = await repo.list(ownerId);
  const doc = docs.find((d) => d.name === oldName);
  if (!doc) return { ok: false, error: "הסוג לא נמצא" };
  if (builtIn.includes(newName) || docs.some((d) => d.name === newName)) {
    return { ok: false, error: "כבר קיים סוג בשם הזה" };
  }

  await repo.update(ownerId, String(doc._id), { name: newName });
  // Everything that used the old name follows the rename.
  const db = await getDb();
  for (const collection of collections) {
    await db.collection(collection).updateMany({ ownerId, type: oldName }, { $set: { type: newName } });
  }
  refresh();
  return { ok: true };
}

async function deleteCustomType(
  repo: typeof caseTypesRepo,
  collections: string[],
  fallback: string,
  name: string,
): Promise<TypeResult> {
  const ownerId = await requirePartnerId();
  const doc = (await repo.list(ownerId)).find((d) => d.name === name);
  if (!doc) return { ok: false, error: "הסוג לא נמצא" };

  await repo.remove(ownerId, String(doc._id));
  // Records of the deleted type move to the fallback type rather than keeping a type nobody can pick.
  const db = await getDb();
  for (const collection of collections) {
    await db.collection(collection).updateMany({ ownerId, type: name }, { $set: { type: fallback } });
  }
  refresh();
  return { ok: true };
}

export async function renameEventType(oldName: string, newName: string): Promise<TypeResult> {
  return renameCustomType(eventTypesRepo, eventTypes, ["events"], oldName, newName);
}

export async function deleteEventType(name: string): Promise<TypeResult> {
  return deleteCustomType(eventTypesRepo, ["events"], "פגישת לקוח", name);
}

export async function renameCaseType(oldName: string, newName: string): Promise<TypeResult> {
  return renameCustomType(caseTypesRepo, caseTypes, ["cases", "quotes"], oldName, newName);
}

export async function deleteCaseType(name: string): Promise<TypeResult> {
  return deleteCustomType(caseTypesRepo, ["cases", "quotes"], "אחר", name);
}

// Today's calendar date in Israel, as midnight UTC, so the stored date (which
// is shown by its UTC date) doesn't slip a day for entries made after midnight.
function todayInIsrael() {
  const iso = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(new Date());
  return new Date(iso);
}

export async function createClient(form: FormData) {
  const ownerId = await requireOwnerId();
  const name = text(form, "name");
  if (!name) return;

  await clientsRepo.insert(ownerId, {
    name,
    phone: text(form, "phone"),
    email: text(form, "email"),
    propertyType: text(form, "propertyType"),
    status: oneOf<ClientStatus>(form, "status", clientStatuses, "ליד חדש"),
    notes: text(form, "notes"),
  });
  refresh();
}

// Deleting a client or a case is partners-only (employees don't see the button).
export async function deleteClient(id: string) {
  const ownerId = await requirePartnerId();
  await clientsRepo.remove(ownerId, id);
  refresh();
}

/**
 * Creates the case's OneDrive folder and stores its name and link on the case.
 * Best-effort during case creation (a case is fully usable without OneDrive),
 * so the reason for a failure is returned for callers that want to show it.
 */
async function attachOneDriveFolder(
  ownerId: string,
  caseId: string,
  caseNumber: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const accessToken = await getValidAccessToken(ownerId);
    if (!accessToken) return { ok: false, error: "OneDrive לא מחובר - חבר אותו בלשונית OneDrive" };
    // Named by the case number alone: short, unique and always a valid name.
    const folder = await createCaseFolder(accessToken, caseNumber);
    await casesRepo.update(ownerId, caseId, {
      oneDriveFolderId: folder.id,
      oneDriveFolderName: folder.name,
      oneDriveFolderUrl: folder.webUrl,
    });
    return { ok: true };
  } catch (err) {
    console.error("Failed to create OneDrive folder for case:", err);
    // The message carries only an HTTP status / Graph error code, never a token.
    return { ok: false, error: err instanceof Error ? err.message : "יצירת התיקייה נכשלה" };
  }
}

/** Retries a case's missing OneDrive folder. */
export async function retryCaseOneDriveFolder(
  caseId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ownerId = await requireOwnerId();
  const caseDoc = await casesRepo.get(ownerId, caseId);
  if (!caseDoc) return { ok: false, error: "התיק לא נמצא" };
  if (caseDoc.oneDriveFolderName) return { ok: true };

  const result = await attachOneDriveFolder(ownerId, caseId, caseDoc.caseNumber);
  if (result.ok) refresh();
  return result;
}

async function createCaseInternal(
  form: FormData,
  options?: { linkedQuoteId?: string },
): Promise<string | undefined> {
  const ownerId = await requireOwnerId();
  const clientName = text(form, "clientName");
  if (!clientName) return undefined;

  const address = text(form, "address");
  // Fee data is partners-only, so an employee can't set it even by posting
  // the field directly.
  const isPartner = (await currentRole()) === "partner";
  const [caseNumber, type, handlers] = await Promise.all([
    nextNumber(ownerId, "TA", new Date()),
    resolveCaseType(ownerId, form, isPartner),
    assignees(ownerId, form),
  ]);
  const isBettermentLevy = type === BETTERMENT_LEVY;
  const stage = oneOf(form, "bettermentStage", bettermentStageNames, bettermentStageNames[0]);

  // A new case waits for information (its progress follows the status); a betterment-levy
  // case is tracked by its stage instead.
  const status: CaseStatus = isBettermentLevy ? "בתהליך" : NEW_CASE_STATUS;
  const caseId = await casesRepo.insert(ownerId, {
    caseNumber,
    clientName,
    address,
    type,
    status,
    dueDate: date(form, "dueDate"),
    ...(isBettermentLevy
      ? {
          arbitratorRequestDate: date(form, "arbitratorRequestDate"),
          counterAppraisalDate: date(form, "counterAppraisalDate"),
        }
      : {}),
    progress: caseProgress({ type, status, bettermentStage: stage }),
    ...(isBettermentLevy ? { bettermentStage: stage } : {}),
    ...handlers,
    ...propertyDetails(form),
    ...(isPartner ? {} : { feeNote: "" }),
    ...(options?.linkedQuoteId ? { fromQuoteId: options.linkedQuoteId } : {}),
  });

  // The client joins the clients list (once, however many cases they have).
  await ensureClients(ownerId, [
    { name: clientName, phone: text(form, "clientPhone"), email: text(form, "clientEmail") },
  ]).catch((err) => console.error("Failed to add the client of a new case:", err));

  await attachOneDriveFolder(ownerId, caseId, caseNumber);
  refresh();
  return caseId;
}

export async function createCase(form: FormData): Promise<void> {
  await createCaseInternal(form);
}

export async function updateCaseProgress(id: string, form: FormData) {
  const ownerId = await requireOwnerId();
  const caseDoc = await casesRepo.get(ownerId, id);
  if (!caseDoc) return;

  const isBettermentLevy = caseDoc.type === BETTERMENT_LEVY;
  const storedStage = caseDoc.bettermentStage ?? bettermentStageNames[0];
  let stage = oneOf(form, "bettermentStage", bettermentStageNames, storedStage);
  let status = oneOf<CaseStatus>(form, "status", caseStatuses, "בתהליך");

  // A betterment-levy case goes to collection, or is finished, when either its stage or its status
  // says so (whichever one the user just changed); collection puts it on the billing tab.
  if (isBettermentLevy) {
    for (const [stageName, statusName] of [
      [COLLECTION_STAGE, COLLECTION_STATUS],
      [COMPLETED_STAGE, "הושלם"],
    ] as const) {
      if (stage === stageName && storedStage !== stageName) status = statusName;
      else if (status === statusName && caseDoc.status !== statusName) stage = stageName;
    }
  }

  await casesRepo.update(ownerId, id, {
    status,
    ...(await assignees(ownerId, form)),
    dueDate: date(form, "dueDate"),
    // The stage (betterment levy) or the status (every other case) sets the progress.
    progress: caseProgress({ type: caseDoc.type, status, bettermentStage: stage }),
    ...(isBettermentLevy
      ? {
          bettermentStage: stage,
          arbitratorRequestDate: date(form, "arbitratorRequestDate"),
          counterAppraisalDate: date(form, "counterAppraisalDate"),
        }
      : {}),
  });
  refresh();
}

/** From the billing tab: the fee of a case in collection was collected, so the case is completed. */
export async function completeCollection(id: string) {
  const ownerId = await requirePartnerId();
  const caseDoc = await casesRepo.get(ownerId, id);
  if (!caseDoc || !isInCollection(caseDoc)) return;
  const isBettermentLevy = caseDoc.type === BETTERMENT_LEVY;
  const stage = isBettermentLevy ? COMPLETED_STAGE : caseDoc.bettermentStage;
  await casesRepo.update(ownerId, id, {
    status: "הושלם",
    progress: caseProgress({ type: caseDoc.type, status: "הושלם", bettermentStage: stage }),
    ...(isBettermentLevy ? { bettermentStage: stage } : {}),
  });
  refresh();
}

export async function deleteCase(id: string) {
  const ownerId = await requirePartnerId();
  await casesRepo.remove(ownerId, id);
  refresh();
}

type EventResult = { ok: true } | { ok: false; error: string };

/**
 * The event form's day and times, as the office's wall clock in UTC fields (see the calendar notes):
 * date (YYYY-MM-DD), startTime/endTime (HH:MM) or allDay. The end is optional and must follow the start.
 */
type EventTimes = { start: Date; end: Date | null; allDay: boolean; repeat: "weekly" | null; repeatUntil: Date | null };

function eventTimes(form: FormData): EventTimes | { error: string } {
  const times = eventClock(form);
  if ("error" in times) return times;
  // "חוזר כל שבוע": the same weekday and time every week from the event's day, until an optional last day.
  if (form.get("repeatWeekly") !== "on") return { ...times, repeat: null, repeatUntil: null };
  const until = text(form, "repeatUntil");
  if (until && !/^\d{4}-\d{2}-\d{2}$/.test(until)) return { error: "תאריך הסיום של החזרה לא תקין" };
  if (until && until < text(form, "date")) return { error: "תאריך הסיום של החזרה צריך להיות אחרי תאריך הפגישה" };
  return { ...times, repeat: "weekly", repeatUntil: until ? new Date(`${until}T00:00:00Z`) : null };
}

function eventClock(form: FormData): { start: Date; end: Date | null; allDay: boolean } | { error: string } {
  const day = text(form, "date");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { error: "חסר תאריך" };
  const allDay = form.get("allDay") === "on";
  if (allDay) return { start: new Date(`${day}T00:00:00Z`), end: null, allDay };
  const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
  const from = text(form, "startTime");
  const to = text(form, "endTime");
  if (!clock.test(from)) return { error: "חסרה שעת התחלה" };
  if (to && !clock.test(to)) return { error: "שעת הסיום לא תקינה" };
  if (to && to <= from) return { error: "שעת הסיום צריכה להיות אחרי שעת ההתחלה" };
  const start = new Date(`${day}T${from}:00Z`);
  return Number.isNaN(start.getTime())
    ? { error: "התאריך לא תקין" }
    : { start, end: to ? new Date(`${day}T${to}:00Z`) : null, allDay };
}

export async function createEvent(form: FormData): Promise<EventResult> {
  const ownerId = await requireOwnerId();
  const [userId, role] = await Promise.all([currentUserId(), currentRole()]);
  const title = text(form, "title");
  if (!title) return { ok: false, error: "חסר נושא" };
  const times = eventTimes(form);
  if ("error" in times) return { ok: false, error: times.error };

  // Link to a case only if it really belongs to this organization.
  const linkedCaseId = text(form, "caseId");
  const linkedCase = linkedCaseId ? await casesRepo.get(ownerId, linkedCaseId) : null;

  // A partner chooses who sees the event; an employee's events are shared with everyone.
  const visibility: EventVisibility =
    role === "partner" ? oneOf<EventVisibility>(form, "visibility", ["all", "partners", "private"], "all") : "all";

  await eventsRepo.insert(ownerId, {
    title,
    start: times.start,
    ...(times.end ? { end: times.end } : {}),
    createdBy: userId,
    visibility,
    ...(times.allDay ? { allDay: true } : {}),
    ...(times.repeat ? { repeat: times.repeat, ...(times.repeatUntil ? { repeatUntil: times.repeatUntil } : {}) } : {}),
    location: text(form, "location"),
    type: await resolveEventType(ownerId, form),
    ...(linkedCase ? { caseId: linkedCaseId } : {}),
  });
  // Mirror it to the Outlook calendar right away (a failure is shown on the calendar page).
  await syncCalendar(ownerId, { force: true }).catch(() => undefined);
  refresh();
  return { ok: true };
}

/** Changes any detail of an event one can see (as for deleting). Only a partner may change who sees it. */
export async function updateEvent(id: string, form: FormData): Promise<EventResult> {
  const ownerId = await requireOwnerId();
  const [userId, role] = await Promise.all([currentUserId(), currentRole()]);
  const event = await eventsRepo.get(ownerId, id);
  if (!event || !canSeeEvent(toEvent(event), { id: userId, role })) {
    return { ok: false, error: "האירוע לא נמצא (ייתכן שנמחק)" };
  }
  const title = text(form, "title");
  if (!title) return { ok: false, error: "חסר נושא" };
  const times = eventTimes(form);
  if ("error" in times) return { ok: false, error: times.error };

  const linkedCaseId = text(form, "caseId");
  const linkedCase = linkedCaseId ? await casesRepo.get(ownerId, linkedCaseId) : null;

  await eventsRepo.update(ownerId, id, {
    title,
    start: times.start,
    end: times.end,
    allDay: times.allDay,
    repeat: times.repeat,
    repeatUntil: times.repeatUntil,
    location: text(form, "location"),
    type: await resolveEventType(ownerId, form),
    caseId: linkedCase ? linkedCaseId : null,
    ...(role === "partner"
      ? { visibility: oneOf<EventVisibility>(form, "visibility", ["all", "partners", "private"], event.visibility ?? "all") }
      : {}),
  });
  await syncCalendar(ownerId, { force: true }).catch(() => undefined);
  refresh();
  return { ok: true };
}

export async function deleteEvent(id: string) {
  const ownerId = await requireOwnerId();
  const [userId, role] = await Promise.all([currentUserId(), currentRole()]);
  // Only an event one can see can be deleted (a private one by its creator alone).
  const event = await eventsRepo.get(ownerId, id);
  if (!event || !canSeeEvent(toEvent(event), { id: userId, role })) return;
  await deleteOutlookTwin(ownerId, id);
  await eventsRepo.remove(ownerId, id);
  refresh();
}

/**
 * Creates the person's own Apple Calendar subscription link, or replaces it (the old link stops
 * working). It shows what they see on the calendar page, so employees may use it too.
 */
export async function rotateCalendarFeed() {
  const ownerId = await requireOwnerId();
  await rotateFeedToken(await currentUserId(), ownerId);
  refresh();
}

/** Unlinks the Outlook calendar. Events stay here; the "TA-Estate" calendar in Outlook is left as it is. */
export async function disconnectCalendarSync() {
  const ownerId = await requireOwnerId();
  await removeCalendarConnection(ownerId);
  refresh();
}

// The office's OneDrive is shared by everyone, so only a partner may unlink it.
export async function disconnectOneDrive() {
  const ownerId = await requirePartnerId();
  await disconnectOneDriveConnection(ownerId);
  refresh();
}

const QUOTES_FOLDER = "הצעות מחיר";
const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/**
 * Opens a OneDrive upload for the signed quote: the browser sends the file in
 * chunks to /api/onedrive/upload and it lands in the partners-only quotes
 * folder. Returns errors as data because production masks a thrown
 * server-action error.
 */
export async function startOneDriveUpload(
  target: UploadTarget,
  fileName: string,
  contentType: string,
  size: number,
): Promise<{ ok: true; token: string } | { ok: false; error: string }> {
  // The signed quote belongs to the partners-only quotes tab.
  const ownerId = await requirePartnerId();
  if (!Number.isInteger(size) || size <= 0) return { ok: false, error: "הקובץ ריק" };

  try {
    const accessToken = await getValidAccessToken(ownerId);
    if (!accessToken) return { ok: false, error: "OneDrive לא מחובר - חבר אותו בלשונית OneDrive" };

    const quote = await quotesRepo.get(ownerId, target.quoteId);
    if (!quote) return { ok: false, error: "ההצעה לא נמצאה" };
    // Quote files stay in the partners-only quotes folder, never in the case folder.
    const parent: UploadParent = { appFolderName: QUOTES_FOLDER };

    const uploadUrl = await createUploadSession(accessToken, parent, fileName);
    return {
      ok: true,
      token: createUploadToken({
        uploadUrl,
        ownerId,
        target,
        size,
        contentType: contentType || "application/octet-stream",
      }),
    };
  } catch (err) {
    console.error("Failed to start OneDrive upload:", err);
    return { ok: false, error: "פתיחת ההעלאה ל-OneDrive נכשלה, נסה שוב" };
  }
}

// The fee fields shared by the quote form and the case's fee page (see FeeStructureFields):
// the amount before and after VAT (either one is enough), and the share of each payment.
function parseFeeForm(form: FormData) {
  let exVat = Math.max(0, number(form, "amountExVat"));
  let inclVat = Math.max(0, number(form, "amountInclVat"));
  if (exVat <= 0 && inclVat > 0) exVat = removeVat(inclVat);
  else if (inclVat <= 0 && exVat > 0) inclVat = addVat(exVat);

  const typed = form.getAll("installmentPercent").map((v) => Number(v));
  const percents = normalizePercents(typed, number(form, "installmentCount", typed.length || 1));
  const feePercent = text(form, "feePercent")
    ? Math.min(100, Math.max(0, number(form, "feePercent")))
    : null;
  return { exVat, inclVat, percents, feePercent };
}

// What the quote form posts (new or edited): its details and fee, with the fee's text for the letter.
async function quoteFields(ownerId: string, form: FormData) {
  const type = await resolveCaseType(ownerId, form, true);
  const fee = parseFeeForm(form);
  // The reduction percent exists only for a betterment levy.
  const feePercent = type === BETTERMENT_LEVY ? fee.feePercent : null;
  return {
    clientName: text(form, "clientName"),
    address: text(form, "address"),
    type,
    amount: fee.exVat,
    amountInclVat: fee.inclVat,
    installments: fee.percents,
    feePercent,
    ...propertyDetails(form),
    // The fee as written in the letter and shown on the case card, built from the fields above.
    feeNote: quoteFeeText({
      amount: fee.exVat,
      amountInclVat: fee.inclVat,
      installments: fee.percents,
      feePercent,
      isBettermentLevy: type === BETTERMENT_LEVY,
    }),
  };
}

export async function createQuote(form: FormData) {
  const ownerId = await requirePartnerId();
  if (!text(form, "clientName")) return;

  const quoteNumber = await nextNumber(ownerId, "Q", new Date());
  await quotesRepo.insert(ownerId, {
    quoteNumber,
    date: todayInIsrael(),
    status: "ממתין לאישור",
    ...(await quoteFields(ownerId, form)),
  });
  refresh();
}

/**
 * Saves changes to a quote's details and fee (its number, date and status stay). A letter already made
 * in Word is not rewritten by itself - the card offers to make it again from the new details. A case
 * already opened from the quote keeps its own details (its fee is edited on the fee page).
 */
export async function updateQuote(id: string, form: FormData) {
  const ownerId = await requirePartnerId();
  if (!text(form, "clientName")) return;
  const quote = await quotesRepo.get(ownerId, id);
  if (!quote) return;

  await quotesRepo.update(ownerId, id, {
    ...(await quoteFields(ownerId, form)),
    ...(quote.wordFileUrl ? { wordFileStale: true } : {}),
  });
  refresh();
}

export async function deleteQuote(id: string) {
  const ownerId = await requirePartnerId();
  // Files already saved to OneDrive stay there - only the quote record goes.
  await quotesRepo.remove(ownerId, id);
  refresh();
}

export async function rejectQuote(id: string) {
  const ownerId = await requirePartnerId();
  await quotesRepo.update(ownerId, id, { status: "נדחתה" });
  refresh();
}

function quoteWordFileName(quote: { quoteNumber: string; clientName: string }) {
  return `${sanitizeFolderName(`${quote.quoteNumber} - ${quote.clientName}`)}.docx`;
}

/**
 * Fills the office's Word template with the quote's details, saves it into the
 * "הצעות מחיר" folder in OneDrive and remembers the link. Returns the error
 * as data: production masks a thrown server-action error, which would leave
 * the user with no explanation.
 */
export async function createQuoteDocument(
  quoteId: string,
  remake = false,
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const ownerId = await requirePartnerId();
  const quote = await quotesRepo.get(ownerId, quoteId);
  if (!quote) return { ok: false, error: "ההצעה לא נמצאה" };
  // An existing letter is only made again on request (after the quote was edited).
  if (quote.wordFileUrl && !remake) return { ok: true, url: quote.wordFileUrl };

  try {
    const accessToken = await getValidAccessToken(ownerId);
    if (!accessToken) return { ok: false, error: "OneDrive לא מחובר - חבר אותו בלשונית OneDrive" };

    const dates = formatQuoteDates(quote.date ?? todayInIsrael());
    const bytes = await buildQuoteDocx({
      ...dates,
      reference: quote.quoteNumber,
      client: quote.clientName,
      subject: quote.description || quote.type,
      parcel: formatParcel(quote.block ?? "", quote.parcel ?? "", quote.subParcel ?? ""),
      address: [quote.address, quote.city].filter(Boolean).join(", "),
      properties: propertyLines(toQuote(quote)),
      work: quote.description || quote.type,
      fee:
        quote.feeNote ||
        quoteFeeText({
          amount: quote.amount,
          amountInclVat: quote.amountInclVat ?? addVat(quote.amount),
          installments: quote.installments?.length ? quote.installments : [50, 50],
          feePercent: quote.feePercent ?? null,
          isBettermentLevy: quote.type === BETTERMENT_LEVY,
        }),
    });

    const parent: UploadParent = { appFolderName: QUOTES_FOLDER };
    const file = await uploadSmallFile(
      accessToken,
      parent,
      quoteWordFileName(quote),
      bytes,
      DOCX_TYPE,
    );
    await quotesRepo.update(ownerId, quoteId, { wordFileUrl: file.webUrl, wordFileId: file.id, wordFileStale: false });
    refresh();
    return { ok: true, url: file.webUrl };
  } catch (err) {
    console.error("Failed to create quote document:", err);
    return { ok: false, error: "יצירת הקובץ ב-OneDrive נכשלה, נסה שוב" };
  }
}

/** The link that opens the quote's Word file in the Word desktop app. */
export async function getQuoteWordUri(
  quoteId: string,
): Promise<{ ok: true; uri: string } | { ok: false; error: string }> {
  const ownerId = await requirePartnerId();
  const quote = await quotesRepo.get(ownerId, quoteId);
  if (!quote?.wordFileUrl) return { ok: false, error: "הקובץ לא נמצא" };

  try {
    const accessToken = await getValidAccessToken(ownerId);
    if (!accessToken) return { ok: false, error: "OneDrive לא מחובר - חבר אותו בלשונית OneDrive" };

    // The letter lives in the quotes folder.
    const item = await getAppFolderFile(accessToken, [QUOTES_FOLDER], quoteWordFileName(quote));
    return { ok: true, uri: wordDesktopUri(item) };
  } catch (err) {
    console.error("Failed to build the Word link:", err);
    // The reason carries only an HTTP status / Graph error code, never a token.
    const reason = err instanceof Error ? err.message : "";
    return { ok: false, error: `לא הצלחנו לפתוח ב-Word${reason ? ` (${reason})` : ""}` };
  }
}

/**
 * Approval is the pipeline's hinge: the quote is marked approved and, in the
 * same step, a job (case) is created for it with its own auto-numbered
 * folder - this is what "quotes -> jobs" means end to end.
 */
export async function approveQuote(quoteId: string) {
  const ownerId = await requirePartnerId();
  const quote = await quotesRepo.get(ownerId, quoteId);
  // A case can be opened as soon as the quote exists; the signed quote may be uploaded later.
  if (!quote || quote.linkedCaseId) return;

  // Claimed atomically, so a double click (or two partners at once) opens one case, not two.
  const claimed = await (await getDb()).collection("quotes").findOneAndUpdate(
    { _id: quote._id, ownerId, status: "ממתין לאישור", linkedCaseId: { $exists: false } },
    { $set: { status: "אושרה", updatedAt: new Date() } },
  );
  if (!claimed) return;

  const caseForm = new FormData();
  caseForm.set("clientName", quote.clientName);
  caseForm.set("address", quote.address);
  caseForm.set("type", quote.type);
  caseForm.set("block", quote.block ?? "");
  caseForm.set("parcel", quote.parcel ?? "");
  caseForm.set("subParcel", quote.subParcel ?? "");
  caseForm.set("city", quote.city ?? "");
  caseForm.set("description", quote.description ?? "");
  caseForm.set("clientEmail", quote.clientEmail ?? "");
  caseForm.set("clientPhone", quote.clientPhone ?? "");
  caseForm.set("notes", quote.notes ?? "");
  caseForm.set("feeNote", quote.feeNote ?? "");
  for (const p of quote.extraProperties ?? []) {
    caseForm.append("extraBlock", p.block);
    caseForm.append("extraParcel", p.parcel);
    caseForm.append("extraSubParcel", p.subParcel);
    caseForm.append("extraAddress", p.address);
    caseForm.append("extraCity", p.city);
  }
  let caseId: string | undefined;
  try {
    caseId = await createCaseInternal(caseForm, { linkedQuoteId: quoteId });
  } catch (err) {
    // The case could not be opened: the quote goes back to waiting, so it can be approved again.
    console.error("Failed to open the case of an approved quote:", err);
    await quotesRepo.update(ownerId, quoteId, { status: "ממתין לאישור" });
    refresh();
    return;
  }

  // The first fee stage becomes due as soon as the case is opened, so the case
  // starts with its fee structure (editable on the fee page).
  const isBettermentLevy = quote.type === BETTERMENT_LEVY;
  if (caseId && (quote.amount > 0 || (isBettermentLevy && quote.feePercent))) {
    await casesRepo.update(ownerId, caseId, {
      fee: feeFromQuote({
        amountInclVat: quote.amountInclVat ?? addVat(quote.amount),
        installments: quote.installments?.length ? quote.installments : [50, 50],
        feePercent: quote.feePercent ?? null,
        isBettermentLevy,
      }),
    });
  }

  if (caseId) await quotesRepo.update(ownerId, quoteId, { linkedCaseId: caseId });
  refresh();
}

// Transaction statements are partners-only and live outside "מסמכי תיקים" (which employees get),
// next to "הצעות מחיר", so only the partners - who get the whole app folder - can reach them.
const TRANSACTIONS_FOLDER = "חשבונות עסקה";

type StatementResult = { ok: true; url: string; number: number } | { ok: false; error: string };
type CaseRecord = NonNullable<Awaited<ReturnType<typeof casesRepo.get>>>;

// Builds a case's next statement (numbered per case), saves it as "<case number> - חשבון עסקה <n>.docx"
// in the partners-only folder and remembers it on the case. Errors come back as data.
async function saveStatement(
  ownerId: string,
  caseDoc: CaseRecord,
  total: number,
  build: (letter: {
    hebrewDate: string;
    date: string;
    reference: string;
    number: string;
    client: string;
    subject: string;
    parcel: string;
    address: string;
    properties: string[];
  }) => Promise<Uint8Array>,
  extra: Record<string, unknown> = {},
): Promise<StatementResult> {
  try {
    const accessToken = await getValidAccessToken(ownerId);
    if (!accessToken) return { ok: false, error: "OneDrive לא מחובר - חבר אותו בלשונית OneDrive" };

    const number = (caseDoc.transactionStatements ?? []).reduce((max, t) => Math.max(max, t.number), 0) + 1;
    const caseFolder = sanitizeFolderName(caseDoc.caseNumber);
    const today = todayInIsrael();
    const bytes = await build({
      ...formatQuoteDates(today),
      reference: caseDoc.caseNumber,
      number: `${caseFolder}/${number}`,
      client: caseDoc.clientName,
      subject: caseDoc.description || caseDoc.type,
      parcel: formatParcel(caseDoc.block ?? "", caseDoc.parcel ?? "", caseDoc.subParcel ?? ""),
      address: [caseDoc.address, caseDoc.city].filter(Boolean).join(", "),
      properties: propertyLines(toCase(caseDoc)),
    });

    const fileName = `${caseFolder} - חשבון עסקה ${number}.docx`;
    const file = await uploadSmallFile(accessToken, { appFolderName: TRANSACTIONS_FOLDER }, fileName, bytes, DOCX_TYPE);
    const id = String(caseDoc._id);
    await casesRepo.push(ownerId, id, "transactionStatements", {
      number,
      date: today,
      amount: total,
      fileName: file.name,
      webUrl: file.webUrl,
    });
    if (Object.keys(extra).length) await casesRepo.update(ownerId, id, extra);
    refresh();
    return { ok: true, url: file.webUrl, number };
  } catch (err) {
    console.error("Failed to create a transaction statement:", err);
    // The reason carries only an HTTP status / Graph error code, never a token.
    const reason = err instanceof Error ? err.message : "";
    return { ok: false, error: `הפקת חשבון העסקה נכשלה${reason ? ` (${reason.slice(0, 160)})` : ""}` };
  }
}

/**
 * Produces a transaction statement (חשבון עסקה) for what can be collected on a case now: a Word file
 * on the office's letterhead listing the due, unpaid payments.
 */
export async function createTransactionStatement(caseId: string): Promise<StatementResult> {
  const ownerId = await requirePartnerId();
  const caseDoc = await casesRepo.get(ownerId, caseId);
  if (!caseDoc) return { ok: false, error: "התיק לא נמצא" };

  const view = toCase(caseDoc);
  const lines = collectableLines(view.fee, feeStageOf(view));
  const total = Math.round(lines.reduce((sum, l) => sum + l.amount, 0) * 100) / 100;
  if (total <= 0) return { ok: false, error: "אין כרגע סכום לגבייה בתיק הזה" };

  const totalExVat = removeVat(total);
  return saveStatement(ownerId, caseDoc, total, (letter) =>
    buildTransactionDocx({
      ...letter,
      caseNumber: caseDoc.caseNumber,
      lines,
      totalExVat,
      vat: Math.round((total - totalExVat) * 100) / 100,
      total,
      vatPercent: Math.round(VAT_RATE * 100),
    }),
  );
}

const limited = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const amount = (value: unknown) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 1e10) : 0;
};

/**
 * The closing statement of a betterment-levy case (גמר חשבון), laid out like the office's own example:
 * per unit, the committee's levy against the arbitrator's, the saving, the fee on it less the payment
 * made when the case was opened, plus VAT. What was typed is kept on the case for the next time.
 */
export async function createBettermentStatement(
  caseId: string,
  raw: BettermentStatementInput,
): Promise<StatementResult> {
  const ownerId = await requirePartnerId();
  const caseDoc = await casesRepo.get(ownerId, caseId);
  if (!caseDoc) return { ok: false, error: "התיק לא נמצא" };
  if (caseDoc.type !== BETTERMENT_LEVY) return { ok: false, error: "גמר חשבון מיועד לתיקי היטל השבחה" };

  const input: BettermentStatementInput = {
    attention: limited(raw?.attention, 120),
    feePercent: Math.min(100, amount(raw?.feePercent)),
    offset: amount(raw?.offset),
    units: (Array.isArray(raw?.units) ? raw.units : [])
      .slice(0, 40)
      .map((u) => ({
        address: limited(u?.address, 80),
        unit: limited(u?.unit, 30),
        plan: limited(u?.plan, 60),
        date: limited(u?.date, 30),
        committee: amount(u?.committee),
        committeeIndexed: amount(u?.committeeIndexed),
        arbitrator: amount(u?.arbitrator),
        arbitratorIndexed: amount(u?.arbitratorIndexed),
      }))
      .filter((u) => u.committee || u.committeeIndexed || u.arbitrator || u.arbitratorIndexed),
  };
  if (input.units.length === 0) return { ok: false, error: "יש למלא לפחות יחידה אחת עם סכומי ההיטל" };
  if (input.feePercent <= 0) return { ok: false, error: "יש למלא את אחוז שכר הטרחה מהחיסכון" };
  const { total } = bettermentTotals(input);
  if (total <= 0) return { ok: false, error: "הסכום לתשלום יוצא אפס או פחות - בדוק את הסכומים ואת הקיזוז" };

  return saveStatement(
    ownerId,
    caseDoc,
    total,
    (letter) => buildBettermentDocx({ ...letter, subject: "גמר חשבון" }, input),
    { bettermentStatementInput: input },
  );
}

/** The link that opens a case's transaction statement in the Word desktop app. */
export async function getTransactionStatementWordUri(
  caseId: string,
  number: number,
): Promise<{ ok: true; uri: string } | { ok: false; error: string }> {
  const ownerId = await requirePartnerId();
  const caseDoc = await casesRepo.get(ownerId, caseId);
  const statement = caseDoc?.transactionStatements?.find((t) => t.number === number);
  if (!statement) return { ok: false, error: "הקובץ לא נמצא" };

  try {
    const accessToken = await getValidAccessToken(ownerId);
    if (!accessToken) return { ok: false, error: "OneDrive לא מחובר - חבר אותו בלשונית OneDrive" };
    const item = await getAppFolderFile(accessToken, [TRANSACTIONS_FOLDER], statement.fileName);
    return { ok: true, uri: wordDesktopUri(item) };
  } catch (err) {
    console.error("Failed to build the Word link of a transaction statement:", err);
    const reason = err instanceof Error ? err.message : "";
    return { ok: false, error: `לא הצלחנו לפתוח ב-Word${reason ? ` (${reason})` : ""}` };
  }
}

// Fee data (שכר טרחה) is partners-only - requirePartnerId rejects an
// employee account even if it somehow reaches this action directly.
export async function setCaseFee(caseId: string, form: FormData) {
  const ownerId = await requirePartnerId();
  const caseDoc = await casesRepo.get(ownerId, caseId);
  if (!caseDoc) return;
  const payments = caseDoc.fee?.payments ?? [];
  const isBettermentLevy = caseDoc.type === BETTERMENT_LEVY;

  const { inclVat, percents, feePercent } = parseFeeForm(form);
  const installments = buildInstallments(inclVat, percents);

  await casesRepo.update(ownerId, caseId, {
    fee: {
      installments,
      baseAmount: installments[0]?.amount ?? 0,
      finalAmount: installments.length > 1 ? (installments[installments.length - 1]?.amount ?? 0) : 0,
      // A share of the reduction exists only for a betterment levy.
      successPercentage: isBettermentLevy ? (feePercent ?? 0) : 0,
      successAmount: isBettermentLevy ? Math.max(0, number(form, "successAmount")) : 0,
      payments,
    },
  });
  refresh();
}

export async function addFeePayment(caseId: string, form: FormData) {
  const ownerId = await requirePartnerId();
  const amount = number(form, "amount");
  if (amount <= 0) return;

  const caseDoc = await casesRepo.get(ownerId, caseId);
  if (!caseDoc?.fee) return;

  // A post-dated cheque must say when it can be cashed; a cheque may carry its number.
  const method = oneOf<PaymentMethod>(form, "method", [...paymentMethods], "העברה בנקאית");
  const isCheque = method === "צ׳ק" || method === POST_DATED_CHEQUE;
  const chequeDate = method === POST_DATED_CHEQUE ? date(form, "chequeDate") : null;
  if (method === POST_DATED_CHEQUE && !chequeDate) return;

  const payments = [
    ...caseDoc.fee.payments,
    {
      amount,
      date: date(form, "date") ?? new Date(),
      note: text(form, "note"),
      method,
      ...(chequeDate ? { chequeDate } : {}),
      ...(isCheque && text(form, "chequeNumber") ? { chequeNumber: text(form, "chequeNumber").slice(0, 30) } : {}),
    },
  ];
  await casesRepo.update(ownerId, caseId, { fee: { ...caseDoc.fee, payments } });
  refresh();
}

export async function removeFeePayment(caseId: string, paymentIndex: number) {
  const ownerId = await requirePartnerId();
  const caseDoc = await casesRepo.get(ownerId, caseId);
  if (!caseDoc?.fee) return;

  const payments = caseDoc.fee.payments.filter((_, i) => i !== paymentIndex);
  await casesRepo.update(ownerId, caseId, { fee: { ...caseDoc.fee, payments } });
  refresh();
}

// Demo data is partners-only.
export async function loadDemoData() {
  const ownerId = await requirePartnerId();
  // Guard against a double click turning into two copies of everything.
  const existing = await clientsRepo.count(ownerId);
  if (existing > 0) return;

  await seedDemoData(ownerId);
  refresh();
}
