const NOMBRE_CACHE = "animestock-v13";

self.addEventListener("install", function (evento) {
    console.log("Evento install del Service Worker");

    evento.waitUntil(
        caches.open(NOMBRE_CACHE)
            .then(function (cache) {
                // "mensaje.txt" lo usa el dashboard; no es scaffolding de prueba.
                return cache.addAll([
                    "./",
                    "./manifest.webmanifest",
                    "./mensaje.txt"
                ]);
            })
    );

    // Tomar el control apenas se instala la nueva version.
    evento.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (evento) => {

    console.log("Evento activate del Service Worker");

    evento.waitUntil(
        caches.keys()
            .then(function (nombreCaches){
                return Promise.all(
                    nombreCaches.map(function(nombreCache){
                        // No tocamos cachés de otras apps del mismo origen.
                        if(nombreCache.indexOf("animestock-") === 0 && nombreCache !== NOMBRE_CACHE){
                            return caches.delete(nombreCache)
                        }
                    })
                )
            })
            .then(function () { return self.clients.claim(); })
    )
});

self.addEventListener("fetch", function (evento) {
    const url = new URL(evento.request.url);

    // Las rutas /api/ son siempre network-only: una cache previa no debe
    // servir datos obsoletos ni mezclarse con los datos de IndexedDB.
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

    evento.respondWith(
        caches.match(evento.request)
            .then(function (respuesta) {
                if (respuesta) {
                    return respuesta;
                }
                return fetch(evento.request).then(function (respuestaRed) {
                    // Guardar paginas y recursos estaticos para poder recargarlos sin red.
                    if (
                        evento.request.method === "GET" &&
                        url.origin === self.location.origin &&
                        respuestaRed.ok
                    ) {
                        const copia = respuestaRed.clone();
                        evento.waitUntil(
                            caches.open(NOMBRE_CACHE).then(function (cache) {
                                return cache.put(evento.request, copia);
                            })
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
