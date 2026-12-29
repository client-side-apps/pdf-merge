# pdf-merge

A fully **client-side** web application to merge multiple PDF files into one, directly in your browser.

- **100% local & private:** PDF files never leave your device — parsing, previewing, and merging run entirely in WebAssembly via [`mupdf.js`](https://github.com/ArtifexSoftware/mupdf.js).
- **Zero framework, zero build step:** Plain HTML, CSS, and vanilla ES Modules.
- **Visual reordering & page-level editing:** Reorder documents via drag-and-drop or keyboard controls, filter page ranges, or switch to **Pages view** to inspect thumbnails, interleave, rotate, or delete individual pages before merging.
- **Encrypted PDF support:** Unlock password-protected PDFs locally and merge them seamlessly.
- **Bookmark generation:** Optionally adds PDF bookmarks (table of contents) for each merged document while preserving nested source bookmarks.
- **Offline PWA & OS integration:** Installable Progressive Web App with offline Service Worker caching, File Handling API, and Web Share Target support.

## Run locally

Serve the static directory with any HTTP server, for example:

```sh
python3 -m http.server 8000
```

Then open `http://localhost:8000`.

## Run tests

```sh
node test.mjs
```
