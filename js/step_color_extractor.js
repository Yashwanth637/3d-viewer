/**
 * GMC 3D Viewer - STEP (ISO-10303-21) Color, Transparency & Assembly Appearance Extractor
 * Extracts exact SolidWorks / Solid Edge AP203 / AP214 / AP242 RGB colors, surface
 * transparencies, solid names, and per-face style overrides directly from STEP entities.
 */
(function (global) {
    'use strict';

    const PREDEFINED_COLORS = {
        black:   [0, 0, 0],
        red:     [1, 0, 0],
        green:   [0, 1, 0],
        blue:    [0, 0, 1],
        yellow:  [1, 1, 0],
        magenta: [1, 0, 1],
        cyan:    [0, 1, 1],
        white:   [1, 1, 1]
    };

    const RELEVANT_TYPES = new Set([
        'COLOUR_RGB',
        'DRAUGHTING_PRE_DEFINED_COLOUR',
        'FILL_AREA_STYLE_COLOUR',
        'FILL_AREA_STYLE',
        'SURFACE_STYLE_FILL_AREA',
        'SURFACE_STYLE_TRANSPARENT',
        'SURFACE_STYLE_RENDERING_WITH_PROPERTIES',
        'SURFACE_SIDE_STYLE',
        'SURFACE_STYLE_USAGE',
        'PRESENTATION_STYLE_ASSIGNMENT',
        'STYLED_ITEM',
        'OVER_RIDING_STYLED_ITEM',
        'PRESENTATION_LAYER_ASSIGNMENT',
        'MANIFOLD_SOLID_BREP',
        'BREP_WITH_VOIDS',
        'FACETED_BREP',
        'SHELL_BASED_SURFACE_MODEL',
        'CLOSED_SHELL',
        'OPEN_SHELL',
        'ADVANCED_FACE',
        'ADVANCED_BREP_SHAPE_REPRESENTATION',
        'MANIFOLD_SURFACE_SHAPE_REPRESENTATION',
        'FACETED_BREP_SHAPE_REPRESENTATION',
        'SHAPE_REPRESENTATION',
        'PRODUCT',
        'PRODUCT_DEFINITION_FORMATION',
        'PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE',
        'PRODUCT_DEFINITION',
        'PRODUCT_DEFINITION_SHAPE',
        'SHAPE_DEFINITION_REPRESENTATION',
        'NEXT_ASSEMBLY_USAGE_OCCURRENCE'
    ]);

    const SOLID_TYPES = new Set([
        'MANIFOLD_SOLID_BREP',
        'BREP_WITH_VOIDS',
        'FACETED_BREP',
        'SHELL_BASED_SURFACE_MODEL'
    ]);

    const REP_TYPES = new Set([
        'ADVANCED_BREP_SHAPE_REPRESENTATION',
        'MANIFOLD_SURFACE_SHAPE_REPRESENTATION',
        'FACETED_BREP_SHAPE_REPRESENTATION',
        'SHAPE_REPRESENTATION'
    ]);

    function getRefs(str) {
        const refs = [];
        const re = /#(\d+)/g;
        let m;
        while ((m = re.exec(str)) !== null) {
            refs.push(m[1]);
        }
        return refs;
    }

    function getFirstString(str) {
        const m = /'([^']*)'/.exec(str);
        return m ? m[1] : '';
    }

    /**
     * Parse raw ISO-10303-21 STEP buffer and extract solid/face/representation styles.
     * @param {ArrayBuffer|Uint8Array} buffer
     * @returns {Object|null}
     */
    function parseStepAppearances(buffer) {
        if (!buffer) return null;

        let text;
        try {
            const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
            text = new TextDecoder('latin1').decode(bytes);
        } catch (err) {
            return null;
        }

        const dataIdx = text.indexOf('DATA;');
        if (dataIdx === -1) return null;
        const endIdx = text.indexOf('ENDSEC;', dataIdx);
        let dataStr = endIdx !== -1 ? text.slice(dataIdx + 5, endIdx) : text.slice(dataIdx + 5);

        // Remove STEP block comments /* ... */ if present
        if (dataStr.indexOf('/*') !== -1) {
            dataStr = dataStr.replace(/\/\*[\s\S]*?\*\//g, '');
        }

        const entities = new Map();
        const stmtRe = /#(\d+)\s*=\s*([^;]+);/g;
        let m;
        while ((m = stmtRe.exec(dataStr)) !== null) {
            const id = m[1];
            const body = m[2].trim();
            const parenIdx = body.indexOf('(');
            if (parenIdx === -1) continue;
            const type = body.slice(0, parenIdx).trim().toUpperCase();
            if (RELEVANT_TYPES.has(type)) {
                entities.set(id, { id, type, args: body.slice(parenIdx) });
            }
        }

        if (entities.size === 0) return null;

        const styleCache = new Map();
        function resolveStyle(id, visited) {
            if (styleCache.has(id)) return styleCache.get(id);
            if (!visited) visited = new Set();
            if (visited.has(id)) return null;
            visited.add(id);

            const ent = entities.get(id);
            if (!ent) return null;

            let res = null;
            if (ent.type === 'COLOUR_RGB') {
                const nm = /,\s*([-+]?[\d.eE+-]+)\s*,\s*([-+]?[\d.eE+-]+)\s*,\s*([-+]?[\d.eE+-]+)/.exec(ent.args);
                if (nm) {
                    res = {
                        r: Math.max(0, Math.min(1, parseFloat(nm[1]))),
                        g: Math.max(0, Math.min(1, parseFloat(nm[2]))),
                        b: Math.max(0, Math.min(1, parseFloat(nm[3]))),
                        opacity: 1.0
                    };
                }
            } else if (ent.type === 'DRAUGHTING_PRE_DEFINED_COLOUR') {
                const cname = getFirstString(ent.args).toLowerCase().trim();
                const c = PREDEFINED_COLORS[cname];
                if (c) {
                    res = { r: c[0], g: c[1], b: c[2], opacity: 1.0 };
                }
            } else if (ent.type === 'SURFACE_STYLE_TRANSPARENT') {
                const tm = /\(\s*([-+]?[\d.eE+-]+)\s*\)/.exec(ent.args);
                if (tm) {
                    const t = Math.max(0, Math.min(1, parseFloat(tm[1])));
                    res = { r: null, g: null, b: null, opacity: Math.max(0.05, 1.0 - t) };
                }
            } else if (
                ent.type === 'FILL_AREA_STYLE_COLOUR' ||
                ent.type === 'FILL_AREA_STYLE' ||
                ent.type === 'SURFACE_STYLE_FILL_AREA' ||
                ent.type === 'SURFACE_STYLE_USAGE' ||
                ent.type === 'PRESENTATION_STYLE_ASSIGNMENT' ||
                ent.type === 'SURFACE_SIDE_STYLE' ||
                ent.type === 'SURFACE_STYLE_RENDERING_WITH_PROPERTIES'
            ) {
                const refs = getRefs(ent.args);
                let r = null, g = null, b = null, opacity = 1.0;
                let hasColor = false, hasOpacity = false;
                for (let i = 0; i < refs.length; i++) {
                    const sub = resolveStyle(refs[i], visited);
                    if (sub) {
                        if (sub.r !== null) {
                            r = sub.r;
                            g = sub.g;
                            b = sub.b;
                            hasColor = true;
                        }
                        if (sub.opacity !== undefined && sub.opacity < 1.0) {
                            opacity = sub.opacity;
                            hasOpacity = true;
                        }
                    }
                }
                if (hasColor || hasOpacity) {
                    res = { r, g, b, opacity };
                }
            }

            styleCache.set(id, res);
            return res;
        }

        // Map target entity ID -> { r, g, b, opacity }
        const itemStyles = new Map();
        for (const ent of entities.values()) {
            if (ent.type === 'STYLED_ITEM' || ent.type === 'OVER_RIDING_STYLED_ITEM') {
                const refs = getRefs(ent.args);
                if (refs.length >= 2) {
                    const targetId = ent.type === 'STYLED_ITEM' ? refs[refs.length - 1] : refs[refs.length - 2];
                    let merged = itemStyles.get(targetId) || null;
                    for (let i = 0; i < refs.length - 1; i++) {
                        const st = resolveStyle(refs[i]);
                        if (st) {
                            if (!merged) {
                                merged = { r: st.r, g: st.g, b: st.b, opacity: st.opacity };
                            } else {
                                if (st.r !== null) {
                                    merged.r = st.r;
                                    merged.g = st.g;
                                    merged.b = st.b;
                                }
                                if (st.opacity < merged.opacity) {
                                    merged.opacity = st.opacity;
                                }
                            }
                        }
                    }
                    if (merged && (merged.r !== null || merged.opacity < 1.0)) {
                        itemStyles.set(targetId, merged);
                    }
                }
            }
        }

        if (itemStyles.size === 0) return null;

        // Resolve PRODUCT -> PRODUCT_DEFINITION -> SHAPE_DEFINITION_REPRESENTATION -> ShapeRep
        const pdfToProduct = new Map();
        const pdToPdf = new Map();
        const pdsToPd = new Map();
        const repToPd = new Map();

        for (const ent of entities.values()) {
            if (ent.type === 'PRODUCT_DEFINITION_FORMATION' || ent.type === 'PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE') {
                const refs = getRefs(ent.args);
                if (refs.length >= 1) pdfToProduct.set(ent.id, refs[refs.length - 1]);
            } else if (ent.type === 'PRODUCT_DEFINITION') {
                const refs = getRefs(ent.args);
                if (refs.length >= 1) pdToPdf.set(ent.id, refs[0]);
            } else if (ent.type === 'PRODUCT_DEFINITION_SHAPE') {
                const refs = getRefs(ent.args);
                if (refs.length >= 1) pdsToPd.set(ent.id, refs[0]);
            } else if (ent.type === 'SHAPE_DEFINITION_REPRESENTATION') {
                const refs = getRefs(ent.args);
                if (refs.length >= 2) {
                    const pdId = pdsToPd.get(refs[0]);
                    if (pdId) repToPd.set(refs[1], pdId);
                }
            }
        }

        function getProductNameForRep(repId) {
            const pdId = repToPd.get(repId);
            if (!pdId) return '';
            const pdfId = pdToPdf.get(pdId);
            if (!pdfId) return '';
            const prodId = pdfToProduct.get(pdfId);
            const prod = prodId ? entities.get(prodId) : null;
            return prod ? getFirstString(prod.args) : '';
        }

        function extractFacesForSolid(solidEnt) {
            const faceStyles = [];
            const shellRefs = getRefs(solidEnt.args);
            for (const shId of shellRefs) {
                const sh = entities.get(shId);
                if (sh && (sh.type === 'CLOSED_SHELL' || sh.type === 'OPEN_SHELL')) {
                    const fRefs = getRefs(sh.args);
                    for (const fid of fRefs) {
                        faceStyles.push(itemStyles.get(fid) || null);
                    }
                }
            }
            return faceStyles;
        }

        // Build per-representation solid lists & name lookups
        const repByName = new Map();
        const allReps = [];

        for (const ent of entities.values()) {
            if (!REP_TYPES.has(ent.type)) continue;

            const repName = getFirstString(ent.args);
            const prodName = getProductNameForRep(ent.id);
            const repStyle = itemStyles.get(ent.id) || null;
            const refs = getRefs(ent.args);
            const solids = [];

            for (const rid of refs) {
                const target = entities.get(rid);
                if (!target) continue;
                if (SOLID_TYPES.has(target.type) || target.type === 'CLOSED_SHELL' || target.type === 'OPEN_SHELL') {
                    const sName = getFirstString(target.args);
                    let st = itemStyles.get(rid) || null;
                    if (!st) {
                        const subRefs = getRefs(target.args);
                        for (const subId of subRefs) {
                            if (itemStyles.has(subId)) {
                                st = itemStyles.get(subId);
                                break;
                            }
                        }
                    }
                    if (!st && repStyle) st = repStyle;

                    const faceStyles = SOLID_TYPES.has(target.type) ? extractFacesForSolid(target) : [];
                    const hasAnyFaceColor = faceStyles.some(Boolean);
                    solids.push({
                        id: rid,
                        name: sName,
                        style: st,
                        faceStyles: hasAnyFaceColor ? faceStyles : null
                    });
                }
            }

            if (solids.length > 0 || repStyle) {
                const entry = {
                    id: ent.id,
                    name: repName,
                    productName: prodName,
                    repStyle,
                    solids
                };
                allReps.push(entry);
                if (repName) {
                    if (!repByName.has(repName)) repByName.set(repName, []);
                    repByName.get(repName).push(entry);
                }
                if (prodName && prodName !== repName) {
                    if (!repByName.has(prodName)) repByName.set(prodName, []);
                    repByName.get(prodName).push(entry);
                }
            }
        }

        return {
            itemStyles,
            allReps,
            repByName
        };
    }

    function applyStyleToMeshJson(meshJson, stepSolid, fallbackStyle) {
        if (!meshJson) return;
        const style = (stepSolid && stepSolid.style) || fallbackStyle;

        if (stepSolid && stepSolid.name && (!meshJson.name || meshJson.name.length === 0)) {
            meshJson.name = stepSolid.name;
        }

        if (style) {
            if (!meshJson.color && style.r !== null) {
                meshJson.color = [style.r, style.g, style.b];
            }
            if (style.opacity !== undefined && style.opacity < 1.0 && meshJson.opacity === undefined) {
                meshJson.opacity = style.opacity;
            }
        }

        if (stepSolid && stepSolid.faceStyles && Array.isArray(meshJson.brep_faces)) {
            const faces = meshJson.brep_faces;
            const fStyles = stepSolid.faceStyles;
            if (faces.length === fStyles.length) {
                for (let i = 0; i < faces.length; i++) {
                    const fs = fStyles[i];
                    if (fs) {
                        if (!faces[i].color && fs.r !== null) {
                            faces[i].color = [fs.r, fs.g, fs.b];
                        }
                        if (fs.opacity !== undefined && fs.opacity < 1.0) {
                            faces[i].opacity = fs.opacity;
                        }
                    }
                }
            }
        }
    }

    /**
     * Enrich occt-import-js JSON result with colors/transparencies extracted from the STEP buffer.
     * @param {ArrayBuffer|Uint8Array} buffer
     * @param {Object} resultJson
     */
    function applyStepAppearances(buffer, resultJson) {
        if (!buffer || !resultJson || !resultJson.success || !resultJson.root || !Array.isArray(resultJson.meshes)) {
            return;
        }

        const parsed = parseStepAppearances(buffer);
        if (!parsed || parsed.allReps.length === 0) return;

        // Build global flat fallback solid list & by-name solid lookup
        const solidByName = new Map();
        const allSolids = [];
        for (const rep of parsed.allReps) {
            for (const s of rep.solids) {
                allSolids.push({ solid: s, repStyle: rep.repStyle });
                if (s.name && !solidByName.has(s.name)) {
                    solidByName.set(s.name, { solid: s, repStyle: rep.repStyle });
                }
            }
        }

        function matchNode(nodeJson) {
            if (!nodeJson) return;
            const meshIndices = nodeJson.meshes || [];
            if (meshIndices.length > 0) {
                let matchedRep = null;
                if (nodeJson.name && parsed.repByName.has(nodeJson.name)) {
                    const candidates = parsed.repByName.get(nodeJson.name);
                    matchedRep = candidates.find(r => r.solids.length === meshIndices.length) || candidates[0];
                } else if (parsed.allReps.length === 1 && parsed.allReps[0].solids.length === meshIndices.length) {
                    matchedRep = parsed.allReps[0];
                }

                for (let i = 0; i < meshIndices.length; i++) {
                    const mIdx = meshIndices[i];
                    const meshJson = resultJson.meshes[mIdx];
                    if (!meshJson) continue;

                    let stepSolid = null;
                    let fallbackStyle = matchedRep ? matchedRep.repStyle : null;

                    if (meshJson.name && solidByName.has(meshJson.name)) {
                        const hit = solidByName.get(meshJson.name);
                        stepSolid = hit.solid;
                        fallbackStyle = fallbackStyle || hit.repStyle;
                    } else if (matchedRep && i < matchedRep.solids.length) {
                        stepSolid = matchedRep.solids[i];
                    } else if (mIdx < allSolids.length && allSolids.length === resultJson.meshes.length) {
                        stepSolid = allSolids[mIdx].solid;
                        fallbackStyle = fallbackStyle || allSolids[mIdx].repStyle;
                    }

                    applyStyleToMeshJson(meshJson, stepSolid, fallbackStyle);
                }
            }

            if (Array.isArray(nodeJson.children)) {
                for (const child of nodeJson.children) {
                    matchNode(child);
                }
            }
        }

        matchNode(resultJson.root);
    }

    const LABEL_BEFORE_HASH = new Set([
        'VECTOR', 'VERTEX_POINT', 'LINE', 'CIRCLE', 'ELLIPSE', 'HYPERBOLA', 'PARABOLA',
        'AXIS1_PLACEMENT', 'AXIS2_PLACEMENT_2D', 'AXIS2_PLACEMENT_3D',
        'PLANE', 'CYLINDRICAL_SURFACE', 'CONICAL_SURFACE', 'SPHERICAL_SURFACE', 'TOROIDAL_SURFACE',
        'SURFACE_OF_LINEAR_EXTRUSION', 'SURFACE_OF_REVOLUTION',
        'EDGE_CURVE', 'FACE_OUTER_BOUND', 'FACE_BOUND',
        'MANIFOLD_SOLID_BREP', 'BREP_WITH_VOIDS', 'FACETED_BREP',
        'SHELL_BASED_SURFACE_MODEL', 'POLYLINE'
    ]);
    const LABEL_BEFORE_PAREN = new Set([
        'CARTESIAN_POINT', 'DIRECTION', 'EDGE_LOOP', 'VERTEX_LOOP', 'POLY_LOOP',
        'ADVANCED_FACE', 'FACE_SURFACE', 'CLOSED_SHELL', 'OPEN_SHELL',
        'STYLED_ITEM', 'OVER_RIDING_STYLED_ITEM', 'GEOMETRIC_SET', 'GEOMETRIC_CURVE_SET'
    ]);
    const LABEL_BEFORE_STAR_OR_HASH = new Set(['ORIENTED_EDGE']);
    const LABEL_BEFORE_NUM = new Set(['COLOUR_RGB']);
    const ALL_LABEL_ENTITIES = new Set([
        ...LABEL_BEFORE_HASH,
        ...LABEL_BEFORE_PAREN,
        ...LABEL_BEFORE_STAR_OR_HASH,
        ...LABEL_BEFORE_NUM
    ]);

    function decodeLatin1(u8) {
        const chunk = 0x8000;
        const parts = [];
        for (let i = 0; i < u8.length; i += chunk) {
            parts.push(String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + chunk, u8.length))));
        }
        return parts.join('');
    }

    function encodeLatin1(str) {
        const out = new Uint8Array(str.length);
        for (let i = 0; i < str.length; i++) {
            out[i] = str.charCodeAt(i) & 0xFF;
        }
        return out;
    }

    /**
     * Normalize common non-strict ISO-10303-21 STEP quirks (e.g. UTF-8 BOM, missing
     * inherited `name` label '' on VECTOR/LINE/FACE/BREP entities) that SolidWorks/Solid Edge
     * tolerate but strict OpenCascade rejects.
     * @param {ArrayBuffer|Uint8Array} inputBuffer
     * @returns {Uint8Array}
     */
    function sanitizeStepBuffer(inputBuffer) {
        if (!inputBuffer) return new Uint8Array(0);
        let u8 = inputBuffer instanceof Uint8Array ? inputBuffer : new Uint8Array(inputBuffer);
        if (u8.length === 0) return u8;

        // Strip UTF-8 BOM (EF BB BF) before ISO-10303-21 header
        if (u8.length >= 3 && u8[0] === 0xEF && u8[1] === 0xBB && u8[2] === 0xBF) {
            u8 = u8.subarray(3);
        }

        const quickText = decodeLatin1(u8);
        const suspectRe = /\b(?:VECTOR|VERTEX_POINT|LINE|CIRCLE|ELLIPSE|HYPERBOLA|PARABOLA|AXIS1_PLACEMENT|AXIS2_PLACEMENT_2D|AXIS2_PLACEMENT_3D|PLANE|CYLINDRICAL_SURFACE|CONICAL_SURFACE|SPHERICAL_SURFACE|TOROIDAL_SURFACE|SURFACE_OF_LINEAR_EXTRUSION|SURFACE_OF_REVOLUTION|EDGE_CURVE|ORIENTED_EDGE|EDGE_LOOP|VERTEX_LOOP|POLY_LOOP|FACE_OUTER_BOUND|FACE_BOUND|ADVANCED_FACE|FACE_SURFACE|CLOSED_SHELL|OPEN_SHELL|MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS|FACETED_BREP|SHELL_BASED_SURFACE_MODEL|POLYLINE|CARTESIAN_POINT|DIRECTION|STYLED_ITEM|OVER_RIDING_STYLED_ITEM|GEOMETRIC_SET|GEOMETRIC_CURVE_SET|COLOUR_RGB)\s*\(\s*[#(*0-9.\-+]/;
        if (!suspectRe.test(quickText)) {
            return u8;
        }

        function needsMissingLabel(name, nextCh) {
            if (!nextCh || nextCh === '\'' || nextCh === '$' || nextCh === ')') return false;
            if (LABEL_BEFORE_HASH.has(name) && nextCh === '#') return true;
            if (LABEL_BEFORE_PAREN.has(name) && (nextCh === '(' || nextCh === '#')) return true;
            if (LABEL_BEFORE_STAR_OR_HASH.has(name) && (nextCh === '*' || nextCh === '#')) return true;
            if (LABEL_BEFORE_NUM.has(name) && ((nextCh >= '0' && nextCh <= '9') || nextCh === '.' || nextCh === '-' || nextCh === '+')) return true;
            return false;
        }

        const outParts = [];
        let lastEmit = 0;
        let repairedCount = 0;
        let i = 0;
        const len = quickText.length;

        while (i < len) {
            const c = quickText.charCodeAt(i);
            if (c === 39) { // '\'' string literal
                i++;
                while (i < len) {
                    if (quickText.charCodeAt(i) === 39) {
                        if (i + 1 < len && quickText.charCodeAt(i + 1) === 39) {
                            i += 2;
                            continue;
                        }
                        i++;
                        break;
                    }
                    i++;
                }
                continue;
            }
            if ((c >= 65 && c <= 90) || c === 95) { // A-Z or _
                const start = i;
                i++;
                while (i < len) {
                    const ch = quickText.charCodeAt(i);
                    if ((ch >= 65 && ch <= 90) || (ch >= 48 && ch <= 57) || ch === 95) {
                        i++;
                    } else {
                        break;
                    }
                }
                const ident = quickText.slice(start, i);
                if (ALL_LABEL_ENTITIES.has(ident)) {
                    let p = i;
                    while (p < len) {
                        const wc = quickText.charCodeAt(p);
                        if (wc === 32 || wc === 9 || wc === 13 || wc === 10) p++;
                        else break;
                    }
                    if (p < len && quickText.charCodeAt(p) === 40) { // '('
                        const openParenEnd = p + 1;
                        let q = openParenEnd;
                        while (q < len) {
                            const wc = quickText.charCodeAt(q);
                            if (wc === 32 || wc === 9 || wc === 13 || wc === 10) q++;
                            else break;
                        }
                        if (q < len && needsMissingLabel(ident, quickText[q])) {
                            outParts.push(quickText.slice(lastEmit, openParenEnd));
                            outParts.push("'',");
                            lastEmit = openParenEnd;
                            repairedCount++;
                        }
                        i = openParenEnd;
                    }
                }
                continue;
            }
            i++;
        }

        if (repairedCount === 0) {
            return u8;
        }
        outParts.push(quickText.slice(lastEmit));
        if (global.console && console.info) {
            console.info('[GMCStepExtractor] Sanitized ' + repairedCount + ' non-strict STEP entities');
        }
        return encodeLatin1(outParts.join(''));
    }

    global.GMCStepExtractor = {
        parseStepAppearances,
        applyStepAppearances,
        sanitizeStepBuffer
    };
})(window);
