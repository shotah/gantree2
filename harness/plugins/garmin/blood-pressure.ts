import type { PluginContext, Tool } from "@/harness/core/tools";
import { eachDay, withDate } from "./batch";
import { DAY_CAP, resolveDayList, shiftYmd, todayYmd } from "./dates";
import { apiGet } from "./http";
import { errorMessage, isRecord, projectText } from "./json";
import { tool, toolCall } from "./run";
import { dayProps, toolSchema } from "./schema";
import { bloodPressureRangeShape } from "./shapes";

const DATE =
  "Blood-pressure calendar day (YYYY-MM-DD). Omit dates for today if measured today, otherwise the last check.";

const DESCRIPTION =
  "Index BPM cuff blood pressure: systolic, diastolic, and pulse. " +
  "Use for 'what's my blood pressure', 'cuff reading', 'last BP check'. " +
  "Omit dates for today if measured today, otherwise the last check. " +
  `Pass start/end or dates for a window (max ${DAY_CAP} days). Returns a list. ` +
  "Not weight (weight_get) and not all-day heart rate (wellness_get_heart_rate).";

function rangePath(start: string, end: string): string {
  return `/bloodpressure-service/bloodpressure/range/${start}/${end}?includeAll=true`;
}

function hasDayArgs(args: Record<string, unknown>): boolean {
  if (Object.prototype.hasOwnProperty.call(args, "dates") && args.dates != null) {
    if (!Array.isArray(args.dates)) return true;
    if (args.dates.some((item) => item !== "")) return true;
  }
  if (typeof args.date === "string" && args.date !== "") return true;
  if (typeof args.start === "string" && args.start !== "") return true;
  if (typeof args.end === "string" && args.end !== "") return true;
  return false;
}

function summariesOf(row: unknown): Record<string, unknown>[] {
  if (!isRecord(row) || !Array.isArray(row.measurementSummaries)) return [];
  return row.measurementSummaries.filter(isRecord);
}

function measured(summary: Record<string, unknown>): boolean {
  if (typeof summary.numOfMeasurements === "number" && summary.numOfMeasurements > 0) return true;
  return Array.isArray(summary.measurements) && summary.measurements.length > 0;
}

function summaryDay(summary: Record<string, unknown>): string {
  const start = summary.startDate;
  if (typeof start === "string" && start.length >= 10) return start.slice(0, 10);
  const end = summary.endDate;
  if (typeof end === "string" && end.length >= 10) return end.slice(0, 10);
  return "";
}

function latestMeasuredDay(row: unknown): string {
  let latest = "";
  for (const summary of summariesOf(row)) {
    if (!measured(summary)) continue;
    const day = summaryDay(summary);
    if (day > latest) latest = day;
  }
  return latest;
}

function hasMeasurements(row: unknown): boolean {
  return summariesOf(row).some(measured);
}

async function loadRange(
  ctx: PluginContext,
  start: string,
  end: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const text = await apiGet(ctx, rangePath(start, end), signal);
  return projectText(text, bloodPressureRangeShape);
}

export function bloodPressureTools(ctx: PluginContext): Tool[] {
  return [
    tool(
      {
        description: DESCRIPTION,
        inputSchema: toolSchema(dayProps(DATE)),
        name: "blood_pressure_get",
      },
      (args, call) =>
        toolCall(async () => {
          if (hasDayArgs(args)) {
            return eachDay(resolveDayList(args, ctx.clock), async (date) =>
              loadRange(ctx, date, date, call.signal),
            );
          }
          const today = todayYmd(ctx.clock);
          try {
            const todayRow = await loadRange(ctx, today, today, call.signal);
            if (hasMeasurements(todayRow)) return [withDate(today, todayRow)];
            const lookback = await loadRange(ctx, shiftYmd(today, -363), today, call.signal);
            const last = latestMeasuredDay(lookback);
            if (last === "") return [withDate(today, todayRow)];
            return [withDate(last, await loadRange(ctx, last, last, call.signal))];
          } catch (err) {
            return [{ date: today, error: errorMessage(err) }];
          }
        }),
    ),
  ];
}
