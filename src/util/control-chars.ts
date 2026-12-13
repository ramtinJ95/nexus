/**
 * C0, DEL and C1 control characters. Text a repository or an agent supplies is refused with one on the way in and
 * stripped of them wherever it is read back, so none reaches a terminal. JSON.stringify escapes only the C0 ones.
 */
export const controlChars = /[\u0000-\u001f\u007f-\u009f]/;
export const withoutControlChars = (text: string): string => text.replace(new RegExp(controlChars, "g"), "");
