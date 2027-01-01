export const extraAccessories = "Face Mask and Headcap";
const issuedText = `${extraAccessories} issued to the FO.`;
export const extraAccessoriesLine = `Extra accessories - ${extraAccessories}`;

// Existing FO checkouts store the confirmation first, followed by one space
// and any manual note. Keep that format so existing receipts need no migration.
function hasConfirmation(text: string) {
  return text === issuedText || text.startsWith(`${issuedText} `);
}

// A manually entered copy of the confirmation must not turn a No into a Yes.
const literalPrefix = "[Note] ";

export function checkoutNote(note: string, issued: boolean) {
  if (issued) return note ? `${issuedText} ${note}` : issuedText;
  return hasConfirmation(note) || note.startsWith(literalPrefix)
    ? literalPrefix + note
    : note;
}

export function receiptDetails(event: {
  action?: string;
  status_after?: string;
  note?: string;
}) {
  const note = event.note ?? "";
  if (event.action === "check_out" && event.status_after === "with_fo") {
    if (hasConfirmation(note)) {
      return {
        accessories: issuedText,
        note: note.slice(issuedText.length + 1),
      };
    }
    if (note.startsWith(literalPrefix)) {
      const literal = note.slice(literalPrefix.length);
      if (hasConfirmation(literal) || literal.startsWith(literalPrefix)) {
        return { accessories: "", note: literal };
      }
    }
  }
  return { accessories: "", note };
}
