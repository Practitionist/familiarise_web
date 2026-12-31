// The start of a local part, its rest and the domain; a masked address matches and stays as it is.
const ADDRESS = /([^\s<>"'(),;:@])[^\s<>"'(),;:@]*(@[^\s<>"'(),;:@]+)/g;

/** `asha.rao@school.example` becomes `a***@school.example`, for every address in the text. */
export const maskAddress = (text: string): string =>
  text.replace(ADDRESS, "$1***$2");
