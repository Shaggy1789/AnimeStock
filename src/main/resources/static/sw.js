const NOMBRE_CACHE = "animestock-v14";
const CACHE_IMAGENES = "animestock-images-v1";

// App Shell: paginas estables (sin sesion) y recursos que necesitan todas las rutas.
// Las rutas /api/ NO se incluyen: siguen siendo network-only.
const APP_SHELL = [
    "/",
    "/inventario",
    "/proveedores",
    "/ventas",
    "/pedidos",
    "/caja",
    "/reportes",
    "/configuracion",

    "/css/styles.css",
    "/css/sales.css",
    "/css/pages.css",
    "/css/reports.css",
    "/css/print.css",

    "/js/indexeddb.js",
    "/js/offline-products.js",
    "/js/sync-engine.js",
    "/js/mock-data.js",
    "/js/ui.js",
    "/js/receipt.js",
    "/js/checkout.js",
    "/js/app.js",

    "/js/charts.js",
    "/js/dashboard.js",
    "/js/dashboard-stats.js",
    "/js/inventory.js",
    "/js/sales.js",
    "/js/reports.js",
    "/js/cash.js",
    "/js/orders.js",
    "/js/suppliers.js",
    "/js/settings.js",

    "/manifest.webmanifest",
    "/icons/icon.svg",
    "/icons/icon-maskable.svg",
    "/mensaje.txt"
];

function esImagenDeProducto(url, request) {
    return request.method === "GET" &&
        url.origin === self.location.origin &&
        /^\/api\/products\/[^/]+\/image$/.test(url.pathname);
}

self.addEventListener("install", function (evento) {
    console.log("Evento install del Service Worker");

    evento.waitUntil(
        caches.open(NOMBRE_CACHE)
            .then(function (cache) {
                // add() por recurso: si uno falla, el install no se cae completo.
                return Promise.allSettled(
                    APP_SHELL.map(function (ruta) {
                        return cache.add(ruta).catch(function (error) {
                            console.warn("No se pudo precachear", ruta, error);
                        });
                    })
                );
            })
            .then(function () {
                // Tomar el control apenas se instala la nueva version.
                return self.skipWaiting();
            })
    );
});

self.addEventListener("activate", (evento) => {

    console.log("Evento activate del Service Worker");

    const cachesActuales = [NOMBRE_CACHE, CACHE_IMAGENES];

    evento.waitUntil(
        caches.keys()
            .then(function (nombreCaches) {
                return Promise.all(
                    nombreCaches.map(function (nombreCache) {
                        // No tocamos caches de otras apps del mismo origen.
                        if (
                            nombreCache.indexOf("animestock-") === 0 &&
                            cachesActuales.indexOf(nombreCache) === -1
                        ) {
                            return caches.delete(nombreCache);
                        }
                    })
                );
            })
            .then(function () { return self.clients.claim(); })
    );
});

self.addEventListener("fetch", function (evento) {
    const url = new URL(evento.request.url);

    // Imagenes de producto: cache separado, solo respuestas exitosas.
    // El resto de /api/ sigue network-only para no mezclar datos obsoletos.
    if (esImagenDeProducto(url, evento.request)) {
        const cachePromise = caches.open(CACHE_IMAGENES);
        const redPromise = fetch(evento.request)
            .then(function (respuestaRed) {
                if (respuestaRed && respuestaRed.ok) {
                    const copia = respuestaRed.clone();
                    return cachePromise
                        .then(function (cache) { return cache.put(evento.request, copia); })
                        .then(function () { return respuestaRed; })
                        .catch(function () { return respuestaRed; });
                }
                return respuestaRed;
            })
            .catch(function () { return null; });

        evento.waitUntil(redPromise.then(function () {}).catch(function () {}));

        evento.respondWith(
            cachePromise
                .then(function (cache) { return cache.match(evento.request); })
                .then(function (respuestaCache) {
                    if (respuestaCache) return respuestaCache;
                    return redPromise.then(function (respuestaRed) {
                        if (respuestaRed) return respuestaRed;
                        return new Response(JSON.stringify({ message: "Sin conexión con el servidor." }), {
                            status: 503,
                            headers: { "Content-Type": "application/json; charset=utf-8" }
                        });
                    });
                })
        );
        return;
    }

    if (url.origin === self.location.origin && url.pathname.indexOf("/api/") === 0) {
        evento.respondWith(
            fetch(evento.request).catch(function () {
                return new Response(JSON.stringify({ message: "Sin conexión con el servidor." }), {
                    status: 503,
                    headers: { "Content-Type": "application/json; charset=utf-8" }
                });
            })
        );
        return;
    }

    // Navegacion: network-first. Asi el HTML no queda congelado y, sin red,
    // se sirve la pagina cacheada o el shell.
    if (evento.request.mode === "navigate") {
        evento.respondWith(
            fetch(evento.request)
                .then(function (respuestaRed) {
                    if (respuestaRed && respuestaRed.ok) {
                        const copia = respuestaRed.clone();
                        evento.waitUntil(
                            caches.open(NOMBRE_CACHE)
                                .then(function (cache) { return cache.put(evento.request, copia); })
                                .catch(function () {})
                        );
                    }
                    return respuestaRed;
                })
                .catch(function () {
                    return caches.match(evento.request, { ignoreSearch: true })
                        .then(function (respuestaCache) {
                            if (respuestaCache) return respuestaCache;
                            return caches.match("/");
                        })
                        .then(function (respuestaShell) {
                            if (respuestaShell) return respuestaShell;
                            return new Response("Sin conexión", {
                                status: 503,
                                headers: { "Content-Type": "text/plain; charset=utf-8" }
                            });
                        });
                })
        );
        return;
    }

    // Estaticos: cache-first con guardado en runtime.
    evento.respondWith(
        caches.match(evento.request)
            .then(function (respuesta) {
                if (respuesta) {
                    return respuesta;
                }
                return fetch(evento.request).then(function (respuestaRed) {
                    if (
                        evento.request.method === "GET" &&
                        url.origin === self.location.origin &&
                        respuestaRed.ok
                    ) {
                        const copia = respuestaRed.clone();
                        evento.waitUntil(
                            caches.open(NOMBRE_CACHE)
                                .then(function (cache) {
                                    return cache.put(evento.request, copia);
                                })
                                .catch(function () {})
                        );
                    }
                    return respuestaRed;
                }).catch(function () {
                    // Nunca enmascarar un fallo de red como una respuesta vacia exitosa.
                    return new Response("Sin conexión", {
                        status: 503,
                        headers: { "Content-Type": "text/plain; charset=utf-8" }
                    });
                });
            })
    );
});
