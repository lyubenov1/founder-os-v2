import { schema, type Database } from "@founderos/database/connection";
import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import { rejected, type Source, type Tx } from "./opportunity-shared.js";
import { isUuid } from "./project-scope.js";
import { planImport, writeCsv } from "./venture-csv.js";
import {
  importApplySchema,
  importPreviewSchema,
  valueRecordSchema,
} from "./venture-inputs.js";
import { parseAmount, toPeriods } from "./venture-metrics-rules.js";
import { changeVenture } from "./venture-shared.js";

/* The metrics of a venture and their recorded values. */

const {
  ventures,
  ventureMetrics: metrics,
  ventureMetricValues: values,
} = schema;

/** A name is used once per venture, and the unit stays. */
export async function checkMetric(
  tx: Tx,
  ventureId: string,
  id: string,
  fields: Record<string, unknown>,
) {
  const [kept] = await tx
    .select()
    .from(metrics)
    .where(and(eq(metrics.id, id), eq(metrics.ventureId, ventureId)));
  if (
    kept &&
    (kept.currency !== fields.currency || kept.unit !== fields.unit)
  ) {
    return rejected("unit_fixed");
  }
  const [taken] = await tx
    .select({ id: metrics.id })
    .from(metrics)
    .where(
      and(
        eq(metrics.ventureId, ventureId),
        ne(metrics.id, id),
        sql`lower(${metrics.name}) = lower(${fields.name})`,
      ),
    );
  return taken ? rejected("name_taken") : null;
}

/** The venture's metrics, and every version of their values. */
async function recordedOf(tx: Pick<Source, "select">, ventureId: string) {
  const metricRows = await tx
    .select()
    .from(metrics)
    .where(eq(metrics.ventureId, ventureId))
    .orderBy(asc(metrics.createdAt), asc(metrics.id));
  const valueRows = await tx
    .select({ value: values })
    .from(values)
    .innerJoin(metrics, eq(metrics.id, values.metricId))
    .where(eq(metrics.ventureId, ventureId));
  return {
    metrics: metricRows,
    values: valueRows.map(({ value }) => ({
      metricId: value.metricId,
      periodStart: value.periodStart,
      periodEnd: value.periodEnd,
      kind: value.kind,
      version: value.version,
      amount: value.amount,
      source: value.source,
      recordedAt: value.createdAt.toISOString(),
    })),
  };
}

export async function metricsOf(tx: Source, ventureId: string) {
  const recorded = await recordedOf(tx, ventureId);
  return recorded.metrics.map((metric) => ({
    id: metric.id,
    revision: metric.revision,
    name: metric.name,
    meaning: metric.meaning,
    currency: metric.currency,
    unit: metric.unit,
    periods: toPeriods(
      recorded.values.filter((value) => value.metricId === metric.id),
    ),
  }));
}

export function createMetricValueStore(db: Database) {
  /** Reads a venture's metrics from one snapshot, or null outside the project. */
  async function read(projectId: string, id: string) {
    if (!isUuid(projectId) || !isUuid(id)) return null;
    return db.transaction(
      async (tx) => {
        const [venture] = await tx
          .select({ id: ventures.id })
          .from(ventures)
          .where(and(eq(ventures.id, id), eq(ventures.projectId, projectId)));
        return venture ? recordedOf(tx, venture.id) : null;
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  return {
    /** Records the first value of a period, or corrects the current one. */
    async recordValue(projectId: string, ventureId: string, input: unknown) {
      const parsed = valueRecordSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const { expectedVersion, ...sent } = parsed.data;
      return changeVenture(db, projectId, ventureId, async (tx, venture) => {
        const [metric] = await tx
          .select()
          .from(metrics)
          .where(
            and(
              eq(metrics.id, sent.metricId),
              eq(metrics.ventureId, venture.id),
            ),
          );
        if (!metric) return rejected("not_found");
        const amount =
          sent.amount === null
            ? null
            : parseAmount(sent.amount, metric.currency);
        if (sent.amount !== null && amount === null) {
          return rejected("invalid_amount");
        }
        const [current] = await tx
          .select()
          .from(values)
          .where(
            and(
              eq(values.metricId, sent.metricId),
              eq(values.periodStart, sent.periodStart),
              eq(values.periodEnd, sent.periodEnd),
              eq(values.kind, sent.kind),
            ),
          )
          .orderBy(desc(values.version))
          .limit(1);
        const version = current?.version ?? 0;
        // A repeated request, or a correction that changes nothing.
        if (
          current &&
          current.amount === amount &&
          current.source === sent.source &&
          (version === expectedVersion || version === expectedVersion + 1)
        ) {
          return { status: "ok" as const };
        }
        if (version !== expectedVersion) {
          return rejected(expectedVersion === 0 ? "already_recorded" : "stale");
        }
        await tx
          .insert(values)
          .values({ ...sent, amount, version: version + 1 });
        return { status: "ok" as const };
      });
    },

    /** The current values as CSV, or null outside the project. */
    async exportValues(projectId: string, id: string) {
      const recorded = await read(projectId, id);
      if (!recorded) return null;
      return writeCsv(
        recorded.metrics.flatMap((metric) =>
          toPeriods(
            recorded.values.filter((value) => value.metricId === metric.id),
          ).flatMap((period) =>
            (["actual", "forecast"] as const).flatMap((kind) => {
              const [value] = period[kind];
              return value
                ? [
                    {
                      metric,
                      value: {
                        ...value,
                        kind,
                        periodStart: period.start,
                        periodEnd: period.end,
                      },
                    },
                  ]
                : [];
            }),
          ),
        ),
      );
    },

    /** What importing a file would do. Changes nothing. */
    async previewImport(projectId: string, id: string, input: unknown) {
      const parsed = importPreviewSchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      const recorded = await read(projectId, id);
      if (!recorded) return rejected("not_found");
      return planImport(parsed.data.csv, recorded.metrics, recorded.values);
    },

    /** Adds every new value of a previewed file, or nothing. */
    async applyImport(projectId: string, id: string, input: unknown) {
      const parsed = importApplySchema.safeParse(input);
      if (!parsed.success) return rejected("invalid_input");
      return changeVenture(db, projectId, id, async (tx, venture) => {
        const recorded = await recordedOf(tx, venture.id);
        const result = planImport(
          parsed.data.csv,
          recorded.metrics,
          recorded.values,
        );
        if (result.status === "rejected") return result;
        if (result.rows.some((row) => row.status === "refused")) {
          return rejected("import_refused");
        }
        if (result.plan !== parsed.data.plan) return rejected("stale");
        const added = result.rows.flatMap((row) =>
          row.status === "add" ? [{ ...row.value, version: 1 }] : [],
        );
        if (added.length > 0) await tx.insert(values).values(added);
        return { status: "ok" as const, added: added.length };
      });
    },
  };
}
