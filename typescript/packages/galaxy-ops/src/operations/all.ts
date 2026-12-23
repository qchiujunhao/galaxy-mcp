// Every op, for a Node host: all-browser plus the ones that touch a local filesystem or
// need node:crypto, node:zlib or WebAssembly loaded from disk. New ops belong in
// all-browser unless they need something only Node has.
import "./all-browser";

import "./download-dataset";
import "./read-dataset-report";
import "./upload-file";
import "./recommend-biocontainer";
