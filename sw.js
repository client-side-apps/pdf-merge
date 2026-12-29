const CACHE_VERSION = "v1";
const CACHE_NAME = `pdf-merge-${CACHE_VERSION}`;

const ASSETS_TO_CACHE = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./merger.js",
  "./manifest.json",
  "./icons/icon.svg",
  "./icons/icon.png",
  "./node_modules/mupdf/dist/mupdf.js",
  "./node_modules/mupdf/dist/mupdf-wasm.js",
  "./node_modules/mupdf/dist/mupdf-wasm.wasm",
];

// Pending files received from Web Share Target POST before client window finishes loading
const pendingSharedBatches = [];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS_TO_CACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => name !== CACHE_NAME)
            .map((name) => caches.delete(name))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "CLIENT_READY" && event.source) {
    while (pendingSharedBatches.length > 0) {
      const files = pendingSharedBatches.shift();
      event.source.postMessage({ files });
    }
  }
});

self.addEventListener("fetch", (event) => {
  const { request } = event;

  if (request.method === "POST") {
    event.respondWith(
      (async () => {
        try {
          const formData = await request.formData();
          const files = formData.getAll("files");
          if (files.length > 0) {
            pendingSharedBatches.push(files);
          }
        } catch (err) {
          console.error("Failed to read shared files:", err);
        }
        return Response.redirect("./", 303);
      })()
    );
    return;
  }

  if (request.method !== "GET") return;

  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(request);
    })
  );
});
