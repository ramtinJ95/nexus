// The little markdown the tour's content uses: paragraphs, `code`, **bold**, *emphasis* and
// [links](https://…). Everything else is text.

const escape = (text: string) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

export function inline(source: string) {
  return source
    .split(/(`[^`]+`)/)
    .map((part) =>
      part.length > 2 && part.startsWith("`") && part.endsWith("`")
        ? `<code>${escape(part.slice(1, -1))}</code>`
        : escape(part)
            .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
            .replace(/\*([^*]+)\*/g, "<em>$1</em>")
            .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>')
    )
    .join("");
}

export function markdown(source: string) {
  return source
    .trim()
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${inline(paragraph.trim().replace(/\s*\n\s*/g, " "))}</p>`)
    .join("");
}
