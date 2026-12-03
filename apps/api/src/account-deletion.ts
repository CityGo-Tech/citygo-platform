import type { FastifyInstance, FastifyRequest } from "fastify";
import { deleteAccountInputSchema } from "@citygo/contracts";
import { AccountAccess, DomainError, type Database } from "@citygo/db";
import { verifyPassword } from "./auth.js";

export function registerAccountDeletion(
  app: FastifyInstance,
  options: {
    db: Database;
    context: (request: FastifyRequest) => Promise<{
      id: string;
      email: string;
      role: string;
      sessionHash: string;
    }>;
  },
) {
  const accounts = new AccountAccess(options.db);
  app.post(
    "/v1/account/delete",
    { config: { rateLimit: { max: 5, timeWindow: "15 minutes" } } },
    async (request, reply) => {
      const account = await options.context(request);
      const input = deleteAccountInputSchema.parse(request.body);
      if (account.role !== "user")
        throw new DomainError(
          403,
          "Этот служебный аккаунт защищён от удаления",
        );
      const credentials = await accounts.credentials(account.email);
      if (
        !credentials ||
        credentials.id !== account.id ||
        !(await verifyPassword(input.password, credentials.password_hash))
      )
        throw new DomainError(403, "Проверьте пароль");
      // Scrypt runs outside the security lock. The command rechecks the exact
      // verified hash AND current session inside the erasure transaction.
      const result = await options.db.query<{ outcome: string }>(
        "select public.citygo_delete_own_account($1,$2) as outcome",
        [account.sessionHash, credentials.password_hash],
      );
      const outcome = result.rows[0]?.outcome;
      if (outcome === "unauthorized")
        throw new DomainError(401, "Войдите в аккаунт");
      if (outcome === "protected")
        throw new DomainError(
          403,
          "Этот служебный аккаунт защищён от удаления",
        );
      if (outcome === "pending")
        throw new DomainError(
          409,
          "Дождитесь завершения текущей операции и повторите удаление",
        );
      if (!outcome || !/^[a-f0-9-]{36}$/.test(outcome))
        throw new Error("Missing self-deletion receipt");
      return reply
        .header("Cache-Control", "no-store")
        .send({ ok: true, reference: outcome });
    },
  );
}
