import { caseDeadlines } from "@/lib/deadlines";
import { occursOn } from "@/lib/calendar";
import { daysUntil, formatIsraelFullDate, toIsraelParts } from "@/lib/format";
import { feeTotals } from "@/lib/fees";
import { isWorkDone, POST_DATED_CHEQUE, type Alert, type CalendarEvent, type Case } from "@/lib/types";

const DEADLINE_WARNING_DAYS = 3;

/**
 * Alerts are never stored: they are recomputed from the current cases,
 * and events so they cannot drift out of sync with the data.
 */
export function deriveAlerts(
  {
    cases,
    events,
  }: { cases: Case[]; events: CalendarEvent[] },
  today = new Date(),
): Alert[] {
  const alerts: Alert[] = [];

  // A completed case whose fee isn't fully paid is waiting to be collected (partners only:
  // an employee's cases arrive without fee data, so this never fires for them).
  for (const item of cases) {
    if (item.status !== "הושלם" || !item.fee) continue;
    const { balanceDue } = feeTotals(item.fee, true);
    if (balanceDue <= 0) continue;
    alerts.push({
      id: `case-collect-${item.id}`,
      caseId: item.id,
      title: "תיק שהושלם ממתין לגבייה",
      description: `תיק ${item.caseNumber} (${item.clientName}) - יתרה לגבייה ${Math.round(balanceDue).toLocaleString("he-IL")} ₪`,
      severity: "בינונית",
      category: "תשלום",
    });
  }

  // A post-dated cheque is about to fall due, or just did: time to deposit it (from 3 days before to a week after;
  // partners only, as above).
  for (const item of cases) {
    for (const p of item.fee?.payments ?? []) {
      if (p.method !== POST_DATED_CHEQUE || !p.chequeDate) continue;
      const days = daysUntil(p.chequeDate, today);
      if (days === null || days > DEADLINE_WARNING_DAYS || days < -7) continue;
      alerts.push({
        id: `cheque-${item.id}-${p.chequeDate}-${p.amount}-${p.chequeNumber}`,
        caseId: item.id,
        title: days > 0 ? "צ׳ק דחוי מגיע לפירעון" : "צ׳ק דחוי להפקדה",
        description: `תיק ${item.caseNumber} (${item.clientName}) - ${Math.round(p.amount).toLocaleString("he-IL")} ₪${
          p.chequeNumber ? `, צ׳ק מס׳ ${p.chequeNumber}` : ""
        }, לפירעון ${formatIsraelFullDate(p.chequeDate)}${days > 0 ? ` (בעוד ${days} ימים)` : days === 0 ? " (היום)" : ""}`,
        severity: days <= 0 ? "גבוהה" : "בינונית",
        category: "תשלום",
      });
    }
  }

  for (const item of cases) {
    // A case in collection was delivered, so its deadlines no longer apply.
    if (isWorkDone(item)) continue;
    const days = daysUntil(item.dueDate, today);

    if (days !== null && days < 0) {
      alerts.push({
        id: `case-late-${item.id}`,
        caseId: item.id,
        title: "תיק עבר את מועד ההגשה",
        description: `תיק ${item.caseNumber} (${item.clientName}) היה אמור להיות מוגש לפני ${Math.abs(days)} ימים - נותרו ${100 - item.progress}% להשלמה`,
        severity: "גבוהה",
        category: "תיק",
      });
    } else if (days !== null && days <= DEADLINE_WARNING_DAYS) {
      alerts.push({
        id: `case-due-${item.id}`,
        caseId: item.id,
        title: "תיק מתקרב לדדליין",
        description: `תיק ${item.caseNumber} (${item.clientName}) להגשה ${days === 0 ? "היום" : `בעוד ${days} ימים`} - נותרו ${100 - item.progress}% להשלמה`,
        severity: days === 0 ? "גבוהה" : "בינונית",
        category: "תיק",
      });
    }

    // The statutory betterment-levy deadlines (the general due date is handled above).
    for (const deadline of caseDeadlines(item).filter((d) => d.key !== "due")) {
      const left = daysUntil(deadline.date, today);
      if (left === null || left > DEADLINE_WARNING_DAYS) continue;
      alerts.push({
        id: `case-${deadline.key}-${item.id}`,
        caseId: item.id,
        title: left < 0 ? "מועד חוקי בתיק עבר" : "מועד חוקי מתקרב",
        description: `תיק ${item.caseNumber} (${item.clientName}) - ${deadline.label}: ${
          left < 0 ? `עבר לפני ${Math.abs(left)} ימים` : left === 0 ? "היום" : `בעוד ${left} ימים`
        }`,
        severity: left <= 0 ? "גבוהה" : "בינונית",
        category: "תיק",
      });
    }

    if (item.status === "ממתין למידע") {
      alerts.push({
        id: `case-waiting-${item.id}`,
        caseId: item.id,
        title: "תיק ממתין למידע",
        description: `תיק ${item.caseNumber} (${item.clientName}) ממתין למסמכים או מידע מהלקוח`,
        severity: "נמוכה",
        category: "תיק",
      });
    }
  }

  const todayDay = toIsraelParts(today).date;
  for (const event of events) {
    if (occursOn(event, todayDay)) {
      alerts.push({
        id: `event-today-${event.id}`,
        ...(event.caseId ? { caseId: event.caseId } : {}),
        title: "פגישה היום",
        description: `${event.title}${event.location ? ` · ${event.location}` : ""}`,
        severity: "בינונית",
        category: "פגישה",
      });
    }
  }

  // Next to the case's own summary (the alerts page), the description need not name the case again.
  const caseById = new Map(cases.map((c) => [c.id, c]));
  for (const alert of alerts) {
    const c = alert.caseId ? caseById.get(alert.caseId) : undefined;
    const opening = c ? `תיק ${c.caseNumber} (${c.clientName})` : "";
    if (opening && alert.description.startsWith(opening)) {
      alert.caseNote = alert.description.slice(opening.length).replace(/^\s*-\s*/, "").trim();
    }
  }

  const order = { גבוהה: 0, בינונית: 1, נמוכה: 2 } as const;
  return alerts.sort((a, b) => order[a.severity] - order[b.severity]);
}
