/**
 * PDF.js as a card takes it: one gzipped JSON file of its two scripts, the page's half and the
 * worker's, and of two symbol fonts.
 *
 * The build writes the file beside the bundle, so an installed package has no pdfjs-dist. From
 * source it is packed on first use.
 */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

export const PDF_LIBRARY_FILE = "pdf-library.json.gz";

// The legacy build, for the older browsers that phones keep.
const SCRIPTS = ["legacy/build/pdf.min.mjs", "legacy/build/pdf.worker.min.mjs"];
// PDF.js takes the other fonts a PDF names without carrying, such as Helvetica in R's, from the
// device. These two have symbols no other font stands in for.
const FONTS = ["FoxitSymbol.pfb", "FoxitDingbats.pfb"];

const pdfjs = () => dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));

export async function packPdfLibrary(): Promise<Buffer> {
  const root = pdfjs();
  const scripts = await Promise.all(SCRIPTS.map((name) => readFile(join(root, name), "utf8")));
  const fonts = await Promise.all(FONTS.map(async (name) => [name, await readFile(join(root, "standard_fonts", name), "base64")]));
  return promisify(gzip)(JSON.stringify({ scripts, fonts: Object.fromEntries(fonts) }), { level: 9 });
}

/** The licences of what the file holds, for the package that carries it. */
export async function pdfLibraryLicenses(): Promise<string> {
  const texts = await Promise.all(["LICENSE", "standard_fonts/LICENSE_FOXIT"].map((name) => readFile(join(pdfjs(), name), "utf8")));
  return `${PDF_LIBRARY_FILE} holds PDF.js:

${texts[0]}
and two Foxit fonts that come with it:

${texts[1]}`;
}

let library: Promise<Buffer> | undefined;

export function pdfLibrary(): Promise<Buffer> {
  library ??= readFile(new URL(PDF_LIBRARY_FILE, import.meta.url)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return packPdfLibrary();
  });
  return library;
}
