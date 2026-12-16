import type { BettermentStatementInput } from "@/lib/betterment-statement";

export type ClientStatus = "פעיל" | "ליד חדש" | "סגור";
export type CaseStatus = "ממתין למידע" | "בתהליך" | "נשלחה טיוטה" | "נשלח חתום" | "בגבייה" | "הושלם";
export type AlertSeverity = "גבוהה" | "בינונית" | "נמוכה";
// The built-in kinds plus any the office added (see loadEventTypes), so it is just a string.
export type EventType = string;
export type CaseType =
  | "שומה לצרכי מכירה"
  | "שומה לצרכי מימון/משכנתא"
  | "שומה לצרכי מיסוי"
  | "שומת ירושה"
  | "שומה לבית משפט/ליטיגציה"
  | "ייעוץ והשגה"
  | "היטל השבחה"
  | "אחר";
export type QuoteStatus = "ממתין לאישור" | "אושרה" | "נדחתה";
export type Role = "partner" | "employee";

export const clientStatuses: ClientStatus[] = ["פעיל", "ליד חדש", "סגור"];
// In the order a case moves through them. "דחוף" (urgent) was removed at the user's request; cases saved
// with it read as "בתהליך" (normalizeCaseStatus).
export const caseStatuses: CaseStatus[] = ["ממתין למידע", "בתהליך", "נשלחה טיוטה", "נשלח חתום", "בגבייה", "הושלם"];

export function normalizeCaseStatus(value: string): CaseStatus {
  return (caseStatuses as string[]).includes(value) ? (value as CaseStatus) : "בתהליך";
}

// The work was delivered and the fee is being collected: its last payment falls due and the case
// shows on the billing tab (see feeStageOf), until it is marked completed.
export const COLLECTION_STATUS: CaseStatus = "בגבייה";

// The signed appraisal was sent: for the office the work is finished and the case is in collection (user's rule),
// except in a betterment levy, whose own stages ("נשלח חתום, ממתין לדיון"...) go on to a hearing and keep their deadlines.
export const SIGNED_STATUS: CaseStatus = "נשלח חתום";

/** The appraisal itself is finished (signed and sent, in collection or completed): no more deadlines for it. */
export function isWorkDone(c: { status: CaseStatus; type?: string }) {
  if (c.status === "הושלם" || c.status === COLLECTION_STATUS) return true;
  return c.status === SIGNED_STATUS && c.type !== BETTERMENT_LEVY;
}

/** Finished but not yet marked completed: its fee is being collected (listed first on the billing tab). */
export const isInCollection = (c: { status: CaseStatus; type?: string }) => isWorkDone(c) && c.status !== "הושלם";

// Every case but a betterment levy: the status sets the progress, and a new case starts
// waiting for information (a betterment-levy case's progress follows its stage instead).
export const NEW_CASE_STATUS: CaseStatus = "ממתין למידע";
const statusProgress: Record<CaseStatus, number> = {
  "ממתין למידע": 10,
  בתהליך: 40,
  "נשלחה טיוטה": 70,
  "נשלח חתום": 85,
  בגבייה: 95,
  הושלם: 100,
};

export function caseProgress(c: { type: string; status: CaseStatus; bettermentStage?: string | null }) {
  return c.type === BETTERMENT_LEVY ? bettermentProgress(c.bettermentStage ?? "") : (statusProgress[c.status] ?? 0);
}
export const MEDIATOR_REQUEST_DEADLINE = "יום אחרון לבקשת מינוי שמאי מכריע";
export const eventTypes: EventType[] = [
  "ביקור בנכס",
  "פגישת לקוח",
  "דיון",
  "הגשת שומה",
  "שיחת טלפון",
  MEDIATOR_REQUEST_DEADLINE,
];
export const caseTypes: CaseType[] = [
  "שומה לצרכי מכירה",
  "שומה לצרכי מימון/משכנתא",
  "שומה לצרכי מיסוי",
  "שומת ירושה",
  "שומה לבית משפט/ליטיגציה",
  "ייעוץ והשגה",
  "היטל השבחה",
  "אחר",
];

