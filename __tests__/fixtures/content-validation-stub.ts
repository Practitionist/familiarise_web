/** Stands in for utils/contentValidation, so a suite never loads `bad-words`. */
export const hasDuplicates = () => false;
export const containsGibberish = () => false;
export const containsProfanity = () => false;
export const isProfanityFree = () => true;
export const isMeaningfulText = () => true;
export const validateSensibleContent = () => true;
export const cleanProfanity = (text: string) => text;
