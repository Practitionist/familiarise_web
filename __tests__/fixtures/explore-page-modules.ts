/** Module doubles for a rendered public plan page: `vi.mock(path, async () => (await import(this file)).x())`. */
import { vi } from "vitest";

export const navigationAt = (pathname: string) => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(),
});

export const authClientFor = (viewer: { id: string | null }) => ({
  useSession: () => ({
    data: viewer.id ? { user: { id: viewer.id } } : null,
    isPending: false,
  }),
});
