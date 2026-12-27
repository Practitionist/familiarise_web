import { PlatformRole } from "@prisma/client";
import { NextResponse } from "next/server.js";
import { z } from "zod";

import type { Session } from "@/lib/auth";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";

const roleSchema = z.nativeEnum(PlatformRole);

/**
 * Null for an admin, else the 403 a list route answers before it reads a row
 * for a file. Asked after the list's own surface, which staff may hold.
 */
export function refuseListExport(session: Session): NextResponse | null {
  const role = roleSchema.safeParse(session.user.role);
  if (role.success && hasBackofficePermission(role.data, "lists.export")) {
    return null;
  }
  return NextResponse.json(
    { error: "Only admins can download this list.", code: "FORBIDDEN" },
    { status: 403 },
  );
}
