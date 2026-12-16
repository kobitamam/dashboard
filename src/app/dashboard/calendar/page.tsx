import Link from "next/link";
import { deleteEventType, renameEventType, rotateCalendarFeed } from "@/app/dashboard/actions";
import { NewEventButton, type EventFormOptions } from "@/components/EventDialog";
import { DataUnavailable } from "@/components/form";
import { Card, PageHeader } from "@/components/ui";
import TypeManager from "@/components/TypeManager";
import WeekCalendar from "@/components/WeekCalendar";
import {
  addDays,
  buildCalendarItems,
  type EventColor,
  israelNowMinutes,
  todayInIsraelDay,
  weekStartOf,
} from "@/lib/calendar";
import { getFeedToken } from "@/lib/db/calendar-feed";
import { currentRole, currentUserId, loadDashboardData, loadEventTypes, requireOwnerId } from "@/lib/db/queries";
import { listOrganizationMembers } from "@/lib/users";
import { requestOrigin } from "@/lib/origin";
import { eventTypes as builtInEventTypes } from "@/lib/types";

export default async function CalendarPage({
  searchParams,
}: {
  searchParams: Promise<{
    week?: string;
    weekend?: string;
  }>;
}) {
  const result = await loadDashboardData();
  if (!result.ok) return <DataUnavailable reason={result.reason} />;
  const { events, cases } = result.data;

  const params = await searchParams;
  const ownerId = await requireOwnerId();
  const [eventTypes, role, userId, members, origin] = await Promise.all([
    loadEventTypes(ownerId),
    currentRole(),
    currentUserId(),
    listOrganizationMembers(ownerId),
    requestOrigin(),
  ]);
  const feedToken = await getFeedToken(userId);

  // An event takes the colour of the partner who added it: the founding partner's (whose id is the
  // organization's) yellow, any other partner's pink; others keep the colour of their type.
  const partners = new Set(members.filter((m) => m.role === "partner").map((m) => m.id));
  const colorOf = (createdBy: string | null): EventColor | undefined =>
    !createdBy || !partners.has(createdBy) ? undefined : createdBy === ownerId ? "yellow" : "pink";

  // Meetings/hearings are stored; case deadlines are derived from the cases, so
  // the calendar can never drift out of sync with them.

  // A week starts on Sunday; Friday and Saturday are shown on request.
  const showWeekend = params.weekend === "1";
  const weekStart = weekStartOf(params.week);
  const days = Array.from({ length: showWeekend ? 7 : 5 }, (_, i) => addDays(weekStart, i));
  // A weekly event shows on each day of the week (Friday and Saturday too, for the hidden-days note).
  const items = buildCalendarItems(events, cases, colorOf, Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)));
  const hiddenDays = showWeekend ? [] : [addDays(weekStart, 5), addDays(weekStart, 6)];
  const hiddenCount = items.filter((i) => hiddenDays.includes(i.day)).length;
  const today = todayInIsraelDay();
  const nowMinutes = israelNowMinutes();
  const weekHref = (week?: string, weekend = showWeekend) => {
    const query = new URLSearchParams();
    if (week) query.set("week", week);
    if (weekend) query.set("weekend", "1");
    const text = query.toString();
    return `/dashboard/calendar${text ? `?${text}` : ""}`;
  };
  const monthLabel = new Intl.DateTimeFormat("he-IL", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${addDays(weekStart, 2)}T00:00:00Z`));

  const isPartner = role === "partner";
  const customEventTypes = eventTypes.filter((t) => !builtInEventTypes.includes(t));
  const feedPath = feedToken ? `/api/calendar/${feedToken}.ics` : null;

  // The event form's choices, shared by "+ פגישה חדשה", a slot marked on the calendar and editing.
  const eventOptions: EventFormOptions = {
    eventTypes,
    cases: cases.map((c) => ({ id: c.id, label: `${c.caseNumber} · ${c.clientName}` })),
    isPartner,
  };

  const navButton =
    "rounded-full border border-border bg-surface px-3 py-1.5 text-sm font-semibold hover:bg-background";

  return (
    <div>
      <PageHeader
        title="יומן ופגישות"
        subtitle="הפגישות, הדיונים, הביקורים בנכסים ודדליינים של התיקים"
        action={<NewEventButton today={today} options={eventOptions} />}
      />

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-5">
          <h2 className="text-2xl font-bold">{monthLabel}</h2>
          <div className="flex flex-wrap items-center gap-1.5">
            <Link href={weekHref(addDays(weekStart, -7))} className={navButton} aria-label="שבוע קודם">
              →
            </Link>
            <Link href={weekHref()} className={navButton}>
              היום
            </Link>
            <Link href={weekHref(addDays(weekStart, 7))} className={navButton} aria-label="שבוע הבא">
              ←
            </Link>
            <Link href={weekHref(params.week, !showWeekend)} className={`${navButton} text-muted`}>
              {showWeekend ? "הסתר שישי-שבת" : "הצג שישי-שבת"}
            </Link>
          </div>
        </div>

        {hiddenCount > 0 && (
          <p className="border-t border-border bg-warning/10 px-4 py-2 text-xs text-warning">
            יש {hiddenCount} אירועים בשישי-שבת של השבוע הזה.{" "}
            <Link href={weekHref(params.week, true)} className="font-semibold underline">
              הצג
            </Link>
          </p>
        )}

        <WeekCalendar
          days={days}
          today={today}
          nowMinutes={nowMinutes}
          items={items}
          events={events}
          options={eventOptions}
        />
        <p className="border-t border-border px-4 py-2 text-[11px] text-muted">
          לפגישה חדשה: גרור על השעות ביומן (או לחץ על שעה). לעריכת פגישה: לחץ עליה.
        </p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border px-4 py-2 text-[11px] text-muted">
          {members
            .filter((m) => partners.has(m.id))
            .map((m) => (
              <span key={m.id} className="flex items-center gap-1.5">
                <span
                  className={`h-3 w-3 rounded-sm border ${
                    colorOf(m.id) === "yellow" ? "border-yellow-300 bg-yellow-100" : "border-pink-300 bg-pink-100"
                  }`}
                />
                אירוע של {m.name}
              </span>
            ))}
          <span>🔒 רק למי שהוסיף</span>
          <span>👥 לשותפים בלבד</span>
        </div>
      </Card>

      {isPartner && (
        <div className="mt-6">
          <TypeManager
            title="ניהול סוגי אירועים"
            types={customEventTypes}
            deleteNote="אירועים מהסוג הזה יעברו ל״פגישת לקוח״."
            rename={renameEventType}
            remove={deleteEventType}
          />
        </div>
      )}

      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card className="h-fit p-5">
          <h2 className="text-lg font-bold">הצגה ביומן של Apple</h2>
          <p className="mt-3 text-sm text-muted">
            מוסיף ליומן של Apple יומן נוסף ברשימה שבצד, כמו היומנים האחרים שלך. אפשר לתת לו
            שם וצבע משלו. הוא מציג את הפגישות, הדיונים והדדליינים של התיקים ומתעדכן לבד.
            הוא לצפייה בלבד: אירוע שמוסיפים ב-Apple לא נכנס למערכת. הקישור אישי ומציג בדיוק את מה
            שאתה רואה ביומן כאן, כולל אירועים שלא שותפו עם כולם.
          </p>
          {feedPath ? (
            <>
              <a
                href={`webcal://${origin.replace(/^https?:\/\//, "")}${feedPath}`}
                className="mt-3 inline-block rounded-xl bg-brand-blue px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:opacity-90"
              >
                הוסף ליומן Apple
              </a>
              <ol className="mt-3 list-decimal space-y-1 pr-5 text-xs text-muted">
                <li>במק: לחץ על הכפתור, או ביומן: קובץ ← מנוי חדש ליומן, והדבק את הכתובת שמתחת.</li>
                <li>בחר שם וצבע, ובשדה &quot;רענון אוטומטי&quot; בחר &quot;כל 5 דקות&quot;.</li>
                <li>באייפון: הגדרות ← יומן ← חשבונות ← הוסף חשבון ← אחר ← הוסף יומן מנוי.</li>
              </ol>
              <p dir="ltr" className="mt-2 break-all rounded-lg bg-background px-3 py-2 text-left text-[11px] text-muted">
                {origin}
                {feedPath}
              </p>
              <p className="mt-2 text-xs text-warning">
                הקישור הוא הסיסמה ליומן: מי שיש לו אותו רואה את הנתונים. אפשר להחליף אותו
                והישן יפסיק לעבוד.
              </p>
              <form action={rotateCalendarFeed} className="mt-2">
                <button
                  type="submit"
                  className="rounded-lg border border-border px-3 py-1.5 text-xs font-semibold text-foreground/70 hover:bg-background"
                >
                  החלף קישור
                </button>
              </form>
            </>
          ) : (
            <form action={rotateCalendarFeed} className="mt-3">
              <button
                type="submit"
                className="rounded-xl bg-brand-blue px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:opacity-90"
              >
                צור קישור לסנכרון
              </button>
            </form>
          )}
        </Card>
      </div>
    </div>
  );
}
