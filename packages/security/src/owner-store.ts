import { createHash, randomBytes } from "node:crypto";
import { schema, type Database } from "@founderos/database/connection";
import { and, eq, gt, inArray, lte, sql } from "drizzle-orm";

const ownerId = 1;
const signInLifetime = sql`now() + interval '10 minutes'`;
export const sessionLifetimeSeconds = 12 * 60 * 60;

export const opaqueTokenPattern = /^[a-f0-9]{64}$/;
const newToken = () => randomBytes(32).toString("hex");
const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export function createOwnerStore(db: Database) {
  const { owners, ownerSignInGrants, ownerSessions } = schema;
  function activeSession(token: string) {
    return and(
      eq(ownerSessions.tokenHash, digest(token)),
      gt(ownerSessions.expiresAt, sql`now()`),
    );
  }

  return {
    async issueCode() {
      const code = newToken();
      const values = { codeHash: digest(code), expiresAt: signInLifetime };
      await db
        .insert(ownerSignInGrants)
        .values({ id: ownerId, ...values })
        .onConflictDoUpdate({ target: ownerSignInGrants.id, set: values });
      return code;
    },

    async redeemCode(code: string, previous: string | null = null) {
      if (!opaqueTokenPattern.test(code)) return null;
      const token = newToken();
      return db.transaction(async (tx) => {
        const used = await tx
          .delete(ownerSignInGrants)
          .where(
            and(
              eq(ownerSignInGrants.id, ownerId),
              eq(ownerSignInGrants.codeHash, digest(code)),
              gt(ownerSignInGrants.expiresAt, sql`clock_timestamp()`),
            ),
          )
          .returning({ id: ownerSignInGrants.id });
        if (used.length === 0) return null;

        await tx.insert(owners).values({ id: ownerId }).onConflictDoNothing();
        await tx
          .delete(ownerSessions)
          .where(lte(ownerSessions.expiresAt, sql`now()`));
        if (previous && opaqueTokenPattern.test(previous)) {
          await tx
            .delete(ownerSessions)
            .where(eq(ownerSessions.tokenHash, digest(previous)));
        }
        await tx.insert(ownerSessions).values({
          tokenHash: digest(token),
          ownerId,
          expiresAt: sql`now() + ${sessionLifetimeSeconds} * interval '1 second'`,
        });
        const [owner] = await tx
          .select({ onboardingCompletedAt: owners.onboardingCompletedAt })
          .from(owners)
          .where(eq(owners.id, ownerId));
        return { token, onboardingPending: !owner?.onboardingCompletedAt };
      });
    },

    async getOwner(token: string) {
      if (!opaqueTokenPattern.test(token)) return null;
      const [owner] = await db
        .select({
          id: owners.id,
          onboardingCompletedAt: owners.onboardingCompletedAt,
        })
        .from(ownerSessions)
        .innerJoin(owners, eq(owners.id, ownerSessions.ownerId))
        .where(activeSession(token));
      return owner ?? null;
    },

    async completeOnboarding(token: string) {
      if (!opaqueTokenPattern.test(token)) return false;
      const [owner] = await db
        .update(owners)
        .set({
          onboardingCompletedAt: sql`coalesce(${owners.onboardingCompletedAt}, now())`,
        })
        .where(
          inArray(
            owners.id,
            db
              .select({ id: ownerSessions.ownerId })
              .from(ownerSessions)
              .where(activeSession(token)),
          ),
        )
        .returning({ id: owners.id });
      return owner !== undefined;
    },

    async revokeSession(token: string) {
      if (opaqueTokenPattern.test(token)) {
        await db
          .delete(ownerSessions)
          .where(eq(ownerSessions.tokenHash, digest(token)));
      }
    },
  };
}

export type OwnerStore = ReturnType<typeof createOwnerStore>;
