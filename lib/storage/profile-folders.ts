/**
 * The per-person folders of the public profile buckets, built and parsed only
 * here: `avatars/<userId>` and `display/<userId>` in `profile-images`,
 * `covers/<consultantProfileId>` and `intro/<consultantProfileId>` in `profile-media`.
 */

const PROFILE_FOLDERS = {
  avatars: { bucket: "profile-images", owner: "user" },
  display: { bucket: "profile-images", owner: "user" },
  covers: { bucket: "profile-media", owner: "consultantProfile" },
  intro: { bucket: "profile-media", owner: "consultantProfile" },
} as const;

export type ProfileFolder = keyof typeof PROFILE_FOLDERS;

export interface ProfileFolderOwner {
  kind: (typeof PROFILE_FOLDERS)[ProfileFolder]["owner"];
  id: string;
}

/** The folder of one owner's objects of this kind. */
export function profileFolder(folder: ProfileFolder, ownerId: string): string {
  return `${folder}/${ownerId}`;
}

function isProfileFolder(name: string): name is ProfileFolder {
  return Object.hasOwn(PROFILE_FOLDERS, name);
}

/** The owner whose folder holds `path` directly in `bucket`; null for any other key. */
export function profileFolderOwner(
  bucket: string,
  path: string,
): ProfileFolderOwner | null {
  const [folder, id, name, ...rest] = path.split("/");
  if (!id || !name || rest.length > 0 || !isProfileFolder(folder)) return null;
  const layout = PROFILE_FOLDERS[folder];
  return layout.bucket === bucket ? { kind: layout.owner, id } : null;
}