// A betterment-levy case has two statutory deadlines on top of the general due date.
export const BETTERMENT_LEVY: CaseType = "היטל השבחה";

// A betterment-levy case moves through fixed stages instead of a hand-typed
// percentage; the stage sets the progress. The first entry is the state before
// the first stage, so a freshly opened case doesn't start out "25% done".
export const bettermentStages = [
  { name: "טרם נשלחה טיוטה", progress: 0 },
  { name: "נשלחה טיוטה", progress: 25 },
  { name: "נשלח חתום, ממתין לדיון", progress: 50 },
  { name: "ממתין להחלטה", progress: 75 },
  { name: "בגבייה", progress: 90 },
  { name: "הושלם", progress: 100 },
] as const;

export const COMPLETED_STAGE = "הושלם";
export const COLLECTION_STAGE = "בגבייה";

export const bettermentStageNames: string[] = bettermentStages.map((s) => s.name);

export function bettermentProgress(stage: string) {
  return bettermentStages.find((s) => s.name === stage)?.progress ?? 0;
}
export const quoteStatuses: QuoteStatus[] = ["ממתין לאישור", "אושרה", "נדחתה"];

// The select's sentinel for "add a type that isn't in the list yet".
export const NEW_CASE_TYPE = "__new__";

export type Client = {
  id: string;
  name: string;
  phone: string;
  email: string;
  propertyType: string;
  status: ClientStatus;
  notes: string;
};

export type Attachment = {
  key: string; // the OneDrive item id
  fileName: string;
  size: number;
  contentType: string;
  uploadedAt: string;
  webUrl: string | null;
};

// Where an in-app upload lands: the signed quote, kept in the partners-only quotes folder.
export type UploadTarget = { kind: "quote"; quoteId: string };

// How a receipt was paid. A post-dated cheque (צ׳ק דחוי) also carries the day it can be cashed.
export const paymentMethods = ["העברה בנקאית", "צ׳ק", "צ׳ק דחוי", "מזומן", "כרטיס אשראי"] as const;
export type PaymentMethod = (typeof paymentMethods)[number];
export const POST_DATED_CHEQUE: PaymentMethod = "צ׳ק דחוי";

export type FeePayment = {
  amount: number;
  date: string; // when it was received
  note: string;
  method: PaymentMethod | null; // null for receipts recorded before the method was asked
  chequeDate: string | null; // a post-dated cheque's due date (פירעון)
  chequeNumber: string;
};

// The fee is collected in two stages: stage 1 (baseAmount) when the case is
// opened, stage 2 when it is completed. Stage 2 is a fixed amount (finalAmount,
// the second half of an ordinary fee) and/or a percentage of the reduction
// achieved (betterment levy).
// One payment of the fixed fee: its share of the fee (percent) and the amount, VAT included.
export type Installment = { percent: number; amount: number };

export type Fee = {
  // When present, the fixed fee is paid in these installments: the first when the case is
  // opened, the last when it is completed, any in between once the draft is sent. The
  // legacy two-stage fields below are used only by fees saved before installments existed.
  installments?: Installment[];
  baseAmount: number;
  finalAmount: number;
  successPercentage: number;
  successAmount: number;
  payments: FeePayment[];
};

// One more property a quote (and the case opened from it) covers, beside its main one.
export type PropertyLocation = {
  block: string;
  parcel: string;
  subParcel: string;
  address: string;
  city: string;
};

