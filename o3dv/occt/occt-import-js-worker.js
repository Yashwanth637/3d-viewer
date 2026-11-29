importScripts('occt-import-js.js');

let cachedOcctPromise = null;

function getOcctInstance() {
    if (!cachedOcctPromise) {
        const baseUrl = self.location.href.replace(/[^/]*$/, '');
        const moduleOverrides = {
            locateFile: function (path) {
                if (/^(https?:|blob:|data:|\/)/i.test(path)) {
                    return path;
                }
                return baseUrl + path;
            }
        };
        cachedOcctPromise = occtimportjs(moduleOverrides).catch(function (err) {
            cachedOcctPromise = null;
            throw err;
        });
    }
    return cachedOcctPromise;
}

onmessage = async function (ev) {
    try {
        const occt = await getOcctInstance();
        const result = occt.ReadFile(ev.data.format, ev.data.buffer, ev.data.params);
        postMessage(result);
    } catch (err) {
        postMessage({
            success: false,
            error: err && err.message ? err.message : String(err || 'OCCT worker error')
        });
    }
};
