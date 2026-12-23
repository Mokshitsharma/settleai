// Document ingest (spec §8.4, digital deliverables): MIME sniffing, SHA-256, limits, and the text of a PDF, line by line.
// The text is untrusted: it is scanned for injection like any other proof.
import { fileTypeFromBuffer } from "file-type";
import { sha256Hex } from "@/core/mandates/canonical";

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
export const MAX_DOCUMENT_PAGES = 100;
export const MAX_DOCUMENT_TEXT = 300_000;

export class DocumentError extends Error {}

export interface IngestedDocument {
  sha256: string;
  sniffedMime: "application/pdf";
  pages: number;
  text: string;
}

export async function ingestDocument(bytes: Uint8Array): Promise<IngestedDocument> {
  if (bytes.byteLength === 0) throw new DocumentError("The file is empty");
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) throw new DocumentError("The file is larger than 10 MB");
  const type = await fileTypeFromBuffer(bytes);
  if (type?.mime !== "application/pdf") throw new DocumentError(`Only PDF files are accepted (this is ${type?.mime ?? "an unknown type"})`);
  const { extractText, getDocumentProxy } = await import("unpdf"); // loaded on first use: most jobs never need it
  const pdf = await getDocumentProxy(new Uint8Array(bytes)); // a copy: pdf.js takes ownership of the buffer
  if (pdf.numPages > MAX_DOCUMENT_PAGES) throw new DocumentError(`The PDF has more than ${MAX_DOCUMENT_PAGES} pages`);
  const { text } = await extractText(pdf, { mergePages: false });
  // Postgres text cannot hold NUL characters.
  return { sha256: sha256Hex(bytes), sniffedMime: "application/pdf", pages: pdf.numPages, text: text.join("\n").replaceAll("\u0000", "").slice(0, MAX_DOCUMENT_TEXT) };
}

const normalize = (line: string) =>
  line
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:section )?(?:\d+(?:\.\d+)*[.):]?|[ivx]+[.)]) /, "")
    .replace(/\s*:$/, "");

/**
 * Required sections that a document lacks. A section counts only when its name stands alone on a line as a heading and
 * is followed by content: a mention in a sentence, an entry in a list of headings or an empty section is not enough.
 */
export function missingSections(text: string, required: string[]): string[] {
  const lines = text.split(/\r?\n/).map(normalize).filter(Boolean);
  const names = required.map(normalize);
  return required.filter((_, i) => !lines.some((line, n) => line === names[i] && n + 1 < lines.length && !names.includes(lines[n + 1])));
}