// The fields a quote and the job it becomes share, matching the columns of
// the office's existing quotes spreadsheet (גוש/חלקה/תת חלקה/עיר/תיאור/...).
export type PropertyDetails = {
  block: string; // גוש
  parcel: string; // חלקה
  subParcel: string; // תת חלקה
  city: string; // עיר
  description: string; // תיאור
  clientEmail: string; // מייל
  clientPhone: string; // טלפון
  notes: string; // הערות
  feeNote: string; // שכ"ט - a free-text summary, e.g. "10,000 ₪ + מע״מ"
  extraProperties: PropertyLocation[]; // further properties when the work covers more than one
};

// A transaction statement (חשבון עסקה) produced for a case: the Word file saved in the partners-only
// "חשבונות עסקה" folder in OneDrive. Numbered per case: TA-100-26 - חשבון עסקה 1, 2, ...
export type TransactionStatement = {
  number: number;
  date: string; // yyyy-mm-dd
  amount: number; // VAT included
  fileName: string;
  webUrl: string;
};

export type Case = PropertyDetails & {
  id: string;
  // When the case was opened (its quote approved, or opened by hand): the record's creation moment.
  openedAt: string | null;
  caseNumber: string;
  clientName: string;
  address: string;
  type: string;
  status: CaseStatus;
  dueDate: string | null;
  // היטל השבחה only: last day to ask for an arbitrator appraiser (מועד א׳)...
  arbitratorRequestDate: string | null;
  // ...and last day to file a counter-appraisal (מועד ב׳).
  counterAppraisalDate: string | null;
  bettermentStage: string | null; // היטל השבחה only: one of bettermentStages
  partnerId: string | null; // the partner handling the case
  employeeId: string | null; // the employee handling the case
  progress: number;
  oneDriveFolderUrl: string | null;
  oneDriveFolderName: string | null; // folder name under the app folder, used to address its files
  fromQuoteId: string | null;
  fee: Fee | null;
  transactionStatements: TransactionStatement[]; // partners only (empty for an employee)
  bettermentStatementInput: BettermentStatementInput | null; // the last closing statement's figures (partners only)
};

export type Quote = PropertyDetails & {
  id: string;
  quoteNumber: string;
  date: string | null; // תאריך ההצעה
  clientName: string;
  address: string;
  type: string;
  amount: number; // the fee before VAT
  amountInclVat: number; // the fee including VAT
  installments: number[]; // the share of the fee (percent) of each payment, adding up to 100
  feePercent: number | null; // אחוז שכ״ט מהפחתה (betterment levy only)
  wordFileUrl: string | null; // the quote letter (Word) created in OneDrive
  wordFileStale: boolean; // the quote was edited after its letter was made
  status: QuoteStatus;
  signedFile: Attachment | null;
  linkedCaseId: string | null;
};

export type AttendanceEntry = {
  id: string;
  userId: string;
  userName: string;
  clockIn: string;
  clockOut: string | null;
  // Hand changes, oldest first: who, when, why, and the times as they were before the change.
  edits: { at: string; byName: string; reason: string; clockIn: string; clockOut: string | null }[];
};

// Who sees an event: everyone in the office (the default, and every event saved before this existed),
// the partners only, or just the person who added it.
export type EventVisibility = "all" | "partners" | "private";

export type CalendarEvent = {
  id: string;
  createdBy: string | null; // the account that added it (null for events saved before this was recorded)
  visibility: EventVisibility;
  title: string;
  start: string;
  end: string | null; // when it ends (same day); null = an hour after the start
  location: string;
  type: EventType;
  caseId: string | null; // the case a hearing/meeting belongs to, if any
  allDay: boolean; // a whole-day entry (no time of day)
  repeat: "weekly" | null; // a weekly event takes place on its weekday every week, from its first day
  repeatUntil: string | null; // the last day of a weekly event (null = no end)
};

export type Alert = {
  id: string;
  title: string;
  description: string;
  severity: AlertSeverity;
  category: "תשלום" | "תיק" | "פגישה";
  caseId?: string; // the case it is about, shown with the case's summary on the alerts page
  caseNote?: string; // the description without its "תיק <number> (<client>)" opening, for beside that summary
};
