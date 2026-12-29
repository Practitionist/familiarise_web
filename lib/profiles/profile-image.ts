import { profileFolderOwner } from "@/lib/storage/profile-folders";
import { storagePathFromPublicUrl } from "@/lib/storage/public-object-url";

const BUCKET = "profile-images";

/** Where the sign-in providers serve their profile photos. */
const SIGN_IN_PHOTO_HOSTS: ReadonlySet<string> = new Set([
  "lh3.googleusercontent.com",
  "media.licdn.com",
]);

/** Whether `value` may become this user's photo: a file in their own storage folder, or a sign-in provider's photo. */
export function isAllowedProfileImage(userId: string, value: string): boolean {
  const path = storagePathFromPublicUrl(
    process.env.NEXT_PUBLIC_SUPABASE_URL ?? "",
    BUCKET,
    value,
  );
  if (path) {
    // No key of ours needs escaping, so a `%` left after decoding hides another path.
    return (
      !path.includes("%") && profileFolderOwner(BUCKET, path)?.id === userId
    );
  }
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && SIGN_IN_PHOTO_HOSTS.has(url.host);
}
